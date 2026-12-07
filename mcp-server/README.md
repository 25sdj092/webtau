# WebTAU Remote MCP Worker

This Worker exposes WebTAU tools over authenticated MCP Streamable HTTP and relays calls to one connected WebTAU browser tab. Audio synthesis, voicebanks, and project data remain in that browser.

## Architecture

- `/mcp`: OAuth-protected Streamable HTTP MCP endpoint for Claude and other MCP clients.
- `/authorize`: browser-bound OAuth consent page. It asks for the Bridge secret before granting read/write scopes.
- `/browser`: WSS endpoint used only by the WebTAU browser tab.
- `WebtauRelay`: Durable Object that holds the browser WebSocket and forwards allow-listed tool calls.

This is a single-owner setup. The same high-entropy Bridge secret is configured as a Cloudflare Worker secret and entered in WebTAU Settings. It is never stored in the WebTAU app's localStorage or sent to the MCP client. Anyone who obtains it can authorize a client to edit the connected project, so do not publish or paste it into an AI conversation.

## Configure Cloudflare

1. Create a KV namespace named `OAUTH_KV` in Cloudflare.
2. Copy its namespace ID into `kv_namespaces[0].id` in `wrangler.jsonc`. The checked-in value is a placeholder and will not deploy until replaced.
3. Connect the GitHub repository `25sdj092/webtau` to a Cloudflare Worker. Set the Worker root directory to `mcp-server`.
4. Use Node.js 24 or newer. Set the build command to `npm install && npm run check` and the deploy command to `npm run deploy`.
5. Deploy once. Cloudflare assigns a `workers.dev` hostname.
6. Set `MCP_RESOURCE` in `wrangler.jsonc` to the exact deployed MCP URL, including `/mcp`, for example `https://webtau-mcp.<account-subdomain>.workers.dev/mcp`. Commit this change and redeploy. The OAuth resource URL must exactly match the MCP endpoint.
7. In Worker Settings → Variables and Secrets, add a **secret** named `BRIDGE_SECRET`. Use a random base64url-style value of at least 32 characters. Do not put the value in Git, `.dev.vars.example`, a URL, or a chat.
8. Keep `ALLOWED_ORIGIN` set to `https://25sdj092.github.io`. Change it only if the WebTAU site origin changes.

The Durable Object binding and its SQLite migration are declared in `wrangler.jsonc`. Cloudflare deploys them with the Worker.

## Connect WebTAU

1. Open `https://25sdj092.github.io/webtau/`.
2. Load the UTAU voicebank you intend to use.
3. Open Settings → AI / MCP.
4. Set the Browser Bridge URL to `wss://webtau-mcp.<account-subdomain>.workers.dev/browser`.
5. Enter the same `BRIDGE_SECRET` value that you saved in Cloudflare and select Connect.
6. Keep this browser tab open while Claude or another client uses WebTAU. The browser may be in the background, but closing the tab disconnects the relay.

The browser reports **connected** only after the Worker has verified the Bridge secret.

## Connect an MCP client

Use the MCP endpoint `https://webtau-mcp.<account-subdomain>.workers.dev/mcp` as a remote MCP server URL. The OAuth flow opens the Worker's authorization page; enter the Bridge secret there to approve the client. The secret itself is not provided to the MCP client.

Claude and ChatGPT expose connector setup through different account settings and may have different plan/workspace requirements for write-capable MCP tools. The server uses standard OAuth-protected Streamable HTTP; the browser side does not depend on either AI vendor.

## Initial tools

- `get_bridge_status`
- `get_status`
- `get_project`
- `create_song`
- `set_tempo`
- `add_track`
- `add_notes`
- `set_lyrics`
- `validate_lyrics`
- `render_song`
- `get_render_status`

`create_song` refuses to replace an existing song containing notes unless the user has confirmed the replacement and the AI sends `confirmReplace: true`. Project reads return at most 512 notes per call so the browser relay stays within its message-size limit.

`render_song` starts synthesis in the connected browser and returns immediately. Poll `get_render_status` until the status is `ready`; then use WebTAU's Play button. Browser playback may require a user gesture.

## Local development

Copy `.dev.vars.example` to `.dev.vars` and replace the placeholder with a random secret. Never commit `.dev.vars`.

From this directory:

```sh
npm install
npm run check
npm run dev
```

For local WebTAU development, set `ALLOWED_ORIGIN` to the exact local app origin (for example `http://localhost:5173`) and the browser endpoint to `ws://localhost:8787/browser` (or the URL Wrangler prints). Use the same local secret. For a local OAuth test, set `MCP_RESOURCE` to the exact MCP URL printed by the local Worker, including `/mcp`.

## Smoke test

1. With the Worker deployed and WebTAU connected, open the MCP server using an MCP Inspector or a supported MCP client.
2. Confirm `get_bridge_status` reports `connected: true`.
3. Call `get_status` and verify the loaded voicebank and project counts.
4. Create a test song, add a small batch of notes and lyrics, then call `validate_lyrics`.
5. Call `render_song`, then poll `get_render_status` until it reports `ready`. Press Play in WebTAU to hear it.
6. Confirm that closing the WebTAU tab causes later tool calls to return a disconnected error.

No voicebank files or rendered audio are uploaded to the Worker.
