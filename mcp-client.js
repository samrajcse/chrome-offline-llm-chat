/**
 * Browser MCP (Model Context Protocol) Client
 * Supports Streamable HTTP (JSON & SSE), Auto-detect Auth, No-Auth, and OAuth 2.1 + PKCE.
 * Only MCP connections & OAuth token exchanges touch the network; all AI inference remains 100% offline.
 */

const MCP_PROTOCOL_VERSION = '2025-03-26';

function randomBase64Url(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function base64UrlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createPkceChallenge(verifier) {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return base64UrlEncode(new Uint8Array(digest));
}

function parseWwwAuthenticate(headerValue) {
  if (!headerValue) return {};
  const result = {};
  const regex = /(\w+)="([^"]*)"/g;
  let match;
  while ((match = regex.exec(headerValue)) !== null) {
    result[match[1]] = match[2];
  }
  return result;
}

/**
 * Parses either application/json or text/event-stream (SSE) into a JSON-RPC payload.
 */
async function parseMcpResponse(response, expectedId) {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const rawText = await response.text();
  if (!rawText.trim()) {
    return null;
  }

  if (contentType.includes('text/event-stream')) {
    const events = rawText.split(/\r?\n\r?\n/);
    let lastJson = null;
    for (const block of events) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim());
      if (dataLines.length === 0) continue;
      const joined = dataLines.join('\n');
      if (joined === '[DONE]') continue;
      try {
        const parsed = JSON.parse(joined);
        lastJson = parsed;
        if (expectedId !== undefined && parsed.id === expectedId) {
          return parsed;
        }
      } catch {
        // Ignore non-JSON SSE comments or keepalives
      }
    }
    return lastJson;
  }

  return JSON.parse(rawText);
}

export class McpServerConnection {
  constructor(config, options = {}) {
    this.id = config.id || crypto.randomUUID();
    this.name = config.name || 'MCP Server';
    this.url = (config.url || '').trim();
    this.authMode = config.authMode || 'auto'; // 'auto' | 'noauth' | 'oauth'
    this.useProxy = Boolean(config.useProxy);

    // Optional OAuth overrides / state
    this.oauth = {
      clientId: config.oauth?.clientId || '',
      scope: config.oauth?.scope || '',
      authorizationEndpoint: config.oauth?.authorizationEndpoint || '',
      tokenEndpoint: config.oauth?.tokenEndpoint || '',
      registrationEndpoint: config.oauth?.registrationEndpoint || '',
      manualBearerToken: config.oauth?.manualBearerToken || '',
      accessToken: config.oauth?.accessToken || '',
      refreshToken: config.oauth?.refreshToken || '',
      expiresAt: config.oauth?.expiresAt || 0,
    };

    this.detectedAuthMode = config.detectedAuthMode || null; // 'noauth' | 'oauth'
    this.status = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'needs_oauth' | 'error'
    this.lastError = '';
    this.sessionId = null;
    this.tools = [];
    this.enabledTools = new Set(config.enabledTools || []);
    this.rpcCounter = 1;
    this.onChange = options.onChange || (() => {});
  }

  toJSON() {
    return {
      id: this.id,
      name: this.name,
      url: this.url,
      authMode: this.authMode,
      useProxy: this.useProxy,
      detectedAuthMode: this.detectedAuthMode,
      oauth: { ...this.oauth },
      enabledTools: Array.from(this.enabledTools),
    };
  }

  getEffectiveAuthMode() {
    if (this.authMode === 'noauth') return 'noauth';
    if (this.authMode === 'oauth') return 'oauth';
    return this.detectedAuthMode || 'auto';
  }

  getActiveToken() {
    if (this.oauth.manualBearerToken) {
      return this.oauth.manualBearerToken.trim();
    }
    if (this.oauth.accessToken) {
      return this.oauth.accessToken;
    }
    return '';
  }

  isTokenExpired() {
    if (this.oauth.manualBearerToken) return false;
    if (!this.oauth.expiresAt) return false;
    return Date.now() >= this.oauth.expiresAt - 15_000;
  }

  async transportFetch(targetUrl, init = {}) {
    if (!this.useProxy) {
      return fetch(targetUrl, init);
    }

    const headers = new Headers(init.headers || {});
    headers.set('X-Target-URL', targetUrl);
    headers.set('X-Target-Method', (init.method || 'GET').toUpperCase());

    return fetch('/mcp-proxy', {
      method: 'POST',
      headers,
      body: init.body,
    });
  }

  async sendRpc(method, params = {}, { includeAuth = true, isNotification = false } = {}) {
    const id = isNotification ? undefined : this.rpcCounter++;
    const payload = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
      ...(isNotification ? {} : { id }),
    };

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };

    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId;
    }

    if (includeAuth) {
      const token = this.getActiveToken();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    }

    const res = await this.transportFetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    const nextSessionId = res.headers.get('mcp-session-id');
    if (nextSessionId) {
      this.sessionId = nextSessionId;
    }

    return { response: res, id };
  }

  /**
   * Discovers OAuth 2.1 Protected Resource & Authorization Server metadata per MCP Auth spec.
   */
  async discoverOAuthMetadata(wwwAuthHeader = '') {
    if (this.oauth.authorizationEndpoint && this.oauth.tokenEndpoint) {
      return;
    }

    const parsedChallenge = parseWwwAuthenticate(wwwAuthHeader);
    const serverOrigin = new URL(this.url).origin;
    let authServerUrl = '';

    // 1. Try Protected Resource Metadata (RFC 9728)
    const prmCandidates = [];
    if (parsedChallenge.resource_metadata) {
      prmCandidates.push(parsedChallenge.resource_metadata);
    }
    prmCandidates.push(`${serverOrigin}/.well-known/oauth-protected-resource`);

    for (const candidate of prmCandidates) {
      try {
        const res = await this.transportFetch(candidate, { method: 'GET' });
        if (res.ok) {
          const meta = await res.json();
          if (Array.isArray(meta.authorization_servers) && meta.authorization_servers.length > 0) {
            authServerUrl = meta.authorization_servers[0];
            break;
          }
        }
      } catch {
        // Continue trying fallback discovery endpoints
      }
    }

    const asBase = (authServerUrl || parsedChallenge.as_uri || serverOrigin).replace(/\/$/, '');
    const asCandidates = [
      `${asBase}/.well-known/oauth-authorization-server`,
      `${asBase}/.well-known/openid-configuration`,
    ];

    for (const candidate of asCandidates) {
      try {
        const res = await this.transportFetch(candidate, { method: 'GET' });
        if (res.ok) {
          const meta = await res.json();
          if (meta.authorization_endpoint && meta.token_endpoint) {
            this.oauth.authorizationEndpoint = this.oauth.authorizationEndpoint || meta.authorization_endpoint;
            this.oauth.tokenEndpoint = this.oauth.tokenEndpoint || meta.token_endpoint;
            this.oauth.registrationEndpoint = this.oauth.registrationEndpoint || meta.registration_endpoint || '';
            if (!this.oauth.scope && Array.isArray(meta.scopes_supported)) {
              this.oauth.scope = meta.scopes_supported.slice(0, 6).join(' ');
            }
            return;
          }
        }
      } catch {
        // Try next candidate
      }
    }

    throw new Error(
      'Could not auto-discover OAuth endpoints. Expand "Advanced OAuth Settings" and enter Authorization & Token URLs manually.'
    );
  }

  async ensureClientRegistered(redirectUri) {
    if (this.oauth.clientId) return this.oauth.clientId;
    if (!this.oauth.registrationEndpoint) {
      throw new Error(
        'OAuth server does not advertise Dynamic Client Registration. Please enter a Client ID in Advanced OAuth Settings.'
      );
    }

    const res = await this.transportFetch(this.oauth.registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Offline Chrome AI Chat (MCP)',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });

    if (!res.ok) {
      throw new Error(`Dynamic client registration failed (${res.status}). Enter Client ID manually.`);
    }

    const data = await res.json();
    if (!data.client_id) {
      throw new Error('Dynamic client registration response missing client_id.');
    }
    this.oauth.clientId = data.client_id;
    this.onChange();
    return this.oauth.clientId;
  }

  async refreshAccessToken() {
    if (!this.oauth.refreshToken || !this.oauth.tokenEndpoint) {
      return false;
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: this.oauth.refreshToken,
      ...(this.oauth.clientId ? { client_id: this.oauth.clientId } : {}),
    });

    const res = await this.transportFetch(this.oauth.tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) return false;
    const tokenData = await res.json();
    if (!tokenData.access_token) return false;

    this.oauth.accessToken = tokenData.access_token;
    if (tokenData.refresh_token) {
      this.oauth.refreshToken = tokenData.refresh_token;
    }
    this.oauth.expiresAt = tokenData.expires_in ? Date.now() + tokenData.expires_in * 1000 : 0;
    this.onChange();
    return true;
  }

  /**
   * Runs interactive OAuth 2.1 Authorization Code + PKCE login in a popup window.
   */
  async startOAuthLogin() {
    this.lastError = '';
    this.status = 'connecting';
    this.onChange();

    try {
      await this.discoverOAuthMetadata();
      const redirectUri = `${window.location.origin}${window.location.pathname}`;
      const clientId = await this.ensureClientRegistered(redirectUri);

      const state = randomBase64Url(24);
      const codeVerifier = randomBase64Url(48);
      const codeChallenge = await createPkceChallenge(codeVerifier);

      const authUrl = new URL(this.oauth.authorizationEndpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      if (this.oauth.scope) {
        authUrl.searchParams.set('scope', this.oauth.scope);
      }

      const code = await new Promise((resolve, reject) => {
        const popup = window.open(authUrl.toString(), 'mcp_oauth_popup', 'width=560,height=680');
        if (!popup) {
          reject(new Error('Popup blocked by browser. Allow popups for localhost and try again.'));
          return;
        }

        const channel = new BroadcastChannel('mcp-oauth-callback');
        const timeout = setTimeout(() => {
          cleanup();
          reject(new Error('OAuth login timed out.'));
        }, 180_000);

        const pollClosed = setInterval(() => {
          if (popup.closed) {
            cleanup();
            reject(new Error('OAuth window was closed before completing sign-in.'));
          }
        }, 500);

        function cleanup() {
          clearTimeout(timeout);
          clearInterval(pollClosed);
          channel.close();
          window.removeEventListener('message', onWindowMessage);
        }

        function handlePayload(data) {
          if (!data || data.state !== state) return;
          cleanup();
          if (data.error) {
            reject(new Error(`OAuth error: ${data.error_description || data.error}`));
          } else if (data.code) {
            resolve(data.code);
          } else {
            reject(new Error('OAuth callback did not contain an authorization code.'));
          }
        }

        function onWindowMessage(event) {
          if (event.origin !== window.location.origin) return;
          handlePayload(event.data);
        }

        channel.onmessage = (event) => handlePayload(event.data);
        window.addEventListener('message', onWindowMessage);
      });

      // Exchange code for token
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
      });

      const tokenRes = await this.transportFetch(this.oauth.tokenEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString(),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        throw new Error(`Token exchange failed (${tokenRes.status}): ${errText}`);
      }

      const tokenData = await tokenRes.json();
      if (!tokenData.access_token) {
        throw new Error('Token endpoint did not return an access_token.');
      }

      this.oauth.accessToken = tokenData.access_token;
      if (tokenData.refresh_token) {
        this.oauth.refreshToken = tokenData.refresh_token;
      }
      this.oauth.expiresAt = tokenData.expires_in ? Date.now() + tokenData.expires_in * 1000 : 0;
      this.detectedAuthMode = 'oauth';
      this.onChange();

      await this.connect();
    } catch (err) {
      this.status = 'error';
      this.lastError = err.message;
      this.onChange();
    }
  }

  signOutOAuth() {
    this.oauth.accessToken = '';
    this.oauth.refreshToken = '';
    this.oauth.expiresAt = 0;
    this.sessionId = null;
    this.tools = [];
    this.status = this.getEffectiveAuthMode() === 'oauth' ? 'needs_oauth' : 'disconnected';
    this.onChange();
  }

  /**
   * Connects to the MCP server, performing auth auto-detection when authMode === 'auto'.
   */
  async connect() {
    if (!this.url) {
      this.status = 'error';
      this.lastError = 'Server URL is required.';
      this.onChange();
      return;
    }

    this.status = 'connecting';
    this.lastError = '';
    this.sessionId = null;
    this.onChange();

    try {
      // Refresh expired OAuth token if possible
      if (this.getEffectiveAuthMode() === 'oauth' && this.isTokenExpired()) {
        await this.refreshAccessToken();
      }

      const initParams = {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'offline-chrome-chat', version: '1.0.0' },
      };

      const includeAuthOnFirstTry =
        this.authMode === 'oauth' ||
        (this.authMode === 'auto' && Boolean(this.getActiveToken()));

      let { response, id } = await this.sendRpc('initialize', initParams, {
        includeAuth: includeAuthOnFirstTry,
      });

      // Handle Auto-detect or expired OAuth 401/403
      if (response.status === 401 || response.status === 403) {
        if (this.authMode === 'noauth') {
          throw new Error(`Server returned ${response.status} Unauthorized, but Auth Mode is set to No Auth.`);
        }

        this.detectedAuthMode = 'oauth';
        const wwwAuth = response.headers.get('www-authenticate') || '';

        // Try refreshing if we had a token
        if (includeAuthOnFirstTry && (await this.refreshAccessToken())) {
          const retried = await this.sendRpc('initialize', initParams, { includeAuth: true });
          response = retried.response;
          id = retried.id;
        } else {
          // Discover OAuth endpoints so user can click Sign In
          try {
            await this.discoverOAuthMetadata(wwwAuth);
          } catch (discErr) {
            this.lastError = discErr.message;
          }
          this.status = 'needs_oauth';
          this.onChange();
          return;
        }
      }

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      }

      if (this.authMode === 'auto' && !includeAuthOnFirstTry) {
        this.detectedAuthMode = 'noauth';
      } else if (this.authMode === 'auto' && includeAuthOnFirstTry) {
        this.detectedAuthMode = 'oauth';
      }

      const initPayload = await parseMcpResponse(response, id);
      if (initPayload?.error) {
        throw new Error(initPayload.error.message || 'MCP initialize failed.');
      }

      // Send notifications/initialized
      await this.sendRpc('notifications/initialized', {}, {
        includeAuth: this.getEffectiveAuthMode() !== 'noauth',
        isNotification: true,
      });

      // List tools
      await this.refreshTools();

      this.status = 'connected';
      this.lastError = '';
      this.onChange();
    } catch (err) {
      this.status = 'error';
      this.lastError = err.message || 'Failed to connect to MCP server.';
      this.onChange();
    }
  }

  disconnect() {
    this.status = 'disconnected';
    this.sessionId = null;
    this.tools = [];
    this.lastError = '';
    this.onChange();
  }

  async refreshTools() {
    const { response, id } = await this.sendRpc('tools/list', {}, {
      includeAuth: this.getEffectiveAuthMode() !== 'noauth',
    });

    if (!response.ok) {
      throw new Error(`tools/list failed (${response.status})`);
    }

    const data = await parseMcpResponse(response, id);
    if (data?.error) {
      throw new Error(data.error.message || 'tools/list error');
    }

    const tools = data?.result?.tools || [];
    this.tools = tools;
    // Enable newly discovered tools by default if none were explicitly configured yet
    if (this.enabledTools.size === 0) {
      for (const t of tools) {
        this.enabledTools.add(t.name);
      }
    }
  }

  async callTool(toolName, args = {}) {
    if (this.status !== 'connected') {
      throw new Error(`MCP server "${this.name}" is not connected.`);
    }

    if (this.getEffectiveAuthMode() === 'oauth' && this.isTokenExpired()) {
      const refreshed = await this.refreshAccessToken();
      if (!refreshed) {
        this.status = 'needs_oauth';
        this.onChange();
        throw new Error(`OAuth token expired for "${this.name}". Please sign in again.`);
      }
    }

    const { response, id } = await this.sendRpc(
      'tools/call',
      { name: toolName, arguments: args },
      { includeAuth: this.getEffectiveAuthMode() !== 'noauth' }
    );

    if (response.status === 401) {
      this.status = 'needs_oauth';
      this.onChange();
      throw new Error(`Unauthorized (401) calling "${toolName}". Please sign in again.`);
    }

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Tool call HTTP ${response.status}: ${errText.slice(0, 200)}`);
    }

    const data = await parseMcpResponse(response, id);
    if (data?.error) {
      throw new Error(data.error.message || 'MCP tool error');
    }

    return data?.result || { content: [] };
  }
}

export class McpManager {
  constructor(storageKey = 'offline_chat_mcp_state_v1', onChange = () => {}) {
    this.storageKey = storageKey;
    this.onChange = onChange;
    this.mcpEnabled = false;
    this.servers = [];
    this.load();
  }

  load() {
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      this.mcpEnabled = Boolean(parsed.mcpEnabled);
      this.servers = (parsed.servers || []).map(
        (cfg) => new McpServerConnection(cfg, { onChange: () => this.handleServerChange() })
      );
    } catch {
      this.servers = [];
    }
  }

  save() {
    const payload = {
      mcpEnabled: this.mcpEnabled,
      servers: this.servers.map((s) => s.toJSON()),
    };
    localStorage.setItem(this.storageKey, JSON.stringify(payload));
  }

  handleServerChange() {
    this.save();
    this.onChange();
  }

  setMcpEnabled(enabled) {
    this.mcpEnabled = Boolean(enabled);
    this.save();
    this.onChange();
  }

  addServer(config) {
    const server = new McpServerConnection(config, {
      onChange: () => this.handleServerChange(),
    });
    this.servers.push(server);
    this.save();
    this.onChange();
    return server;
  }

  removeServer(id) {
    this.servers = this.servers.filter((s) => s.id !== id);
    this.save();
    this.onChange();
  }

  getActiveTools() {
    if (!this.mcpEnabled) return [];
    const list = [];
    for (const server of this.servers) {
      if (server.status !== 'connected') continue;
      for (const tool of server.tools) {
        if (server.enabledTools.has(tool.name)) {
          list.push({
            serverId: server.id,
            serverName: server.name,
            name: tool.name,
            description: tool.description || '',
            inputSchema: tool.inputSchema || { type: 'object', properties: {} },
          });
        }
      }
    }
    return list;
  }

  async callToolByName(toolName, args = {}) {
    if (!this.mcpEnabled) {
      throw new Error('MCP is disabled.');
    }
    for (const server of this.servers) {
      if (server.status !== 'connected') continue;
      const found = server.tools.find(
        (t) => t.name === toolName && server.enabledTools.has(t.name)
      );
      if (found) {
        return await server.callTool(toolName, args);
      }
    }
    throw new Error(`Tool "${toolName}" is not available on any connected MCP server.`);
  }
}
