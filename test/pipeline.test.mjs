import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateOrderPayload } from '../src/schema.mjs';
import { OrderPipeline } from '../src/pipeline.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sample = (name) => fs.readFileSync(path.join(__dirname, '..', 'samples', name), 'utf8');

test('accepts and normalizes a valid B2B purchase order', async () => {
  const pipeline = new OrderPipeline();
  const res = await pipeline.ingest({
    messageId: 'm-1',
    senderEmail: 'buyer@demo.example',
    filename: '01-valid-po.txt',
    content: sample('01-valid-po.txt'),
  });

  assert.equal(res.status, 'processed');
  assert.equal(res.erpReferenceId, 'ERP-PO-2026-8841');
  assert.equal(res.order.subtotal_cents, 90500);
  assert.equal(res.order.total_cents, 109505);
  assert.equal(res.order.line_items.length, 2);
});

test('deduplicates re-forwarded orders via SHA-256 idempotency key', async () => {
  const pipeline = new OrderPipeline();
  const doc = {
    messageId: 'm-dup',
    senderEmail: 'buyer@demo.example',
    filename: '01-valid-po.txt',
    content: sample('01-valid-po.txt'),
  };

  const first = await pipeline.ingest(doc);
  const second = await pipeline.ingest(doc);

  assert.equal(first.status, 'processed');
  assert.equal(second.status, 'duplicate_skipped');
  assert.equal(pipeline.orders.length, 1);
});

test('rejects LLM arithmetic mismatch and routes to DLQ + Slack alert', async () => {
  const pipeline = new OrderPipeline();
  const res = await pipeline.ingest({
    messageId: 'm-math',
    senderEmail: 'orders@demo.example',
    filename: '02-math-mismatch-po.txt',
    content: sample('02-math-mismatch-po.txt'),
  });

  assert.equal(res.status, 'review_required');
  assert.ok(res.errors.some((e) => e.includes('Total mismatch')));
  assert.equal(pipeline.orders.length, 0);
  assert.equal(pipeline.dlq.length, 1);
  assert.equal(pipeline.alerts.length, 1);
});

test('routes low-confidence scans to human review instead of auto-syncing', async () => {
  const pipeline = new OrderPipeline({ minConfidence: 0.85 });
  const res = await pipeline.ingest({
    messageId: 'm-low',
    senderEmail: 'warehouse@demo.example',
    filename: '03-low-confidence-po.txt',
    content: sample('03-low-confidence-po.txt'),
  });

  assert.equal(res.status, 'review_required');
  assert.ok(res.errors.some((e) => e.includes('below threshold')));
  assert.equal(pipeline.dlq.length, 1);
});

test('retries transient AI provider failures with exponential backoff before succeeding', async () => {
  let attempts = 0;
  const flakyExtractor = async () => {
    attempts++;
    if (attempts < 3) {
      throw new Error('429 Too Many Requests');
    }
    return {
      provider: 'anthropic',
      payload: {
        po_number: 'PO-RETRY-01',
        supplier_name: 'Retry Supply Co.',
        customer_name: 'Client Ltd.',
        issue_date: '2026-12-21',
        currency: 'USD',
        confidence_score: 0.95,
        line_items: [{ sku: 'R-1', description: 'Sensor', quantity: 2, unit_price: 50, line_total: 100 }],
        subtotal: 100,
        tax: 0,
        total: 100,
      },
    };
  };

  const pipeline = new OrderPipeline({ extractor: flakyExtractor, maxRetries: 3, baseBackoffMs: 5 });
  const res = await pipeline.ingest({ messageId: 'm-retry', filename: 'retry.pdf', content: 'raw' });

  assert.equal(attempts, 3);
  assert.equal(res.status, 'processed');
  assert.equal(res.order.po_number, 'PO-RETRY-01');
});

test('schema validator rejects unsupported currencies and negative quantities', () => {
  const result = validateOrderPayload({
    po_number: 'PO-BAD',
    supplier_name: 'Bad Co',
    customer_name: 'Buyer Co',
    issue_date: '2026-12-21',
    currency: 'ZZZ',
    confidence_score: 0.99,
    line_items: [{ sku: 'X', description: 'Broken', quantity: -2, unit_price: 10, line_total: -20 }],
    subtotal: -20,
    tax: 0,
    total: -20,
  });

  assert.equal(result.valid, false);
  assert.ok(result.errors.length >= 3);
});
