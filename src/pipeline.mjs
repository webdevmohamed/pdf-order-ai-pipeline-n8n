import crypto from 'node:crypto';
import { extractOrderDocument } from './extractor.mjs';
import { extractTextFromPdfBuffer } from './pdf.mjs';
import { validateOrderPayload } from './schema.mjs';

export function computeIdempotencyKey({ messageId = '', filename = '', content = '' }) {
  const hash = crypto.createHash('sha256');
  hash.update(`${messageId}::${filename}::`);
  hash.update(Buffer.isBuffer(content) ? content : String(content));
  return hash.digest('hex');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildSlackAlertPayload({ filename, senderEmail, idempotencyKey, stage, errors }) {
  return {
    text: `Order Pipeline Alert (${stage}): ${filename}`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `Order Pipeline Exception - ${stage}` },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*File:*\n${filename}` },
          { type: 'mrkdwn', text: `*Sender:*\n${senderEmail}` },
          { type: 'mrkdwn', text: `*Key:*\n\`${idempotencyKey.slice(0, 12)}\`` },
        ],
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `*Issues detected:*\n${errors.map((e) => `- ${e}`).join('\n')}`,
        },
      },
    ],
  };
}

async function defaultErpSink(order) {
  const webhookUrl = process.env.ERP_WEBHOOK_URL;
  if (!webhookUrl) {
    return { erpReferenceId: `ERP-${order.po_number}`, mode: 'local' };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (process.env.ERP_API_TOKEN) {
    headers.Authorization = `Bearer ${process.env.ERP_API_TOKEN}`;
  }

  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(order),
  });
  if (!res.ok) {
    throw new Error(`ERP webhook returned HTTP ${res.status}`);
  }
  const body = await res.json().catch(() => ({}));
  return { erpReferenceId: body.id || `ERP-${order.po_number}`, mode: 'http' };
}

async function defaultAlertSink(alertPayload) {
  const slackUrl = process.env.SLACK_ALERT_WEBHOOK_URL;
  if (!slackUrl) {
    return { delivered: true, mode: 'local' };
  }

  const res = await fetch(slackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(alertPayload),
  });
  if (!res.ok) {
    throw new Error(`Slack alert webhook returned HTTP ${res.status}`);
  }
  return { delivered: true, mode: 'slack' };
}

/**
 * Orchestrates idempotent ingestion, PDF text decoding, AI extraction with
 * exponential backoff retries, schema/math reconciliation, ERP sync, and DLQ alerts.
 */
export class OrderPipeline {
  constructor(options = {}) {
    this.maxRetries = options.maxRetries ?? Number(process.env.MAX_RETRIES || 3);
    this.baseBackoffMs = options.baseBackoffMs ?? 20;
    this.minConfidence = options.minConfidence ?? Number(process.env.MIN_CONFIDENCE_THRESHOLD || 0.85);
    this.extractor = options.extractor ?? extractOrderDocument;
    this.erpSink = options.erpSink ?? defaultErpSink;
    this.alertSink = options.alertSink ?? defaultAlertSink;

    // In-memory store mirroring db/init.sql tables for standalone runs and tests
    this.processedKeys = new Map();
    this.orders = [];
    this.dlq = [];
    this.alerts = [];
  }

  async executeWithRetry(fn) {
    let lastError;
    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      try {
        return await fn(attempt);
      } catch (err) {
        lastError = err;
        if (attempt < this.maxRetries) {
          await delay(this.baseBackoffMs * 2 ** (attempt - 1));
        }
      }
    }
    throw lastError;
  }

  async routeToDlq({ idempotencyKey, doc, stage, provider = null, errors, rawExtraction = null, status }) {
    const record = {
      status,
      idempotencyKey,
      filename: doc.filename || 'unknown',
      stage,
      provider,
      errors,
      rawExtraction,
    };
    this.dlq.push(record);

    const alertPayload = buildSlackAlertPayload({
      filename: record.filename,
      senderEmail: doc.senderEmail || 'unknown',
      idempotencyKey,
      stage,
      errors,
    });
    this.alerts.push(alertPayload);
    await this.alertSink(alertPayload).catch(() => {});

    this.processedKeys.set(idempotencyKey, record);
    return record;
  }

  async ingest(doc) {
    const idempotencyKey = computeIdempotencyKey(doc);

    if (this.processedKeys.has(idempotencyKey)) {
      return {
        status: 'duplicate_skipped',
        idempotencyKey,
        previousResult: this.processedKeys.get(idempotencyKey),
      };
    }

    let rawText;
    try {
      rawText = Buffer.isBuffer(doc.content)
        ? extractTextFromPdfBuffer(doc.content)
        : String(doc.content || '');
    } catch (err) {
      return this.routeToDlq({
        idempotencyKey,
        doc,
        stage: 'pdf_decode',
        errors: [err.message],
        status: 'review_required',
      });
    }

    let extracted;
    try {
      extracted = await this.executeWithRetry(() => this.extractor(rawText));
    } catch (err) {
      return this.routeToDlq({
        idempotencyKey,
        doc,
        stage: 'ai_extraction',
        errors: [err.message],
        status: 'dlq_extraction_error',
      });
    }

    const validation = validateOrderPayload(extracted.payload, {
      minConfidence: this.minConfidence,
    });

    if (!validation.valid) {
      return this.routeToDlq({
        idempotencyKey,
        doc,
        stage: 'schema_reconciliation',
        provider: extracted.provider,
        errors: validation.errors,
        rawExtraction: extracted.payload,
        status: 'review_required',
      });
    }

    let erpReceipt;
    try {
      erpReceipt = await this.executeWithRetry(() => this.erpSink(validation.normalized));
    } catch (err) {
      return this.routeToDlq({
        idempotencyKey,
        doc,
        stage: 'erp_sync',
        provider: extracted.provider,
        errors: [err.message],
        rawExtraction: validation.normalized,
        status: 'dlq_erp_error',
      });
    }

    const record = {
      status: 'processed',
      idempotencyKey,
      filename: doc.filename || 'unknown',
      provider: extracted.provider,
      erpReferenceId: erpReceipt.erpReferenceId,
      order: validation.normalized,
    };

    this.orders.push(record);
    this.processedKeys.set(idempotencyKey, record);
    return record;
  }
}
