# Offline Chrome AI Chat + Optional MCP

A privacy-first, zero-dependency web chat application powered by **Google Chrome's built-in `LanguageModel` (Gemini Nano) Prompt API**, featuring optional **MCP (Model Context Protocol)** tool integration over the internet with **Auto-Detect**, **No-Auth**, and **OAuth 2.1 (PKCE)** authentication.

> **100% Offline AI Inference**: All reasoning, tool selection, and response generation run locally on your device inside Google Chrome. No cloud LLM APIs are ever called. Only optional MCP server connections and OAuth flows use the network.

---

## Architecture

The application splits responsibilities cleanly between **on-device AI inference** in the browser and **optional network transport** for MCP servers:

```mermaid
flowchart LR
  User["User (Chrome Browser)"] --> UI["Glassmorphic Chat UI (index.html / app.js)"]
  UI -->|"100% Offline Inference"| LM["Chrome LanguageModel API (Gemini Nano)"]
  UI -->|"Optional MCP Tool Calls"| MCP["MCP Client (mcp-client.js)"]
  MCP -->|"Direct CORS Fetch"| Remote["Remote MCP Server"]
  MCP -->|"Optional Proxy (/mcp-proxy)"| Proxy["Local server.mjs OR Cloudflare Pages Function"]
  Proxy --> Remote
  MCP -->|"Auto-Detect 401 -> PKCE"| OAuth["OAuth 2.1 Authorization Server"]
```

### Key Components

| File | Role |
| :--- | :--- |
| [index.html](index.html) | Application shell, top status bar, chat stream, floating composer, and collapsible MCP Settings drawer. |
| [styles.css](styles.css) | Frosted glassmorphism theme (`backdrop-filter`, ambient aurora gradients, specular borders) and Gemini-style shimmer thinking animations. |
| [app.js](app.js) | Chrome `LanguageModel` session lifecycle, Gemini-style phase indicator (`Thinking...` → `Calling <tool>...` → `Preparing data...`), tool-calling loop, slash commands, and OAuth popup callback handler. |
| [mcp-client.js](mcp-client.js) | Streamable HTTP (JSON & SSE) MCP client (`McpServerConnection`, `McpManager`) with Auth Auto-Detect, No-Auth, OAuth 2.1 + PKCE (`S256`), RFC 9728 / RFC 8414 metadata discovery, and Dynamic Client Registration (RFC 7591). |
| [server.mjs](server.mjs) | Zero-dependency Node.js local development server (`http://localhost:3000`) providing static hosting, `/health`, and `/mcp-proxy`. |
| [functions/health.js](functions/health.js) | Cloudflare Pages Function for `GET /health` proxy auto-detection. |
| [functions/mcp-proxy.js](functions/mcp-proxy.js) | Cloudflare Pages Function for `POST /mcp-proxy` to relay MCP/OAuth requests when remote servers lack CORS headers. |
| [wrangler.toml](wrangler.toml) & [_headers](_headers) | Cloudflare Pages deployment configuration and security headers. |

---

## Design

### Frosted Glassmorphism Theme
- **Atmospheric Backdrop**: Deep midnight canvas (`#040712`) layered with subtle cyan, indigo, and emerald radial glows.
- **Glass Surfaces**: Translucent frosted panels (`backdrop-filter: blur(20px–26px) saturate(140%–160%)`), 1px translucent borders, and top specular edge highlights.
- **Zero External Assets**: Uses system fonts and inline SVG icons—no external CDNs or font downloads required, keeping offline usage fast and self-contained.

### Gemini-Style Live Thinking & Preparing Data States
When waiting for local inference or external MCP data, the assistant bubble displays an animated Gemini sparkle icon with shimmering status text:
1. **`Thinking...`** — Local `LanguageModel` is generating a response or deciding whether an MCP tool is needed.
2. **`Calling <tool_name>...`** — Waiting for the remote/local MCP server to execute the tool, accompanied by a collapsible **MCP Tool** card showing arguments and live status.
3. **`Preparing data...`** — MCP response has been received; the local `LanguageModel` is synthesizing the final answer from the returned data before streaming/rendering it.

---

## Functionality

### 1. Offline Chat (No MCP Required)
- Checks `LanguageModel.availability()` and initializes `LanguageModel.create()` with download progress tracking.
- Streams responses token-by-token via `session.promptStreaming()`.
- Works completely offline with MCP toggled off.

### 2. Optional MCP Tool Integration
- Toggle **Enable MCP Support** in the **MCP Settings** drawer.
- Add one or more Streamable HTTP MCP servers and toggle individual discovered tools on/off.
- **Tool-Calling Loop**: When active tools exist, the local model outputs structured `{"tool": "...", "arguments": {...}}` JSON when external data is needed, executes `tools/call`, displays the result in a collapsible card, and synthesizes the final response locally.
- **Slash Commands**:
  - `/tools` — List all currently active MCP tools.
  - `/tool <name> {"arg": "value"}` — Directly invoke an MCP tool for testing.

### 3. Authentication Modes (`Auto-Detect`, `No Auth`, `OAuth 2.1`)
- **Auto-Detect (`auto`)**: Sends an unauthenticated `initialize` probe.
  - `200 OK` → Automatically configures **No Auth** and loads tools.
  - `401` / `403` → Automatically detects **OAuth 2.1**, discovers `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` (or `openid-configuration`), and prompts for **Sign In (OAuth)**.
- **No Auth (`noauth`)**: Connects directly without an `Authorization` header.
- **OAuth 2.1 (`oauth`)**: Runs Authorization Code + PKCE (`S256`) in a popup window, supports Dynamic Client Registration (RFC 7591) and token refresh, and allows optional manual overrides (Client ID, Scope, Auth/Token URLs, or Manual Bearer Token).

---

## Running Locally

Google Chrome requires a secure context (`http://localhost` or `https://`) for the `LanguageModel` API:

```bash
node server.mjs
```

Open `http://localhost:3000` in Google Chrome (with Chrome's built-in Prompt API / Gemini Nano enabled).

---

## Hosting on Cloudflare Pages

This project is pre-configured for **Cloudflare Pages** with zero build steps:

### Option A: Deploy via Wrangler CLI
```bash
npx wrangler pages deploy .
```

### Option B: Deploy via Cloudflare Dashboard (Git)
1. Push this repository to GitHub/GitLab.
2. In Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**.
3. Set **Build command** to *(leave empty)* and **Build output directory** to `.` (root).
4. Deploy. Cloudflare Pages will automatically serve the static site and mount `functions/health.js` and `functions/mcp-proxy.js` at `/health` and `/mcp-proxy`.
