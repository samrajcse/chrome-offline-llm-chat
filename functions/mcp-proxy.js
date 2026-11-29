/**
 * Cloudflare Pages Function: /mcp-proxy
 * Relays MCP JSON-RPC and OAuth discovery/token requests to remote MCP servers
 * that do not expose CORS headers to browser origins.
 */
export async function onRequestPost(context) {
  const { request } = context;
  const targetUrlRaw = request.headers.get('x-target-url');
  const targetMethod = (request.headers.get('x-target-method') || 'POST').toUpperCase();

  if (!targetUrlRaw) {
    return new Response(JSON.stringify({ error: 'Missing X-Target-URL header' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrlRaw);
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid X-Target-URL' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return new Response(JSON.stringify({ error: 'Only http/https targets are allowed' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const forwardHeaders = new Headers();
  for (const key of ['accept', 'authorization', 'content-type', 'mcp-session-id']) {
    const val = request.headers.get(key);
    if (val) forwardHeaders.set(key, val);
  }

  const hasBody = targetMethod !== 'GET' && targetMethod !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : undefined;

  try {
    const upstream = await fetch(parsedUrl.toString(), {
      method: targetMethod,
      headers: forwardHeaders,
      body: body && body.byteLength > 0 ? body : undefined,
    });

    const responseHeaders = new Headers({
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-store',
    });

    const sessionId = upstream.headers.get('mcp-session-id');
    if (sessionId) responseHeaders.set('Mcp-Session-Id', sessionId);

    const wwwAuth = upstream.headers.get('www-authenticate');
    if (wwwAuth) responseHeaders.set('WWW-Authenticate', wwwAuth);

    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: `Proxy fetch failed: ${err.message}` }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
