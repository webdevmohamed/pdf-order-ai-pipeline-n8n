import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateOrderPayload } from '../src/schema.mjs';
import { OrderPipeline } from '../src/pipeline.mjs';
import { buildTextPdf, extractTextFromPdfBuffer } from '../src/pdf.mjs';
import { createWorkerServer } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const samplePdf = (name) => fs.readFileSync(path.join(__dirname, '..', 'samples', name));

test('extracts text from real PDF 1.4 fixture buffers', () => {
  const buf = samplePdf('01-valid-po.pdf');
  assert.equal(buf.subarray(0, 5).toString('latin1'), '%PDF-');
  const text = extractTextFromPdfBuffer(buf);
  assert.ok(text.includes('PO_NUMBER: PO-2026-8841'));
  assert.ok(text.includes('TOTAL: 1095.05'));
});

test('accepts and normalizes a valid PDF purchase order', async () => {
  const pipeline = new OrderPipeline();
  const res = await pipeline.ingest({
    messageId: 'm-1',
    senderEmail: 'buyer@demo.example',
    filename: '01-valid-po.pdf',
    content: samplePdf('01-valid-po.pdf'),
  });

  assert.equal(res.status, 'processed');
  assert.equal(res.erpReferenceId, 'ERP-PO-2026-8841');
  assert.equal(res.order.subtotal_cents, 90500);
  assert.equal(res.order.total_cents, 109505);
  assert.equal(res.order.line_items.length, 2);
});

test('deduplicates re-forwarded PDFs via SHA-256 idempotency key', async () => {
  const pipeline = new OrderPipeline();
  const doc = {
    messageId: 'm-dup',
    senderEmail: 'buyer@demo.example',
    filename: '01-valid-po.pdf',
    content: samplePdf('01-valid-po.pdf'),
  };

  const first = await pipeline.ingest(doc);
  const second = await pipeline.ingest(doc);

  assert.equal(first.status, 'processed');
  assert.equal(second.status, 'duplicate_skipped');
  assert.equal(pipeline.orders.length, 1);
});

test('rejects arithmetic mismatch and routes to DLQ + Slack alert', async () => {
  const pipeline = new OrderPipeline();
  const res = await pipeline.ingest({
    messageId: 'm-math',
    senderEmail: 'orders@demo.example',
    filename: '02-math-mismatch-po.pdf',
    content: samplePdf('02-math-mismatch-po.pdf'),
  });

  assert.equal(res.status, 'review_required');
  assert.ok(res.errors.some((e) => e.includes('Total mismatch')));
  assert.equal(pipeline.orders.length, 0);
  assert.equal(pipeline.dlq.length, 1);
  assert.equal(pipeline.alerts.length, 1);
});

test('routes low-confidence scans to human review', async () => {
  const pipeline = new OrderPipeline({ minConfidence: 0.85 });
  const res = await pipeline.ingest({
    messageId: 'm-low',
    senderEmail: 'warehouse@demo.example',
    filename: '03-low-confidence-po.pdf',
    content: samplePdf('03-low-confidence-po.pdf'),
  });

  assert.equal(res.status, 'review_required');
  assert.ok(res.errors.some((e) => e.includes('below threshold')));
  assert.equal(pipeline.dlq.length, 1);
});

test('retries transient AI provider errors with backoff before succeeding', async () => {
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

test('worker HTTP server handles /health, base64 PDF /ingest, duplicates, and /dlq', async () => {
  const server = createWorkerServer(new OrderPipeline());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const pdfBase64 = samplePdf('01-valid-po.pdf').toString('base64');
    const firstRes = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messageId: 'http-1',
        senderEmail: 'ops@demo.example',
        filename: '01-valid-po.pdf',
        pdfBase64,
      }),
    });
    assert.equal(firstRes.status, 200);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.status, 'processed');
    assert.equal(firstBody.order.po_number, 'PO-2026-8841');

    const dupBody = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messageId: 'http-1',
        senderEmail: 'ops@demo.example',
        filename: '01-valid-po.pdf',
        pdfBase64,
      }),
    }).then((r) => r.json());
    assert.equal(dupBody.status, 'duplicate_skipped');

    const badRes = await fetch(`${baseUrl}/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messageId: 'http-2',
        filename: '02-math-mismatch-po.pdf',
        pdfBase64: samplePdf('02-math-mismatch-po.pdf').toString('base64'),
      }),
    });
    assert.equal(badRes.status, 202);

    const dlq = await fetch(`${baseUrl}/dlq`).then((r) => r.json());
    assert.equal(dlq.count, 1);

    // Ensure generated PDF round-trip works
    const customPdf = buildTextPdf(['LINE 1', 'LINE 2']);
    assert.equal(extractTextFromPdfBuffer(customPdf), 'LINE 1\nLINE 2');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
