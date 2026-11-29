import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleMcpProxy(req, res) {
  const targetUrlRaw = req.headers['x-target-url'];
  const targetMethod = String(req.headers['x-target-method'] || 'POST').toUpperCase();

  if (!targetUrlRaw || typeof targetUrlRaw !== 'string') {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Missing X-Target-URL header' }));
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrlRaw);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid X-Target-URL' }));
    return;
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Only http/https targets are allowed' }));
    return;
  }

  const forwardHeaders = {};
  for (const key of ['accept', 'authorization', 'content-type', 'mcp-session-id']) {
    if (req.headers[key]) {
      forwardHeaders[key] = req.headers[key];
    }
  }

  const body =
    targetMethod === 'GET' || targetMethod === 'HEAD' ? undefined : await readRequestBody(req);

  try {
    const upstream = await fetch(parsedUrl.toString(), {
      method: targetMethod,
      headers: forwardHeaders,
      body: body && body.length > 0 ? body : undefined,
    });

    const responseHeaders = {
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    };
    const sessionId = upstream.headers.get('mcp-session-id');
    if (sessionId) responseHeaders['Mcp-Session-Id'] = sessionId;

    const wwwAuth = upstream.headers.get('www-authenticate');
    if (wwwAuth) responseHeaders['WWW-Authenticate'] = wwwAuth;

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, responseHeaders);
    res.end(buf);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Proxy fetch failed: ${err.message}` }));
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://localhost:${PORT}`);

  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, proxy: true }));
    return;
  }

  if (url.pathname === '/mcp-proxy') {
    await handleMcpProxy(req, res);
    return;
  }

  const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(__dirname, safePath);

  if (!fullPath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const data = await fs.readFile(fullPath);
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Offline Chrome AI Chat running at http://localhost:${PORT}`);
});
