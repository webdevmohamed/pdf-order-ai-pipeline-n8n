/**
 * Strict Purchase Order / Invoice Schema Validator + Arithmetic Reconciliation.
 * Prevents silent LLM hallucinations from ever reaching an ERP or CRM.
 */

const ALLOWED_CURRENCIES = new Set(['EUR', 'USD', 'GBP']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function roundCents(amount) {
  return Math.round(Number(amount) * 100);
}

export function validateOrderPayload(payload, options = {}) {
  const minConfidence = options.minConfidence ?? 0.85;
  const errors = [];

  if (!payload || typeof payload !== 'object') {
    return { valid: false, errors: ['Extraction payload must be a JSON object.'], normalized: null };
  }

  const requiredStrings = ['po_number', 'supplier_name', 'customer_name', 'issue_date', 'currency'];
  for (const field of requiredStrings) {
    if (typeof payload[field] !== 'string' || !payload[field].trim()) {
      errors.push(`Missing or empty required field: "${field}".`);
    }
  }

  if (payload.issue_date && !ISO_DATE_RE.test(payload.issue_date)) {
    errors.push(`Invalid "issue_date" format (expected YYYY-MM-DD): "${payload.issue_date}".`);
  }

  const currency = typeof payload.currency === 'string' ? payload.currency.trim().toUpperCase() : '';
  if (currency && !ALLOWED_CURRENCIES.has(currency)) {
    errors.push(`Unsupported currency "${currency}" (allowed: ${[...ALLOWED_CURRENCIES].join(', ')}).`);
  }

  const confidence = Number(payload.confidence_score);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    errors.push(`Invalid "confidence_score": expected a number between 0 and 1.`);
  } else if (confidence < minConfidence) {
    errors.push(`Confidence score ${confidence.toFixed(2)} is below threshold ${minConfidence.toFixed(2)} (requires human review).`);
  }

  if (!Array.isArray(payload.line_items) || payload.line_items.length === 0) {
    errors.push('Field "line_items" must be a non-empty array.');
  }

  let computedSubtotalCents = 0;
  const normalizedItems = [];

  if (Array.isArray(payload.line_items)) {
    payload.line_items.forEach((item, idx) => {
      const prefix = `line_items[${idx}]`;
      if (!item || typeof item !== 'object') {
        errors.push(`${prefix} must be an object.`);
        return;
      }
      if (!item.sku || typeof item.sku !== 'string') {
        errors.push(`${prefix}.sku is required.`);
      }
      if (!item.description || typeof item.description !== 'string') {
        errors.push(`${prefix}.description is required.`);
      }
      const qty = Number(item.quantity);
      const unitPrice = Number(item.unit_price);
      const lineTotal = Number(item.line_total);

      if (!Number.isFinite(qty) || qty <= 0) {
        errors.push(`${prefix}.quantity must be a positive number.`);
      }
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        errors.push(`${prefix}.unit_price must be a non-negative number.`);
      }
      if (!Number.isFinite(lineTotal) || lineTotal < 0) {
        errors.push(`${prefix}.line_total must be a non-negative number.`);
      }

      if (Number.isFinite(qty) && Number.isFinite(unitPrice) && Number.isFinite(lineTotal)) {
        const expectedCents = Math.round(qty * unitPrice * 100);
        const reportedCents = roundCents(lineTotal);
        if (Math.abs(expectedCents - reportedCents) > 1) {
          errors.push(
            `${prefix} math mismatch: ${qty} × ${unitPrice.toFixed(2)} = ${(expectedCents / 100).toFixed(2)}, but extracted line_total is ${lineTotal.toFixed(2)}.`
          );
        }
        computedSubtotalCents += reportedCents;
        normalizedItems.push({
          sku: item.sku.trim(),
          description: item.description.trim(),
          quantity: qty,
          unit_price_cents: roundCents(unitPrice),
          line_total_cents: reportedCents,
        });
      }
    });
  }

  const reportedSubtotalCents = roundCents(payload.subtotal);
  const reportedTaxCents = roundCents(payload.tax);
  const reportedTotalCents = roundCents(payload.total);

  if (!Number.isFinite(reportedSubtotalCents)) {
    errors.push('Field "subtotal" must be numeric.');
  } else if (normalizedItems.length > 0 && Math.abs(computedSubtotalCents - reportedSubtotalCents) > 1) {
    errors.push(
      `Subtotal mismatch: sum of line items is ${(computedSubtotalCents / 100).toFixed(2)}, but extracted subtotal is ${(reportedSubtotalCents / 100).toFixed(2)}.`
    );
  }

  if (!Number.isFinite(reportedTaxCents) || reportedTaxCents < 0) {
    errors.push('Field "tax" must be a non-negative number.');
  }

  if (!Number.isFinite(reportedTotalCents) || reportedTotalCents <= 0) {
    errors.push('Field "total" must be a positive number.');
  } else if (Number.isFinite(reportedSubtotalCents) && Number.isFinite(reportedTaxCents)) {
    const expectedTotalCents = reportedSubtotalCents + reportedTaxCents;
    if (Math.abs(expectedTotalCents - reportedTotalCents) > 1) {
      errors.push(
        `Total mismatch: subtotal (${(reportedSubtotalCents / 100).toFixed(2)}) + tax (${(reportedTaxCents / 100).toFixed(2)}) = ${(expectedTotalCents / 100).toFixed(2)}, but extracted total is ${(reportedTotalCents / 100).toFixed(2)}.`
      );
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, normalized: null };
  }

  return {
    valid: true,
    errors: [],
    normalized: {
      po_number: payload.po_number.trim(),
      supplier_name: payload.supplier_name.trim(),
      customer_name: payload.customer_name.trim(),
      issue_date: payload.issue_date.trim(),
      currency,
      confidence_score: Number(confidence.toFixed(3)),
      subtotal_cents: reportedSubtotalCents,
      tax_cents: reportedTaxCents,
      total_cents: reportedTotalCents,
      line_items: normalizedItems,
    },
  };
}
