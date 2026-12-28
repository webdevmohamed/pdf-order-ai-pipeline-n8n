/**
 * Minimal PDF 1.4 text builder and text-stream reader (zero external dependencies).
 * Generates valid, viewer-openable PDF invoices for fixtures and extracts plain text
 * from uncompressed PDF content streams (BT ... ET / Tj / TJ operators).
 */

function escapePdfString(line) {
  return String(line).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function unescapePdfString(raw) {
  return raw.replace(/\\\(/g, '(').replace(/\\\)/g, ')').replace(/\\\\/g, '\\');
}

/**
 * Builds a standards-compliant single-page PDF 1.4 Buffer from plain text lines.
 */
export function buildTextPdf(lines) {
  const textOps = ['BT', '/F1 10 Tf', '48 760 Td', '14 TL'];
  lines.forEach((line, index) => {
    if (index > 0) textOps.push('T*');
    textOps.push(`(${escapePdfString(line)}) Tj`);
  });
  textOps.push('ET');

  const streamContent = `${textOps.join('\n')}\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}endstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'latin1');
}

/**
 * Extracts text lines from a PDF Buffer.
 * Falls back to UTF-8 text when given a plain-text buffer.
 */
export function extractTextFromPdfBuffer(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const header = buf.subarray(0, 5).toString('latin1');
  if (header !== '%PDF-') {
    return buf.toString('utf8');
  }

  const raw = buf.toString('latin1');
  const lines = [];
  const tjRe = /\(((?:\\.|[^\\()])*)\)\s*Tj/g;
  let match;
  while ((match = tjRe.exec(raw)) !== null) {
    lines.push(unescapePdfString(match[1]));
  }

  if (lines.length === 0) {
    throw new Error('Could not extract uncompressed text stream from PDF. Pre-process scanned/compressed PDFs with pdftotext or OCR.');
  }

  return lines.join('\n');
}
