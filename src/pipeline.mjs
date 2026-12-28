import crypto from 'node:crypto';
import { extractOrderDocument } from './extractor.mjs';
import { validateOrderPayload } from './schema.mjs';

export function computeIdempotencyKey({ messageId = '', filename = '', content = '' }) {
  return crypto
    .createHash('sha256')
    .update(`${messageId}::${filename}::${content}`)
    .digest('hex');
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
        text: { type: 'plain_text', text: `Order Pipeline Exception — ${stage}` },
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
          text: `*Issues detected:*\n${errors.map((e) => `• ${e}`).join('\n')}`,
        },
      },
    ],
  };
}

/**
 * Orchestrates idempotent ingestion, AI extraction with exponential backoff retries,
 * strict schema/arithmetic reconciliation, ERP delivery, and Dead-Letter Queue alerting.
 */
export class OrderPipeline {
  constructor(options = {}) {
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 20;
    this.minConfidence = options.minConfidence ?? 0.85;
    this.extractor = options.extractor ?? extractOrderDocument;
    this.erpSink = options.erpSink ?? (async (order) => ({ erpReferenceId: `ERP-${order.po_number}` }));
    this.alertSink = options.alertSink ?? (async (alert) => ({ delivered: true, alert }));

    // In-memory store matching db/init.sql semantics (swap with pg Pool in production)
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

  async ingest(doc) {
    const idempotencyKey = computeIdempotencyKey(doc);

    if (this.processedKeys.has(idempotencyKey)) {
      return {
        status: 'duplicate_skipped',
        idempotencyKey,
        previousResult: this.processedKeys.get(idempotencyKey),
      };
    }

    let extracted;
    try {
      extracted = await this.executeWithRetry(() => this.extractor(doc.content));
    } catch (err) {
      const record = {
        status: 'dlq_extraction_error',
        idempotencyKey,
        filename: doc.filename,
        stage: 'ai_extraction',
        errors: [err.message],
      };
      this.dlq.push(record);
      const alertPayload = buildSlackAlertPayload({
        filename: doc.filename,
        senderEmail: doc.senderEmail || 'unknown',
        idempotencyKey,
        stage: 'ai_extraction',
        errors: [err.message],
      });
      this.alerts.push(alertPayload);
      await this.alertSink(alertPayload);
      this.processedKeys.set(idempotencyKey, record);
      return record;
    }

    const validation = validateOrderPayload(extracted.payload, {
      minConfidence: this.minConfidence,
    });

    if (!validation.valid) {
      const record = {
        status: 'review_required',
        idempotencyKey,
        filename: doc.filename,
        stage: 'schema_reconciliation',
        provider: extracted.provider,
        errors: validation.errors,
        rawExtraction: extracted.payload,
      };
      this.dlq.push(record);
      const alertPayload = buildSlackAlertPayload({
        filename: doc.filename,
        senderEmail: doc.senderEmail || 'unknown',
        idempotencyKey,
        stage: 'schema_reconciliation',
        errors: validation.errors,
      });
      this.alerts.push(alertPayload);
      await this.alertSink(alertPayload);
      this.processedKeys.set(idempotencyKey, record);
      return record;
    }

    const erpReceipt = await this.executeWithRetry(() => this.erpSink(validation.normalized));
    const record = {
      status: 'processed',
      idempotencyKey,
      filename: doc.filename,
      provider: extracted.provider,
      erpReferenceId: erpReceipt.erpReferenceId,
      order: validation.normalized,
    };

    this.orders.push(record);
    this.processedKeys.set(idempotencyKey, record);
    return record;
  }
}
