-- Preserve the actual issued bytes as well as the financial snapshot.
CREATE TABLE financial_document_renderings (
 document_id UUID PRIMARY KEY REFERENCES financial_monthly_documents(id) ON DELETE RESTRICT,
 renderer_version INTEGER NOT NULL CHECK(renderer_version>0),
 sha256 TEXT NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 pdf_data BYTEA NOT NULL CHECK(octet_length(pdf_data)>0),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER financial_rendering_immutable BEFORE UPDATE OR DELETE ON financial_document_renderings FOR EACH ROW EXECUTE FUNCTION preserve_monthly_financial_history();
