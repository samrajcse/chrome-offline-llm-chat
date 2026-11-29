import { McpManager } from './mcp-client.js';

// Handle OAuth popup redirect callback immediately if opened as OAuth redirect target
(function handleOAuthRedirectIfPresent() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const state = params.get('state');
  const error = params.get('error');
  const errorDescription = params.get('error_description');

  if (state && (code || error)) {
    const payload = {
      code,
      state,
      error,
      error_description: errorDescription,
    };
    try {
      const channel = new BroadcastChannel('mcp-oauth-callback');
      channel.postMessage(payload);
      channel.close();
    } catch {
      // Fallback to window.opener
    }
    if (window.opener) {
      window.opener.postMessage(payload, window.location.origin);
      window.close();
    } else {
      document.body.innerHTML =
        '<div style="padding:2rem;font-family:system-ui;color:#f1f5f9;">OAuth complete. You may close this tab.</div>';
    }
  }
})();

// DOM References
const modelBadge = document.getElementById('modelBadge');
const mcpBadge = document.getElementById('mcpBadge');
const statusText = document.getElementById('statusText');
const toggleMcpDrawerBtn = document.getElementById('toggleMcpDrawerBtn');
const closeMcpDrawerBtn = document.getElementById('closeMcpDrawerBtn');
const resetChatBtn = document.getElementById('resetChatBtn');
const mcpSidebar = document.getElementById('mcpSidebar');

const chatMessages = document.getElementById('chatMessages');
const chatForm = document.getElementById('chatForm');
const promptInput = document.getElementById('promptInput');
const sendBtn = document.getElementById('sendBtn');
const activeToolsHint = document.getElementById('activeToolsHint');

const mcpGlobalToggle = document.getElementById('mcpGlobalToggle');
const addServerForm = document.getElementById('addServerForm');
const serverNameInput = document.getElementById('serverNameInput');
const serverUrlInput = document.getElementById('serverUrlInput');
const serverAuthSelect = document.getElementById('serverAuthSelect');
const serverProxyCheckbox = document.getElementById('serverProxyCheckbox');
const oauthClientIdInput = document.getElementById('oauthClientIdInput');
const oauthScopeInput = document.getElementById('oauthScopeInput');
const oauthAuthUrlInput = document.getElementById('oauthAuthUrlInput');
const oauthTokenUrlInput = document.getElementById('oauthTokenUrlInput');
const oauthManualTokenInput = document.getElementById('oauthManualTokenInput');
const serversList = document.getElementById('serversList');

// State
let session = null;
let isGenerating = false;
let sessionNeedsToolSync = false;
let conversationHistory = []; // { role: 'user' | 'assistant', content: string }

const mcpManager = new McpManager('offline_chat_mcp_state_v1', () => {
  sessionNeedsToolSync = true;
  renderMcpUi();
});

// Check if local CORS proxy server is running
async function detectLocalProxy() {
  try {
    const res = await fetch('/health');
    if (res.ok) {
      const data = await res.json();
      if (data?.proxy) {
        serverProxyCheckbox.checked = true;
      }
    }
  } catch {
    // Running without local proxy server; direct fetch will be used
  }
}

// Safe HTML & lightweight markdown renderer (no external dependencies)
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderMarkdownLite(text) {
  const escaped = escapeHtml(text);
  // Fenced code blocks
  let html = escaped.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, _lang, code) => {
    return `<pre><code>${code.trim()}</code></pre>`;
  });
  // Inline code
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Bold
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Line breaks outside <pre>
  const parts = html.split(/(<pre>[\s\S]*?<\/pre>)/g);
  return parts
    .map((part) => (part.startsWith('<pre>') ? part : part.replace(/\n/g, '<br>')))
    .join('');
}

function clearEmptyState() {
  const empty = chatMessages.querySelector('.empty-state');
  if (empty) empty.remove();
}

function appendMessage(role, text = '') {
  clearEmptyState();
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  if (role === 'assistant') {
    div.innerHTML = renderMarkdownLite(text);
  } else {
    div.textContent = text;
  }
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return div;
}

function createGeminiThinkingBubble(label = 'Thinking...', sublabel = 'On-device Gemini Nano') {
  clearEmptyState();
  const bubble = document.createElement('div');
  bubble.className = 'msg assistant';

  const renderState = (nextLabel, nextSub) => {
    bubble.innerHTML = `
      <div class="gemini-thinking">
        <svg class="gemini-sparkle-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2L14.8 9.2L22 12L14.8 14.8L12 22L9.2 14.8L2 12L9.2 9.2L12 2Z"/>
        </svg>
        <div>
          <div class="gemini-thinking-text">${escapeHtml(nextLabel)}</div>
          ${nextSub ? `<div class="gemini-thinking-sub">${escapeHtml(nextSub)}</div>` : ''}
        </div>
      </div>
    `;
    chatMessages.scrollTop = chatMessages.scrollHeight;
  };

  renderState(label, sublabel);
  chatMessages.appendChild(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  return {
    element: bubble,
    setPhase(nextLabel, nextSub = '') {
      renderState(nextLabel, nextSub);
    },
    setContent(text) {
      bubble.innerHTML = renderMarkdownLite(text);
      chatMessages.scrollTop = chatMessages.scrollHeight;
    },
    remove() {
      bubble.remove();
    },
  };
}

function appendToolCard(toolName, args) {
  clearEmptyState();
  const card = document.createElement('div');
  card.className = 'tool-card';

  const header = document.createElement('div');
  header.className = 'tool-card-header';
  header.innerHTML = `
    <span class="tool-card-title">
      <span>MCP Tool: <code>${escapeHtml(toolName)}</code></span>
    </span>
    <span class="badge warn" data-role="status">Running...</span>
  `;
  header.addEventListener('click', () => card.classList.toggle('open'));

  const body = document.createElement('div');
  body.className = 'tool-card-body';
  body.innerHTML = `
    <div><strong>Arguments</strong></div>
    <pre>${escapeHtml(JSON.stringify(args || {}, null, 2))}</pre>
    <div style="margin-top:0.5rem;"><strong>Result</strong></div>
    <pre data-role="result">Waiting for response...</pre>
  `;

  card.appendChild(header);
  card.appendChild(body);
  chatMessages.appendChild(card);
  chatMessages.scrollTop = chatMessages.scrollHeight;

  return {
    setResult(resultText, isError = false) {
      const badge = card.querySelector('[data-role="status"]');
      const resultPre = card.querySelector('[data-role="result"]');
      badge.textContent = isError ? 'Error' : 'Done';
      badge.className = `badge ${isError ? 'err' : 'ok'}`;
      resultPre.textContent = resultText;
      chatMessages.scrollTop = chatMessages.scrollHeight;
    },
  };
}

function buildSystemPrompt() {
  const tools = mcpManager.getActiveTools();
  if (tools.length === 0) {
    return (
      'You are a concise, helpful offline AI assistant running locally in Google Chrome. ' +
      'Answer user questions clearly and accurately.'
    );
  }

  const toolDescriptions = tools
    .map((t) => {
      const schemaStr = JSON.stringify(t.inputSchema || {});
      return `- ${t.name} (from ${t.serverName}): ${t.description || 'No description'}. Parameters JSON Schema: ${schemaStr}`;
    })
    .join('\n');

  return [
    'You are a concise, helpful offline AI assistant running locally in Google Chrome.',
    'You have access to the following external MCP tools:',
    toolDescriptions,
    '',
    'RULES FOR USING TOOLS:',
    '1. If you need real-time or external data from one of the tools above to answer the user, respond ONLY with a single JSON object in this exact format:',
    '{"tool": "<tool_name>", "arguments": { ... }}',
    '2. Do NOT include any extra text before or after the JSON object when calling a tool.',
    '3. If you do NOT need a tool, or after you receive the tool result, answer the user directly in plain text/markdown.',
  ].join('\n');
}

/**
 * Extracts a tool call JSON object from model output if present and valid.
 */
function parseToolCall(text, activeTools) {
  const trimmed = text.trim();
  const candidates = [trimmed];

  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch) {
    candidates.unshift(fencedMatch[1].trim());
  }

  const braceStart = trimmed.indexOf('{');
  const braceEnd = trimmed.lastIndexOf('}');
  if (braceStart !== -1 && braceEnd > braceStart) {
    candidates.push(trimmed.slice(braceStart, braceEnd + 1));
  }

  const validNames = new Set(activeTools.map((t) => t.name));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.tool === 'string' &&
        validNames.has(parsed.tool)
      ) {
        return {
          tool: parsed.tool,
          arguments: parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {},
        };
      }
    } catch {
      // Not valid JSON
    }
  }
  return null;
}

function formatMcpToolResult(result) {
  if (!result) return 'No output.';
  if (Array.isArray(result.content)) {
    return result.content
      .map((item) => {
        if (item.type === 'text') return item.text;
        return JSON.stringify(item, null, 2);
      })
      .join('\n');
  }
  return JSON.stringify(result, null, 2);
}

async function initLanguageModelSession(replayHistory = false) {
  if (typeof LanguageModel === 'undefined') {
    modelBadge.textContent = 'Unavailable';
    modelBadge.className = 'badge err';
    statusText.textContent =
      'Chrome LanguageModel API not found. Open in Chrome with Prompt API enabled over http://localhost.';
    sendBtn.disabled = true;
    return false;
  }

  const availability = await LanguageModel.availability();
  if (availability === 'unavailable') {
    modelBadge.textContent = 'Unavailable';
    modelBadge.className = 'badge err';
    statusText.textContent = 'On-device Gemini Nano model is unavailable on this hardware.';
    sendBtn.disabled = true;
    return false;
  }

  if (session) {
    try {
      session.destroy();
    } catch {
      // Ignore destroy errors
    }
    session = null;
  }

  modelBadge.textContent = availability === 'available' ? 'Loading...' : 'Downloading...';
  modelBadge.className = 'badge warn';
  statusText.textContent =
    availability === 'available'
      ? 'Loading local on-device model into memory...'
      : 'Downloading on-device model to Chrome...';

  const initialPrompts = [{ role: 'system', content: buildSystemPrompt() }];
  if (replayHistory && conversationHistory.length > 0) {
    for (const msg of conversationHistory.slice(-10)) {
      initialPrompts.push(msg);
    }
  }

  session = await LanguageModel.create({
    initialPrompts,
    monitor(m) {
      m.addEventListener('downloadprogress', (e) => {
        const pct = e.total ? ((e.loaded / e.total) * 100).toFixed(0) : Math.round(e.loaded * 100);
        modelBadge.textContent = `Downloading ${pct}%`;
        statusText.textContent = `Downloading on-device model: ${pct}%`;
      });
    },
  });

  sessionNeedsToolSync = false;
  modelBadge.textContent = 'Offline Ready';
  modelBadge.className = 'badge ok';
  statusText.textContent = 'Ready (100% offline Chrome LanguageModel)';
  sendBtn.disabled = false;
  return true;
}

async function streamPromptToBubble(promptText, thinkingBubble) {
  const stream = session.promptStreaming(promptText);
  let fullText = '';
  for await (const chunk of stream) {
    fullText += chunk;
    thinkingBubble.setContent(fullText);
  }
  return fullText;
}

async function handleSlashCommand(text) {
  const trimmed = text.trim();
  if (trimmed === '/tools') {
    const tools = mcpManager.getActiveTools();
    if (tools.length === 0) {
      appendMessage('system-note', 'No active MCP tools. Enable MCP and connect a server in MCP Settings.');
    } else {
      const list = tools.map((t) => `- \`${t.name}\` (${t.serverName}): ${t.description}`).join('\n');
      appendMessage('assistant', `**Active MCP Tools (${tools.length}):**\n${list}`);
    }
    return true;
  }

  if (trimmed.startsWith('/tool ')) {
    const rest = trimmed.slice(6).trim();
    const spaceIdx = rest.indexOf(' ');
    const toolName = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
    const argsRaw = spaceIdx === -1 ? '{}' : rest.slice(spaceIdx + 1).trim();

    let args = {};
    try {
      args = argsRaw ? JSON.parse(argsRaw) : {};
    } catch (err) {
      appendMessage('system-note', `Invalid JSON arguments: ${err.message}`);
      return true;
    }

    const card = appendToolCard(toolName, args);
    try {
      const result = await mcpManager.callToolByName(toolName, args);
      const formatted = formatMcpToolResult(result);
      card.setResult(formatted, Boolean(result?.isError));
    } catch (err) {
      card.setResult(err.message, true);
    }
    return true;
  }

  return false;
}

async function handleChatSubmit(userText) {
  if (isGenerating) return;
  appendMessage('user', userText);

  if (await handleSlashCommand(userText)) {
    return;
  }

  if (!session || sessionNeedsToolSync) {
    const ok = await initLanguageModelSession(true);
    if (!ok) return;
  }

  isGenerating = true;
  sendBtn.disabled = true;

  let thinking = null;
  try {
    const activeTools = mcpManager.getActiveTools();
    conversationHistory.push({ role: 'user', content: userText });

    // Pure offline mode (no MCP tools active): stream directly!
    if (activeTools.length === 0) {
      thinking = createGeminiThinkingBubble('Thinking...', 'Generating offline with Chrome LanguageModel');
      const reply = await streamPromptToBubble(userText, thinking);
      conversationHistory.push({ role: 'assistant', content: reply });
      return;
    }

    // MCP-enabled mode: run offline LanguageModel tool-calling loop
    const MAX_TOOL_STEPS = 4;
    let nextPrompt = userText;
    let finalReply = '';

    thinking = createGeminiThinkingBubble('Thinking...', 'Checking available MCP tools');

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const rawOutput = await session.prompt(nextPrompt);
      const toolCall = parseToolCall(rawOutput, activeTools);

      if (!toolCall) {
        finalReply = rawOutput;
        thinking.setContent(finalReply);
        break;
      }

      thinking.setPhase(`Calling ${toolCall.tool}...`, 'Waiting for MCP server response');
      const card = appendToolCard(toolCall.tool, toolCall.arguments);
      chatMessages.appendChild(thinking.element);

      let toolResultText = '';
      let isToolError = false;

      try {
        const result = await mcpManager.callToolByName(toolCall.tool, toolCall.arguments);
        toolResultText = formatMcpToolResult(result);
        isToolError = Boolean(result?.isError);
        card.setResult(toolResultText, isToolError);
      } catch (err) {
        isToolError = true;
        toolResultText = `Tool execution failed: ${err.message}`;
        card.setResult(toolResultText, true);
      }

      thinking.setPhase(
        'Preparing data...',
        'MCP response received — local model is synthesizing answer'
      );

      nextPrompt =
        `Tool "${toolCall.tool}" returned${isToolError ? ' (error)' : ''}:\n` +
        `${toolResultText}\n\n` +
        `Now answer the user's question ("${userText}") concisely based on this result. Do not output tool JSON unless another tool call is strictly required.`;
    }

    if (!finalReply) {
      thinking.setPhase('Preparing data...', 'Finalizing answer from MCP results');
      finalReply = await streamPromptToBubble(
        `Summarize the final answer for the user's question: "${userText}"`,
        thinking
      );
    }

    conversationHistory.push({ role: 'assistant', content: finalReply });
  } catch (err) {
    if (thinking) {
      thinking.setContent(`Error: ${err.message}`);
    } else {
      appendMessage('assistant', `Error: ${err.message}`);
    }
  } finally {
    isGenerating = false;
    sendBtn.disabled = false;
    promptInput.focus();
  }
}

// Render MCP Sidebar & Badges
function getStatusBadge(server) {
  switch (server.status) {
    case 'connected':
      return '<span class="badge ok">Connected</span>';
    case 'connecting':
      return '<span class="badge warn">Connecting...</span>';
    case 'needs_oauth':
      return '<span class="badge warn">OAuth Required</span>';
    case 'error':
      return '<span class="badge err">Error</span>';
    default:
      return '<span class="badge">Disconnected</span>';
  }
}

function getAuthBadge(server) {
  if (server.authMode === 'noauth') {
    return '<span class="badge">No Auth</span>';
  }
  if (server.authMode === 'oauth') {
    return '<span class="badge">OAuth 2.1</span>';
  }
  if (server.detectedAuthMode === 'noauth') {
    return '<span class="badge ok">Auto &rarr; No Auth</span>';
  }
  if (server.detectedAuthMode === 'oauth') {
    return '<span class="badge warn">Auto &rarr; OAuth 2.1</span>';
  }
  return '<span class="badge">Auto-Detect</span>';
}

function renderMcpUi() {
  mcpGlobalToggle.checked = mcpManager.mcpEnabled;
  const activeTools = mcpManager.getActiveTools();
  const connectedCount = mcpManager.servers.filter((s) => s.status === 'connected').length;

  if (!mcpManager.mcpEnabled) {
    mcpBadge.textContent = 'MCP: Off';
    mcpBadge.className = 'badge';
  } else if (connectedCount > 0) {
    mcpBadge.textContent = `MCP: ${connectedCount} connected`;
    mcpBadge.className = 'badge ok';
  } else {
    mcpBadge.textContent = 'MCP: On (0 connected)';
    mcpBadge.className = 'badge warn';
  }

  activeToolsHint.textContent = `${activeTools.length} MCP tool${activeTools.length === 1 ? '' : 's'} active`;

  serversList.innerHTML = '';
  if (mcpManager.servers.length === 0) {
    serversList.innerHTML = '<div class="status-text">No MCP servers configured.</div>';
    return;
  }

  for (const server of mcpManager.servers) {
    const item = document.createElement('div');
    item.className = 'server-item';

    item.innerHTML = `
      <div class="server-item-top">
        <div>
          <div class="server-name">${escapeHtml(server.name)}</div>
          <div class="server-url">${escapeHtml(server.url)}</div>
        </div>
      </div>
      <div class="server-badges">
        ${getStatusBadge(server)}
        ${getAuthBadge(server)}
        ${server.useProxy ? '<span class="badge">Proxy</span>' : ''}
      </div>
    `;

    if (server.lastError) {
      const errDiv = document.createElement('div');
      errDiv.className = 'server-error';
      errDiv.textContent = server.lastError;
      item.appendChild(errDiv);
    }

    const actions = document.createElement('div');
    actions.className = 'server-actions';

    if (server.status === 'needs_oauth') {
      const loginBtn = document.createElement('button');
      loginBtn.className = 'btn-primary btn-sm';
      loginBtn.type = 'button';
      loginBtn.textContent = 'Sign In (OAuth)';
      loginBtn.addEventListener('click', () => server.startOAuthLogin());
      actions.appendChild(loginBtn);
    } else if (server.status === 'connected') {
      const discBtn = document.createElement('button');
      discBtn.className = 'btn-secondary btn-sm';
      discBtn.type = 'button';
      discBtn.textContent = 'Disconnect';
      discBtn.addEventListener('click', () => server.disconnect());
      actions.appendChild(discBtn);
    } else {
      const connBtn = document.createElement('button');
      connBtn.className = 'btn-primary btn-sm';
      connBtn.type = 'button';
      connBtn.textContent = 'Connect';
      connBtn.addEventListener('click', () => server.connect());
      actions.appendChild(connBtn);
    }

    if (server.oauth.accessToken) {
      const signOutBtn = document.createElement('button');
      signOutBtn.className = 'btn-secondary btn-sm';
      signOutBtn.type = 'button';
      signOutBtn.textContent = 'Sign Out';
      signOutBtn.addEventListener('click', () => server.signOutOAuth());
      actions.appendChild(signOutBtn);
    }

    const removeBtn = document.createElement('button');
    removeBtn.className = 'btn-danger btn-sm';
    removeBtn.type = 'button';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => mcpManager.removeServer(server.id));
    actions.appendChild(removeBtn);

    item.appendChild(actions);

    if (server.tools.length > 0) {
      const toolsDiv = document.createElement('div');
      toolsDiv.className = 'tools-list';
      for (const tool of server.tools) {
        const pill = document.createElement('label');
        pill.className = 'tool-pill';
        pill.style.cursor = 'pointer';

        const left = document.createElement('span');
        left.innerHTML = `<code>${escapeHtml(tool.name)}</code>`;

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = server.enabledTools.has(tool.name);
        cb.addEventListener('change', () => {
          if (cb.checked) {
            server.enabledTools.add(tool.name);
          } else {
            server.enabledTools.delete(tool.name);
          }
          mcpManager.handleServerChange();
        });

        pill.appendChild(left);
        pill.appendChild(cb);
        toolsDiv.appendChild(pill);
      }
      item.appendChild(toolsDiv);
    }

    serversList.appendChild(item);
  }
}

// Event Listeners
toggleMcpDrawerBtn.addEventListener('click', () => {
  mcpSidebar.classList.toggle('hidden');
});

closeMcpDrawerBtn.addEventListener('click', () => {
  mcpSidebar.classList.add('hidden');
});

mcpGlobalToggle.addEventListener('change', () => {
  mcpManager.setMcpEnabled(mcpGlobalToggle.checked);
});

addServerForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = serverNameInput.value.trim();
  const url = serverUrlInput.value.trim();
  if (!name || !url) return;

  if (!mcpManager.mcpEnabled) {
    mcpManager.setMcpEnabled(true);
  }

  const server = mcpManager.addServer({
    name,
    url,
    authMode: serverAuthSelect.value,
    useProxy: serverProxyCheckbox.checked,
    oauth: {
      clientId: oauthClientIdInput.value.trim(),
      scope: oauthScopeInput.value.trim(),
      authorizationEndpoint: oauthAuthUrlInput.value.trim(),
      tokenEndpoint: oauthTokenUrlInput.value.trim(),
      manualBearerToken: oauthManualTokenInput.value.trim(),
    },
  });

  addServerForm.reset();
  detectLocalProxy();
  await server.connect();
});

chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = promptInput.value.trim();
  if (!text || isGenerating) return;
  promptInput.value = '';
  promptInput.style.height = 'auto';
  await handleChatSubmit(text);
});

promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    chatForm.requestSubmit();
  }
});

promptInput.addEventListener('input', () => {
  promptInput.style.height = 'auto';
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 150)}px`;
});

resetChatBtn.addEventListener('click', async () => {
  conversationHistory = [];
  chatMessages.innerHTML = '';
  appendMessage('system-note', 'Started a new offline chat session.');
  await initLanguageModelSession(false);
});

// Boot
detectLocalProxy();
renderMcpUi();
initLanguageModelSession(false);
