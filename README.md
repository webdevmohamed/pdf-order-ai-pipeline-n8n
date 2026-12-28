# PDF & Email Order AI Pipeline (n8n + Node.js Worker)

Reference implementation for automating B2B purchase order and invoice intake from PDF attachments into an ERP/CRM using self-hosted **n8n**, **Docker Compose**, **PostgreSQL**, and **Claude / OpenAI** structured JSON extraction.

Built around four checks that usually break naive Zapier/Make automations:
1. **SHA-256 idempotency**: re-forwarded emails or webhook retries do not create duplicate ERP orders.
2. **Cent-level math reconciliation**: verifies every line item (`quantity * unit_price`), `subtotal`, `tax`, and `total` in integer cents so LLM math errors never reach the ERP.
3. **Confidence threshold**: blurry or partial scans below `0.85` route to human review instead of auto-syncing.
4. **Retries + Dead-Letter Queue (DLQ)**: transient 429/5xx API failures retry with exponential backoff; unresolved records go to the DLQ and trigger a Slack alert.

---

## Architecture

```mermaid
flowchart LR
    A["Email / Webhook PDF Ingest"] --> B["SHA-256 Idempotency Key"]
    B --> C["Postgres Dedup Lookup"]
    C -->|Already processed| D["Return 200 duplicate_skipped"]
    C -->|New document| E["Validator Worker (/ingest)"]
    E --> F["PDF Text Decode + AI Extract (3x Retry)"]
    F --> G["Schema & Cent-Level Math Check"]
    G -->|Valid & Confidence >= 0.85| H["Persist Order + Sync ERP"]
    G -->|Mismatch or Low Confidence| I["Persist in DLQ + Slack Alert"]
```

---

## Quickstart (Local Demo, Worker & Tests)

Requires **Node.js 20+**. Uses zero external npm dependencies and runs in deterministic `mock` mode by default so you can run the full pipeline locally without spending API credits.

```bash
# Run the 4-case demo against the real PDF fixtures in samples/
npm run demo

# Run unit + HTTP integration tests (node:test)
npm test

# Start the HTTP validator worker locally on port 3001
npm start
```

### Example Worker Endpoints (`npm start`)

- `GET /health` - service status and processed/DLQ counters
- `POST /ingest` - accepts `{ messageId, senderEmail, filename, pdfBase64 | rawText }`
- `GET /orders` - list normalized orders synced in memory
- `GET /dlq` - list rejected orders awaiting human review

---

## Self-Hosted Docker Stack (n8n + PostgreSQL + Worker)

```bash
cp .env.example .env
# Set AI_PROVIDER=anthropic (or openai), your API key, and ERP/Slack webhook URLs

docker compose up -d
```

1. Open n8n at `http://localhost:5678`.
2. Import [`workflows/pdf-order-ai-pipeline.json`](./workflows/pdf-order-ai-pipeline.json).
3. PostgreSQL automatically initializes [`db/init.sql`](./db/init.sql) (`processed_documents`, `order_extractions`, `dead_letter_queue`).

---

## Project Layout

```text
pdf-order-ai-pipeline-n8n/
|-- docker-compose.yml              # n8n + PostgreSQL 16 + validator-worker with healthchecks
|-- Dockerfile                      # Non-root Node 22 container running src/server.mjs
|-- .env.example                    # Configuration template
|-- db/
|   `-- init.sql                    # PostgreSQL schema for audit, orders, and DLQ
|-- workflows/
|   `-- pdf-order-ai-pipeline.json  # Importable n8n workflow (dedup -> worker -> Postgres/DLQ)
|-- src/
|   |-- pdf.mjs                     # PDF 1.4 builder and uncompressed text-stream extractor
|   |-- schema.mjs                  # Strict JSON schema + cent-level arithmetic validation
|   |-- extractor.mjs               # Anthropic Claude, OpenAI, and offline mock adapters
|   |-- pipeline.mjs                # Idempotency, backoff retries, ERP sync, DLQ & Slack alerts
|   |-- server.mjs                  # HTTP worker service (/health, /ingest, /orders, /dlq)
|   |-- demo.mjs                    # 4-case CLI demo using real PDF samples
|   `-- generate-samples.mjs        # Regenerates the synthetic PDF fixtures
|-- samples/                        # 3 synthetic PDF 1.4 purchase orders (no real client data)
`-- test/
    `-- pipeline.test.mjs           # Unit and HTTP server integration tests
```

### Scope & Limitations

- The built-in `src/pdf.mjs` reader handles standard uncompressed PDF text streams directly with zero dependencies. For scanned image PDFs or FlateDecode-compressed supplier PDFs in production, run `pdftotext` or an OCR pre-step in n8n before passing `rawText` to `/ingest`.
- Standalone `npm start` keeps state in memory for quick local runs; in Docker, n8n persists audit records and DLQ entries to PostgreSQL via `db/init.sql`.

---

## Author

Mohamed - [moham.es](https://moham.es)
