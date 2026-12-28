/**
 * Structured AI Order Extractor.
 * Supports Anthropic Claude, OpenAI, and deterministic offline "mock" mode for CI/demos.
 */

export const EXTRACTION_SYSTEM_PROMPT = `You are a deterministic B2B order & invoice extraction engine.
Extract ONLY the following JSON schema from the raw document text. Return raw JSON without markdown fences.
{
  "po_number": "string",
  "supplier_name": "string",
  "customer_name": "string",
  "issue_date": "YYYY-MM-DD",
  "currency": "EUR|USD|GBP",
  "confidence_score": 0.0,
  "line_items": [
    { "sku": "string", "description": "string", "quantity": 1, "unit_price": 0.0, "line_total": 0.0 }
  ],
  "subtotal": 0.0,
  "tax": 0.0,
  "total": 0.0
}`;

function extractJsonText(rawText) {
  const cleaned = String(rawText || '').trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(cleaned);
}

/**
 * Deterministic parser for synthetic fixture text used in offline demos & unit tests.
 */
function mockExtractFromText(rawText) {
  const getField = (label) => {
    const match = rawText.match(new RegExp(`^${label}:\\s*(.+)$`, 'mi'));
    return match ? match[1].trim() : '';
  };

  const lineItems = [];
  const itemRe = /^-\s+([A-Z0-9-]+)\s*\|\s*(.+?)\s*\|\s*qty=(\d+(?:\.\d+)?)\s*\|\s*unit=(\d+(?:\.\d+)?)\s*\|\s*total=(\d+(?:\.\d+)?)/gim;
  let match;
  while ((match = itemRe.exec(rawText)) !== null) {
    lineItems.push({
      sku: match[1].trim(),
      description: match[2].trim(),
      quantity: Number(match[3]),
      unit_price: Number(match[4]),
      line_total: Number(match[5]),
    });
  }

  return {
    po_number: getField('PO_NUMBER'),
    supplier_name: getField('SUPPLIER'),
    customer_name: getField('CUSTOMER'),
    issue_date: getField('ISSUE_DATE'),
    currency: getField('CURRENCY'),
    confidence_score: Number(getField('OCR_CONFIDENCE') || '0.96'),
    line_items: lineItems,
    subtotal: Number(getField('SUBTOTAL') || '0'),
    tax: Number(getField('TAX') || '0'),
    total: Number(getField('TOTAL') || '0'),
  };
}

async function callAnthropic(rawText, { apiKey, model, baseUrl }) {
  const endpoint = `${(baseUrl || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: model || 'claude-sonnet-4-5-20250929',
      max_tokens: 1200,
      temperature: 0,
      system: EXTRACTION_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: rawText }],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Anthropic API HTTP ${response.status}: ${body.slice(0, 200)}`);
  }

  const data = await response.json();
  const textBlock = data.content?.find((b) => b.type === 'text')?.text;
  return extractJsonText(textBlock);
}

async function callOpenAI(rawText, { apiKey, model, baseUrl }) {
  const endpoint = `${(baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com').replace(/\/$/, '')}/v1/chat/completions`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || 'gpt-4.1-mini',
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
        { role: 'user', content: rawText },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`OpenAI API HTTP ${response.status}: ${body.slice(0, 200)}`);
  }

  const data = await response.json();
  return extractJsonText(data.choices?.[0]?.message?.content);
}

export async function extractOrderDocument(rawText, config = {}) {
  const provider = (config.provider || process.env.AI_PROVIDER || 'mock').toLowerCase();

  if (provider === 'anthropic') {
    const apiKey = config.anthropicApiKey || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required when AI_PROVIDER=anthropic.');
    return {
      provider: 'anthropic',
      payload: await callAnthropic(rawText, {
        apiKey,
        model: config.model || process.env.ANTHROPIC_MODEL,
        baseUrl: config.baseUrl,
      }),
    };
  }

  if (provider === 'openai') {
    const apiKey = config.openaiApiKey || process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('OPENAI_API_KEY is required when AI_PROVIDER=openai.');
    return {
      provider: 'openai',
      payload: await callOpenAI(rawText, {
        apiKey,
        model: config.model || process.env.OPENAI_MODEL,
        baseUrl: config.baseUrl,
      }),
    };
  }

  return {
    provider: 'mock',
    payload: mockExtractFromText(rawText),
  };
}
