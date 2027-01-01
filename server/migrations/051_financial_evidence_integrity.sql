-- A credit note cannot justify two separate refund allocations.
ALTER TABLE financial_refund_allocations ADD CONSTRAINT financial_refund_one_credit UNIQUE(credit_invoice_id);
CREATE TRIGGER financial_invoice_coverage_immutable BEFORE UPDATE OR DELETE ON financial_invoice_coverage FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
CREATE TABLE financial_provider_observation_history (
 id BIGSERIAL PRIMARY KEY,
 provider_id TEXT NOT NULL REFERENCES financial_provider_observations(provider_id) ON DELETE RESTRICT,
 evidence JSONB NOT NULL,
 observed_at TIMESTAMPTZ NOT NULL,
 archived_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE FUNCTION archive_financial_provider_observation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.evidence IS DISTINCT FROM NEW.evidence THEN
  INSERT INTO financial_provider_observation_history(provider_id,evidence,observed_at) VALUES(OLD.provider_id,OLD.evidence,OLD.observed_at);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER financial_observation_history BEFORE UPDATE ON financial_provider_observations FOR EACH ROW EXECUTE FUNCTION archive_financial_provider_observation();
CREATE TRIGGER financial_observation_history_immutable BEFORE UPDATE OR DELETE ON financial_provider_observation_history FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
