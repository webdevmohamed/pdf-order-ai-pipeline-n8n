import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { OrderPipeline } from './pipeline.mjs';

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request payload exceeds 5MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createWorkerServer(pipeline = new OrderPipeline()) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          provider: process.env.AI_PROVIDER || 'mock',
          processed: pipeline.orders.length,
          dlq: pipeline.dlq.length,
        });
      }

      if (req.method === 'GET' && url.pathname === '/orders') {
        return sendJson(res, 200, { count: pipeline.orders.length, items: pipeline.orders });
      }

      if (req.method === 'GET' && url.pathname === '/dlq') {
        return sendJson(res, 200, { count: pipeline.dlq.length, items: pipeline.dlq });
      }

      if (req.method === 'POST' && url.pathname === '/ingest') {
        const raw = await readBody(req);
        const body = JSON.parse(raw || '{}');
        const content = body.pdfBase64
          ? Buffer.from(body.pdfBase64, 'base64')
          : body.rawText || body.content || '';

        if (!content || (Buffer.isBuffer(content) && content.length === 0)) {
          return sendJson(res, 400, { error: 'Provide either "pdfBase64" or "rawText".' });
        }

        const result = await pipeline.ingest({
          messageId: body.messageId || '',
          senderEmail: body.senderEmail || 'webhook@unknown',
          filename: body.filename || 'order.pdf',
          content,
        });

        const httpStatus = result.status === 'processed' || result.status === 'duplicate_skipped' ? 200 : 202;
        return sendJson(res, httpStatus, result);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3001);
  const host = process.env.HOST || '0.0.0.0';
  const server = createWorkerServer();
  server.listen(port, host, () => {
    console.log(`Order validator worker listening on http://${host}:${port}`);
  });
}
