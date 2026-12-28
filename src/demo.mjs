import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OrderPipeline } from './pipeline.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.resolve(__dirname, '..', 'samples');

function loadPdfSample(filename) {
  return fs.readFileSync(path.join(SAMPLES_DIR, filename));
}

async function runDemo() {
  const pipeline = new OrderPipeline({ minConfidence: 0.85 });

  const incomingBatch = [
    {
      label: '1. Clean B2B Purchase Order (PDF Attachment)',
      messageId: 'msg-2026-0001',
      senderEmail: 'purchasing@northwind-demo.example',
      filename: '01-valid-po.pdf',
      content: loadPdfSample('01-valid-po.pdf'),
    },
    {
      label: '2. Duplicate Email Forward (Idempotency Check)',
      messageId: 'msg-2026-0001',
      senderEmail: 'purchasing@northwind-demo.example',
      filename: '01-valid-po.pdf',
      content: loadPdfSample('01-valid-po.pdf'),
    },
    {
      label: '3. Corrupted Total / Math Mismatch (Hallucination Guard)',
      messageId: 'msg-2026-0002',
      senderEmail: 'orders@apex-components.example',
      filename: '02-math-mismatch-po.pdf',
      content: loadPdfSample('02-math-mismatch-po.pdf'),
    },
    {
      label: '4. Blurry Scan Below Confidence Threshold (Human Review)',
      messageId: 'msg-2026-0003',
      senderEmail: 'warehouse@iberia-logistics.example',
      filename: '03-low-confidence-po.pdf',
      content: loadPdfSample('03-low-confidence-po.pdf'),
    },
  ];

  console.log('\n=== PDF & Email Order AI Pipeline Demo ===\n');

  for (const item of incomingBatch) {
    const result = await pipeline.ingest(item);
    console.log(`[${item.label}]`);
    console.log(`  Status : ${result.status.toUpperCase()}`);
    console.log(`  Key    : ${result.idempotencyKey.slice(0, 16)}...`);

    if (result.status === 'processed') {
      const o = result.order;
      console.log(`  ERP ID : ${result.erpReferenceId}`);
      console.log(`  Order  : ${o.po_number} | ${o.supplier_name} -> ${o.customer_name} | ${(o.total_cents / 100).toFixed(2)} ${o.currency} (${o.line_items.length} items)`);
    } else if (result.status === 'duplicate_skipped') {
      console.log(`  Action : Skipped duplicate (already synced as ${result.previousResult.erpReferenceId})`);
    } else if (result.errors?.length) {
      console.log('  Routed : Dead-Letter Queue + Slack Alert queued');
      for (const err of result.errors) {
        console.log(`    - ${err}`);
      }
    }
    console.log('');
  }

  console.log('--- Batch Summary ---');
  console.log(`  Synced to ERP     : ${pipeline.orders.length}`);
  console.log(`  DLQ / Human Review: ${pipeline.dlq.length}`);
  console.log(`  Slack Alerts Sent : ${pipeline.alerts.length}\n`);
}

runDemo().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
