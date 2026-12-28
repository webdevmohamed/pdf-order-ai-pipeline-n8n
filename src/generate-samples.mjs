import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTextPdf } from './pdf.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.resolve(__dirname, '..', 'samples');

const FIXTURES = [
  {
    filename: '01-valid-po.pdf',
    lines: [
      'PURCHASE ORDER (SYNTHETIC SAMPLE)',
      'PO_NUMBER: PO-2026-8841',
      'SUPPLIER: Northwind Industrial Supply S.L.',
      'CUSTOMER: Iberian Retail Ops Ltd.',
      'ISSUE_DATE: 2026-12-18',
      'CURRENCY: EUR',
      'OCR_CONFIDENCE: 0.97',
      '',
      'LINE ITEMS:',
      '- NW-4401 | Industrial Barcode Scanner USB-C | qty=4 | unit=145.00 | total=580.00',
      '- NW-8820 | Thermal Label Roll 100x150mm (Box 12) | qty=10 | unit=32.50 | total=325.00',
      '',
      'SUBTOTAL: 905.00',
      'TAX: 190.05',
      'TOTAL: 1095.05',
    ],
  },
  {
    filename: '02-math-mismatch-po.pdf',
    lines: [
      'PURCHASE ORDER (SYNTHETIC SAMPLE - INTENTIONAL MATH MISMATCH)',
      'PO_NUMBER: PO-2026-8842',
      'SUPPLIER: Apex Components GmbH',
      'CUSTOMER: Iberian Retail Ops Ltd.',
      'ISSUE_DATE: 2026-12-19',
      'CURRENCY: EUR',
      'OCR_CONFIDENCE: 0.94',
      '',
      'LINE ITEMS:',
      '- AP-102 | Stainless Mounting Bracket | qty=5 | unit=40.00 | total=200.00',
      '- AP-309 | DIN Rail Power Supply 24V | qty=2 | unit=120.00 | total=240.00',
      '',
      'SUBTOTAL: 440.00',
      'TAX: 92.40',
      'TOTAL: 580.00',
    ],
  },
  {
    filename: '03-low-confidence-po.pdf',
    lines: [
      'PURCHASE ORDER (SYNTHETIC SAMPLE - LOW OCR CONFIDENCE)',
      'PO_NUMBER: PO-2026-8843',
      'SUPPLIER: Iberia Logistics Packaging',
      'CUSTOMER: Atlantic Fulfillment Co.',
      'ISSUE_DATE: 2026-12-20',
      'CURRENCY: EUR',
      'OCR_CONFIDENCE: 0.68',
      '',
      'LINE ITEMS:',
      '- IB-550 | Heavy-Duty Corrugated Pallet Box | qty=20 | unit=14.00 | total=280.00',
      '',
      'SUBTOTAL: 280.00',
      'TAX: 58.80',
      'TOTAL: 338.80',
    ],
  },
];

fs.mkdirSync(SAMPLES_DIR, { recursive: true });
for (const fixture of FIXTURES) {
  const outPath = path.join(SAMPLES_DIR, fixture.filename);
  fs.writeFileSync(outPath, buildTextPdf(fixture.lines));
  console.log(`Generated ${fixture.filename}`);
}
