-- Idempotent Order & Invoice Extraction Audit Schema (PostgreSQL 16+)

CREATE TABLE IF NOT EXISTS processed_documents (
    id BIGSERIAL PRIMARY KEY,
    idempotency_key CHAR(64) NOT NULL UNIQUE,
    source_channel VARCHAR(32) NOT NULL DEFAULT 'email_pdf',
    sender_email VARCHAR(255) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL CHECK (status IN ('processed', 'review_required', 'failed')),
    confidence_score NUMERIC(4, 3),
    provider VARCHAR(32) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_extractions (
    id BIGSERIAL PRIMARY KEY,
    document_id BIGINT NOT NULL REFERENCES processed_documents(id) ON DELETE CASCADE,
    po_number VARCHAR(64) NOT NULL,
    supplier_name VARCHAR(255) NOT NULL,
    customer_name VARCHAR(255) NOT NULL,
    issue_date DATE NOT NULL,
    currency CHAR(3) NOT NULL,
    subtotal_cents INTEGER NOT NULL,
    tax_cents INTEGER NOT NULL,
    total_cents INTEGER NOT NULL,
    payload_json JSONB NOT NULL,
    erp_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending',
    erp_reference_id VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS dead_letter_queue (
    id BIGSERIAL PRIMARY KEY,
    idempotency_key CHAR(64) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    failure_stage VARCHAR(64) NOT NULL,
    error_summary TEXT NOT NULL,
    validation_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
    raw_extraction JSONB,
    alert_sent BOOLEAN NOT NULL DEFAULT FALSE,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_extractions_po_number ON order_extractions(po_number);
CREATE INDEX IF NOT EXISTS idx_dlq_unresolved ON dead_letter_queue(created_at DESC) WHERE resolved_at IS NULL;
