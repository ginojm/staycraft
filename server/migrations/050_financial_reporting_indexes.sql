-- Additive read-model indexes: no business data or historical migration changed.
CREATE INDEX finance_payment_reservation_confirmed ON payment_transactions(reservation_id,confirmed_at);
CREATE INDEX finance_refund_payment_status ON payment_refunds(payment_id,status);
CREATE INDEX finance_contract_effective ON financial_contract_versions(listing_id,owner_id,effective_from DESC);
CREATE INDEX finance_settlement_reservation ON financial_payout_reconciliations(reservation_id,received_on);
CREATE INDEX finance_settlement_payout ON financial_payout_reconciliations(payout_id);
CREATE INDEX finance_document_owner_period ON financial_monthly_documents(period,owner_id,created_at DESC);
CREATE INDEX finance_observation_charge ON financial_provider_observations((evidence->>'chargeId')) WHERE kind='charge';
CREATE INDEX finance_tax_period ON financial_tax_remittances(period);
CREATE INDEX finance_bank_receipt_date ON financial_bank_receipts(received_on);
CREATE INDEX finance_manual_payout_period ON payouts(paid_on,listing_id);
