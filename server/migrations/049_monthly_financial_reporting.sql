-- Reporting reads the existing payment, pricing, lease and invoicing engines.
-- No historical snapshot, contract or financial amount is rewritten.
ALTER TABLE payment_transactions ADD COLUMN confirmed_at TIMESTAMPTZ;
ALTER TABLE payment_transactions ADD COLUMN confirmation_source TEXT;
CREATE INDEX payment_confirmed_period ON payment_transactions(confirmed_at) WHERE status IN ('paid','refunded','partially_refunded');

CREATE TABLE financial_contract_versions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE RESTRICT,
 owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 effective_from TIMESTAMPTZ NOT NULL,
 configuration JSONB NOT NULL,
 created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(listing_id,effective_from)
);
CREATE TABLE reservation_financial_allocations (
 reservation_id UUID PRIMARY KEY REFERENCES reservations(id) ON DELETE RESTRICT,
 owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 contract_version_id UUID NOT NULL REFERENCES financial_contract_versions(id) ON DELETE RESTRICT,
 snapshot JSONB NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX financial_allocation_owner ON reservation_financial_allocations(owner_id);
CREATE TABLE financial_provider_observations (
 provider_id TEXT PRIMARY KEY,
 kind TEXT NOT NULL CHECK(kind IN ('charge','refund','dispute','payout','balance')),
 reservation_id UUID REFERENCES reservations(id) ON DELETE RESTRICT,
 evidence JSONB NOT NULL,
 observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A manual payout row is not payment evidence. Explicit reconciliation is required.
CREATE TABLE financial_payout_reconciliations (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 payout_id UUID NOT NULL REFERENCES payouts(id) ON DELETE RESTRICT,
 reservation_id UUID NOT NULL REFERENCES reservations(id) ON DELETE RESTRICT,
 owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
 bank_reference TEXT NOT NULL UNIQUE,
 received_on DATE NOT NULL,
 confirmed_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE financial_monthly_documents (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 reference TEXT NOT NULL UNIQUE,
 scope_key TEXT NOT NULL,
 owner_id UUID REFERENCES users(id) ON DELETE RESTRICT,
 period TEXT NOT NULL CHECK(period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
 document_type TEXT NOT NULL CHECK(document_type IN ('statement','invoice')),
 snapshot JSONB NOT NULL,
 invoice_id UUID REFERENCES billing_invoices(id) ON DELETE RESTRICT,
 created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(scope_key,period,document_type)
);
CREATE TABLE financial_period_closures (
 period TEXT PRIMARY KEY CHECK(period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
 snapshot JSONB NOT NULL,
 closed_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 closed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE financial_reporting_audit (
 id BIGSERIAL PRIMARY KEY,
 actor_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 action TEXT NOT NULL,
 reference TEXT NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE financial_invoice_coverage (
 reservation_id UUID NOT NULL REFERENCES reservations(id) ON DELETE RESTRICT,
 category TEXT NOT NULL CHECK(category='host_commission'),
 invoice_id UUID NOT NULL REFERENCES billing_invoices(id) ON DELETE RESTRICT,
 PRIMARY KEY(reservation_id,category)
);
CREATE TABLE financial_refund_allocations (
 refund_id UUID PRIMARY KEY REFERENCES payment_refunds(id) ON DELETE RESTRICT,
 credit_invoice_id UUID NOT NULL REFERENCES billing_invoices(id) ON DELETE RESTRICT,
 host_deduction_cents INTEGER NOT NULL CHECK(host_deduction_cents>=0),
 company_ht_cents INTEGER NOT NULL CHECK(company_ht_cents>=0),
 vat_cents INTEGER NOT NULL CHECK(vat_cents>=0),
 tourist_tax_cents INTEGER NOT NULL CHECK(tourist_tax_cents>=0),
 approved_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 approved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE financial_bank_receipts (
 provider_payout_id TEXT PRIMARY KEY REFERENCES financial_provider_observations(provider_id) ON DELETE RESTRICT,
 bank_reference TEXT NOT NULL UNIQUE,
 received_on DATE NOT NULL,
 amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
 confirmed_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE financial_tax_remittances (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 period TEXT NOT NULL CHECK(period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
 amount_cents INTEGER NOT NULL CHECK(amount_cents>0),
 bank_reference TEXT NOT NULL UNIQUE,
 paid_on DATE NOT NULL,
 confirmed_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE FUNCTION preserve_monthly_financial_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Financial history is immutable; use a new version or a corrective document'; END $$;
CREATE TRIGGER financial_contract_immutable BEFORE UPDATE OR DELETE ON financial_contract_versions FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_allocation_immutable BEFORE UPDATE OR DELETE ON reservation_financial_allocations FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_document_immutable BEFORE UPDATE OR DELETE ON financial_monthly_documents FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_closure_immutable BEFORE UPDATE OR DELETE ON financial_period_closures FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_evidence_immutable BEFORE UPDATE OR DELETE ON financial_payout_reconciliations FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_audit_immutable BEFORE UPDATE OR DELETE ON financial_reporting_audit FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_refund_immutable BEFORE UPDATE OR DELETE ON financial_refund_allocations FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_bank_receipt_immutable BEFORE UPDATE OR DELETE ON financial_bank_receipts FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TRIGGER financial_tax_remittance_immutable BEFORE UPDATE OR DELETE ON financial_tax_remittances FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
-- Protect newly issued invoices without changing any existing invoice.
CREATE FUNCTION preserve_issued_billing_document() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status='issued' THEN RAISE EXCEPTION 'Issued invoice is immutable; issue a credit note'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER issued_billing_document_immutable BEFORE UPDATE OR DELETE ON billing_invoices FOR EACH ROW EXECUTE FUNCTION preserve_issued_billing_document();
CREATE FUNCTION preserve_issued_billing_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM billing_invoices WHERE id=OLD.invoice_id AND status='issued') THEN RAISE EXCEPTION 'Issued invoice lines are immutable'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF; RETURN NEW;
END $$;
CREATE TRIGGER issued_billing_line_immutable BEFORE UPDATE OR DELETE ON billing_invoice_lines FOR EACH ROW EXECUTE FUNCTION preserve_issued_billing_line();
