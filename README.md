# PDF & Email Order AI Pipeline (Self-Hosted n8n + Validation Worker)

A production-ready reference architecture for automating B2B purchase order and invoice ingestion from email/PDFs into an ERP or CRM using **self-hosted n8n**, **Docker Compose**, **PostgreSQL**, and **Claude / OpenAI structured extraction**.

Designed to eliminate manual order entry (**-90% manual workload** in production deployments) and replace fragile, high-cost Zapier/Make task tiers without risking silent LLM hallucinations inside your accounting or ERP system.

---

## Why Most AI Document Automations Fail in Production

Naive Zapier/n8n prototypes pipe raw PDF text into an LLM and push the JSON straight into an ERP. In real operations, that breaks in four predictable ways:
1. **Duplicate emails create duplicate orders** when suppliers re-send or CC multiple addresses.
2. **LLM math hallucinations** slip past syntax-only JSON parsing (e.g., line items sum to `440.00`, extracted total says `580.00`).
3. **Blurry scans silently corrupt records** instead of stopping for human review.
4. **Transient 429/5xx API errors drop orders** when there is no exponential backoff or Dead-Letter Queue (DLQ).

This repository implements the defensive production pattern that prevents all four.

---

## Architecture

```mermaid
flowchart LR
    A["Email / Webhook PDF Ingest"] --> B["SHA-256 Idempotency Check (PostgreSQL)"]
    B -->|Duplicate| C["Skip Safely + Audit Log"]
    B -->|New Document| D["AI Extraction (Claude / OpenAI · 3x Backoff)"]
    D -->|Provider Error| G["Dead-Letter Queue + Slack Alert"]
    D --> E["Strict Schema & Arithmetic Reconciliation"]
    E -->|Valid & Confidence >= 0.85| F["Push Normalized Order to ERP/CRM"]
    E -->|Math Mismatch or Low Confidence| G
```

---

## Quickstart (Zero-Install Local Demo & Tests)

Requires **Node.js 20+**. Runs offline in deterministic `mock` mode by default so you can inspect the full pipeline behavior without spending API tokens.

```bash
# 1. Run the 4-scenario live demo (valid PO, duplicate, math mismatch, low confidence)
npm run demo

# 2. Run the automated test suite (idempotency, schema/math guard, retries, DLQ alerts)
npm test
```

### Sample Demo Output

```text
=== PDF & Email Order AI Pipeline (n8n + Validation Worker) ===

[1. Clean B2B Purchase Order (PDF Attachment)]
  Status : PROCESSED
  ERP ID : ERP-PO-2026-8841
  Order  : PO-2026-8841 · Northwind Industrial Supply S.L. → Iberian Retail Ops Demo Ltd. · 1095.05 EUR (2 items)

[2. Duplicate Email Forward (Idempotency Check)]
  Status : DUPLICATE_SKIPPED
  Action : Ignored safely (already synced as ERP-PO-2026-8841)

[3. Corrupted Total / LLM Math Mismatch (Hallucination Guard)]
  Status : REVIEW_REQUIRED
  Routed : Dead-Letter Queue + Slack Alert queued
    - Total mismatch: subtotal (440.00) + tax (92.40) = 532.40, but extracted total is 580.00.

[4. Blurry Scan Below Confidence Threshold (Human-in-the-Loop)]
  Status : REVIEW_REQUIRED
  Routed : Dead-Letter Queue + Slack Alert queued
    - Confidence score 0.68 is below threshold 0.85 (requires human review).
```

---

## Self-Hosted Docker Deployment (n8n + PostgreSQL)

```bash
cp .env.example .env
# Edit .env with your ANTHROPIC_API_KEY or OPENAI_API_KEY and ERP_WEBHOOK_URL

docker compose up -d
```

1. Open n8n at `http://localhost:5678`.
2. Import [`workflows/pdf-order-ai-pipeline.json`](./workflows/pdf-order-ai-pipeline.json).
3. PostgreSQL automatically initializes [`db/init.sql`](./db/init.sql) with `processed_documents`, `order_extractions`, and `dead_letter_queue`.

---

## Repository Structure

```text
pdf-order-ai-pipeline-n8n/
├── docker-compose.yml                # Self-hosted n8n + PostgreSQL 16 + validation worker
├── Dockerfile                        # Non-root Node 22 worker container
├── .env.example                      # Safe environment configuration template
├── db/
│   └── init.sql                      # Audit, idempotency, and DLQ tables (PostgreSQL)
├── workflows/
│   └── pdf-order-ai-pipeline.json    # Importable n8n workflow with retry & DLQ routing
├── src/
│   ├── schema.mjs                    # Strict JSON schema + cent-level arithmetic validation
│   ├── extractor.mjs                 # Anthropic Claude, OpenAI, and offline mock adapters
│   ├── pipeline.mjs                  # Idempotency, exponential backoff retries, DLQ & Slack alerts
│   └── demo.mjs                      # 4-case runnable demonstration
├── samples/                          # 100% synthetic B2B order fixtures (zero client data)
└── test/
    └── pipeline.test.mjs             # Automated unit tests (node:test)
```

---

## Production Hardening Included

* **Exact cent-level math reconciliation:** Every line item (`quantity × unit_price`), `subtotal`, `tax`, and `total` is checked in integer cents to eliminate floating-point drift and LLM arithmetic errors.
* **SHA-256 idempotency:** Re-forwarded emails or webhook retries never duplicate ERP orders.
* **Dead-Letter Queue + Slack Block Kit alerts:** Exceptions carry structured reasons so ops teams fix only the ~5% edge cases.
* **Zero Zapier task lock-in:** Self-hosted Docker stack runs comfortably on a $10–$20/mo VPS.

---

## Built By

**Mohamed** — Senior Full Stack & AI Automation Engineer (Laravel, Vue/Nuxt, Node.js, Docker, n8n, Claude/OpenAI).  
Need to migrate off expensive Zapier workflows or automate PDF/email order intake into your ERP?  
Portfolio: [moham.es](https://moham.es)
