# WebTAU browser bridge protocol

This protocol connects one open WebTAU browser tab to a separately hosted MCP relay.
The relay exposes the standard MCP interface to Claude and ChatGPT; this browser-side
connection only carries allow-listed WebTAU tool calls.

## Connection

1. The WebTAU user explicitly starts a connection to a trusted `wss://` relay.
2. The browser sends `{ "type": "authenticate", "token": "<pairing-token>" }`.
3. The relay verifies the pairing token and responds with `{ "type": "authenticated" }`.
4. The relay may then send tool calls.

The browser does not persist the token. It remains in memory for the lifetime of the connection.

## Tool call

Relay to browser:

```json
{
  "type": "tool_call",
  "id": "request-123",
  "tool": "add_notes",
  "arguments": {
    "notes": [
      { "tick": 0, "length": 240, "pitch": 60, "lyric": "ka" },
      { "tick": 240, "length": 240, "pitch": 62, "lyric": "ki" }
    ]
  }
}
```

Browser to relay:

```json
{
  "type": "tool_result",
  "id": "request-123",
  "result": {
    "ok": true,
    "data": {
      "added": 2,
      "totalNotes": 2
    }
  }
}
```

The response is either `{ "ok": true, "data": ... }` or
`{ "ok": false, "error": { "code": "...", "message": "..." } }`.

## Keepalive and errors

- Relay may send `{ "type": "ping" }`; browser responds with `{ "type": "pong" }`.
- Authentication failure is reported as `{ "type": "authentication_failed" }`.
- Request IDs must be unique while a request is in flight.
- Messages larger than 1 MB are rejected.
- The browser only accepts the fixed tool allow-list in `command-api.ts`.
- Arbitrary JavaScript, dynamic property lookup and arbitrary file-system access are not exposed.

## Initial tool allow-list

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

## Music data conventions

- Positions and durations use ticks.
- One quarter note is `PPQ = 480` ticks.
- Pitches use MIDI note numbers (12–119).
- Default note length is not inferred by the bridge; the caller must supply a length.
- A batch accepts at most 512 notes.
- A project may contain at most 2,000 notes through MCP commands.
- The browser performs synthesis. The relay must not upload or synthesize voicebank audio.

## Security notes

- Production relay connections must use WSS.
- Pairing tokens must be high-entropy base64url-style secrets (at least 32 characters), revocable and scoped to one browser session.
- The relay must authorize each tool call and bind it to the browser session that paired it.
- Do not put pairing tokens in URLs, source code, public repository secrets, or logs.
- Voicebank loading remains a user action in the browser. The bridge does not accept arbitrary
  remote paths or URLs as voicebank sources.


## Tool argument schemas

The MCP relay must publish equivalent JSON Schemas. The browser validates the values again;
server-side validation is not a substitute for these checks.

- `get_status`: no arguments.
- `get_project`: optional `includeNotes:boolean`, `maxNotes:integer` (1–512; default 500).
- `create_song`: optional `name:string` (1–100 chars), `confirmReplace:boolean` (default false), `bpm:number` (20–400, default 120),
  `numerator:integer` (1–16, default 4), `denominator:integer` (one of 1, 2, 4, 8, 16; default 4).
- `set_tempo`: required `bpm:number` (20–400), optional `tick:integer` (0–10,000,000; default 0).
- `add_track`: optional `name:string` (1–80 chars).
- `add_notes`: required `notes:array` (1–512 entries). Each entry requires `tick:integer`
  (0–10,000,000), `length:integer` (15–10,000,000), and `pitch:integer` (12–119);
  optional `lyric:string` (1–80 chars) and `trackId:string` (existing track ID).
- `set_lyrics`: required `updates:array` (1–512 entries), each with `noteId:string`
  and `lyric:string` (1–80 chars). Note IDs must exist and must not repeat.
- `validate_lyrics`: no arguments.
- `render_song`: no arguments. Starts rendering locally in the browser and returns immediately; poll `get_render_status` for completion. It does not initiate audio playback.
- `get_render_status`: no arguments.

The bridge intentionally does not expose an arbitrary `play` command. Browsers may require a direct
user gesture to resume audio playback; after rendering, the user can press WebTAU's Play control.


## Remote MCP server (Phase 3)

The remote MCP endpoint is `https://<worker-host>/mcp` and uses OAuth-protected Streamable HTTP. Claude or another MCP client authorizes read/write access through the Worker consent page. The consent page requires the same Bridge secret configured as the Cloudflare Worker secret `BRIDGE_SECRET` and entered in WebTAU Settings. The secret is never sent to the MCP client or stored by WebTAU in localStorage.

The WebTAU browser tab connects to `wss://<worker-host>/browser`. Its Origin must exactly match the configured `ALLOWED_ORIGIN`. Only one browser tab may be connected to the single-owner relay at a time. The tab must remain open while a client uses WebTAU tools.

The Worker exposes:
- `/mcp`: authenticated MCP Streamable HTTP
- `/authorize`: OAuth authorization and consent
- `/browser`: authenticated browser WebSocket bridge

The Worker uses a Durable Object to hold the hibernatable browser WebSocket and forward tool calls. The browser performs synthesis; the Worker never receives voicebank sample files or rendered PCM.

## Limits and safety

- Browser relay messages are capped at 1 MB.
- At most 8 tool calls may be in flight.
- The relay waits up to 90 seconds for a browser tool result.
- Project reads return at most 512 notes per request.
- Batch note and lyric writes accept at most 512 entries.
- The project is capped at 2,000 notes for MCP batch writes.
- `create_song` refuses to replace a project containing notes unless `confirmReplace: true` is passed after the user has confirmed replacement.
- Audio rendering does not automatically start playback; a user gesture may still be required by the browser.
