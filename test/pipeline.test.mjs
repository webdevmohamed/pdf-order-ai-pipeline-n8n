import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateOrderPayload } from '../src/schema.mjs';
import { extractOrderDocument } from '../src/extractor.mjs';
import { OrderPipeline } from '../src/pipeline.mjs';
import { buildTextPdf, extractTextFromPdfBuffer } from '../src/pdf.mjs';
import { createWorkerServer } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const samplePdf = (name) => fs.readFileSync(path.join(REPO_ROOT, 'samples', name));

function startStubServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      await handler(req, res, rawBody);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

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

test('Anthropic and OpenAI HTTP adapters send valid wire requests and parse JSON responses', async () => {
  const validOrderJson = {
    po_number: 'PO-WIRE-99',
    supplier_name: 'Wire Test S.L.',
    customer_name: 'Buyer Corp',
    issue_date: '2026-12-28',
    currency: 'EUR',
    confidence_score: 0.96,
    line_items: [{ sku: 'W-1', description: 'Adapter', quantity: 2, unit_price: 25, line_total: 50 }],
    subtotal: 50,
    tax: 10.5,
    total: 60.5,
  };

  let anthropicHeaders = null;
  const anthropicStub = await startStubServer((req, res, rawBody) => {
    anthropicHeaders = req.headers;
    assert.equal(req.url, '/v1/messages');
    const parsed = JSON.parse(rawBody);
    assert.equal(parsed.temperature, 0);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text: '```json\n' + JSON.stringify(validOrderJson) + '\n```' }] }));
  });

  let openaiHeaders = null;
  const openaiStub = await startStubServer((req, res, rawBody) => {
    openaiHeaders = req.headers;
    assert.equal(req.url, '/v1/chat/completions');
    const parsed = JSON.parse(rawBody);
    assert.equal(parsed.response_format.type, 'json_object');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(validOrderJson) } }] }));
  });

  try {
    const aRes = await extractOrderDocument('raw order text', {
      provider: 'anthropic',
      anthropicApiKey: 'test-key-a',
      baseUrl: anthropicStub.url,
    });
    assert.equal(anthropicHeaders['x-api-key'], 'test-key-a');
    assert.equal(anthropicHeaders['anthropic-version'], '2023-06-01');
    assert.equal(aRes.provider, 'anthropic');
    assert.equal(aRes.payload.po_number, 'PO-WIRE-99');

    const oRes = await extractOrderDocument('raw order text', {
      provider: 'openai',
      openaiApiKey: 'test-key-o',
      baseUrl: openaiStub.url,
    });
    assert.equal(openaiHeaders.authorization, 'Bearer test-key-o');
    assert.equal(oRes.provider, 'openai');
    assert.equal(oRes.payload.po_number, 'PO-WIRE-99');
  } finally {
    await anthropicStub.close();
    await openaiStub.close();
  }
});

test('default ERP and Slack webhooks deliver real HTTP POST payloads when configured', async () => {
  let erpReceived = null;
  let erpAuth = null;
  const erpStub = await startStubServer((req, res, rawBody) => {
    erpAuth = req.headers.authorization;
    erpReceived = JSON.parse(rawBody);
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'ERP-LIVE-777' }));
  });

  let slackReceived = null;
  const slackStub = await startStubServer((req, res, rawBody) => {
    slackReceived = JSON.parse(rawBody);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });

  const prevErp = process.env.ERP_WEBHOOK_URL;
  const prevToken = process.env.ERP_API_TOKEN;
  const prevSlack = process.env.SLACK_ALERT_WEBHOOK_URL;
  process.env.ERP_WEBHOOK_URL = erpStub.url;
  process.env.ERP_API_TOKEN = 'erp-secret-token';
  process.env.SLACK_ALERT_WEBHOOK_URL = slackStub.url;

  try {
    const pipeline = new OrderPipeline();
    const ok = await pipeline.ingest({
      messageId: 'live-1',
      senderEmail: 'buyer@demo.example',
      filename: '01-valid-po.pdf',
      content: samplePdf('01-valid-po.pdf'),
    });
    assert.equal(ok.status, 'processed');
    assert.equal(ok.erpReferenceId, 'ERP-LIVE-777');
    assert.equal(erpAuth, 'Bearer erp-secret-token');
    assert.equal(erpReceived.total_cents, 109505);

    const bad = await pipeline.ingest({
      messageId: 'live-2',
      senderEmail: 'orders@demo.example',
      filename: '02-math-mismatch-po.pdf',
      content: samplePdf('02-math-mismatch-po.pdf'),
    });
    assert.equal(bad.status, 'review_required');
    assert.ok(slackReceived.text.includes('02-math-mismatch-po.pdf'));
    assert.ok(Array.isArray(slackReceived.blocks));
  } finally {
    if (prevErp === undefined) delete process.env.ERP_WEBHOOK_URL; else process.env.ERP_WEBHOOK_URL = prevErp;
    if (prevToken === undefined) delete process.env.ERP_API_TOKEN; else process.env.ERP_API_TOKEN = prevToken;
    if (prevSlack === undefined) delete process.env.SLACK_ALERT_WEBHOOK_URL; else process.env.SLACK_ALERT_WEBHOOK_URL = prevSlack;
    await erpStub.close();
    await slackStub.close();
  }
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

    const customPdf = buildTextPdf(['LINE 1', 'LINE 2']);
    assert.equal(extractTextFromPdfBuffer(customPdf), 'LINE 1\nLINE 2');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('n8n workflow JSON, Postgres init.sql, and docker-compose.yml are internally consistent', () => {
  const wfRaw = fs.readFileSync(path.join(REPO_ROOT, 'workflows', 'pdf-order-ai-pipeline.json'), 'utf8');
  const wf = JSON.parse(wfRaw);
  const nodeNames = new Set(wf.nodes.map((n) => n.name));

  // Verify every connection points to existing nodes
  for (const [source, outputs] of Object.entries(wf.connections)) {
    assert.ok(nodeNames.has(source), `Connection source missing: ${source}`);
    for (const branch of outputs.main || []) {
      for (const edge of branch) {
        assert.ok(nodeNames.has(edge.node), `Connection target missing: ${edge.node}`);
      }
    }
  }

  // Verify every $('Node Name') expression references a real node
  const refRe = /\$\('([^']+)'\)/g;
  let match;
  while ((match = refRe.exec(wfRaw)) !== null) {
    assert.ok(nodeNames.has(match[1]), `Expression references unknown node: ${match[1]}`);
  }

  // Verify init.sql defines every table referenced by the n8n workflow
  const sql = fs.readFileSync(path.join(REPO_ROOT, 'db', 'init.sql'), 'utf8');
  for (const table of ['processed_documents', 'order_extractions', 'dead_letter_queue']) {
    assert.ok(sql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `Missing table in db/init.sql: ${table}`);
  }

  // Verify docker-compose mounted files exist
  const compose = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.ok(compose.includes('./db/init.sql'));
  assert.ok(compose.includes('./workflows'));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'Dockerfile')));
});
