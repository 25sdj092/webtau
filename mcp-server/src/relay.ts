import { DurableObject } from 'cloudflare:workers';

export interface RelayEnv {
	BRIDGE_SECRET: string;
	ALLOWED_ORIGIN: string;
}

interface SocketAttachment {
	kind: 'browser';
	authenticated: boolean;
}

interface PendingCall {
	resolve(value: unknown): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

const ALLOWED_TOOLS = new Set([
	'get_status',
	'get_project',
	'create_song',
	'set_tempo',
	'add_track',
	'add_notes',
	'set_lyrics',
	'validate_lyrics',
	'render_song',
	'get_render_status'
]);

async function sameSecret(received: string, expected: string): Promise<boolean> {
	if (!/^[A-Za-z0-9_-]{32,512}$/.test(expected) || !/^[A-Za-z0-9_-]{32,512}$/.test(received))
		return false;
	const encoder = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest('SHA-256', encoder.encode(received)),
		crypto.subtle.digest('SHA-256', encoder.encode(expected))
	]);
	const left = new Uint8Array(a);
	const right = new Uint8Array(b);
	let diff = 0;
	for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
	return diff === 0;
}

function readMessage(message: string | ArrayBuffer): string {
	if (typeof message === 'string') return message;
	return new TextDecoder().decode(message);
}

function json(data: unknown, status = 200): Response {
	return Response.json(data, {
		status,
		headers: { 'Cache-Control': 'no-store' }
	});
}

/** One persistent browser session shared by all authorized MCP clients for this WebTAU instance. */
export class WebtauRelay extends DurableObject<RelayEnv> {
	private pending = new Map<string, PendingCall>();

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === '/browser') return this.connectBrowser(request);
		if (url.pathname === '/status' && request.method === 'GET') {
			return json({
				connected: !!this.browserSocket(),
				inFlight: this.pending.size
			});
		}
		if (url.pathname === '/tool' && request.method === 'POST') {
			return this.callBrowser(request);
		}
		return json({ error: 'Not found' }, 404);
	}

	private browserSocket(): WebSocket | null {
		for (const socket of this.ctx.getWebSockets('browser')) {
			const attachment = socket.deserializeAttachment() as SocketAttachment | null;
			if (attachment?.kind === 'browser' && attachment.authenticated) return socket;
		}
		return null;
	}

	private async connectBrowser(request: Request): Promise<Response> {
		if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
			return json({ error: 'A WebSocket upgrade is required.' }, 426);
		}
		const origin = request.headers.get('Origin');
		if (!origin || origin !== this.env.ALLOWED_ORIGIN) {
			return json({ error: 'Origin is not allowed.' }, 403);
		}
		if (this.ctx.getWebSockets('browser').length > 0) {
			return json({ error: 'A WebTAU browser is already connected. Disconnect it first.' }, 409);
		}

		const [client, server] = Object.values(new WebSocketPair());
		server.serializeAttachment({
			kind: 'browser',
			authenticated: false
		} satisfies SocketAttachment);
		this.ctx.acceptWebSocket(server, ['browser']);
		return new Response(null, { status: 101, webSocket: client });
	}

	private async callBrowser(request: Request): Promise<Response> {
		const socket = this.browserSocket();
		if (!socket)
			return json(
				{ error: 'WebTAU is not connected. Open the WebTAU tab and connect the MCP Bridge.' },
				503
			);
		if (this.pending.size >= 8)
			return json({ error: 'Too many MCP calls are already running.' }, 429);

		let body: { tool?: unknown; arguments?: unknown };
		try {
			const raw = await request.text();
			if (raw.length > 1_000_000) return json({ error: 'Request is too large.' }, 413);
			body = JSON.parse(raw) as { tool?: unknown; arguments?: unknown };
		} catch {
			return json({ error: 'Invalid JSON request.' }, 400);
		}

		if (typeof body.tool !== 'string' || !ALLOWED_TOOLS.has(body.tool)) {
			return json({ error: 'Unknown WebTAU tool.' }, 400);
		}
		const id = crypto.randomUUID();

		try {
			const result = await new Promise<unknown>((resolve, reject) => {
				const timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new Error('WebTAU did not respond within 90 seconds.'));
				}, 90_000);
				this.pending.set(id, { resolve, reject, timer });
				try {
					socket.send(
						JSON.stringify({
							type: 'tool_call',
							id,
							tool: body.tool,
							arguments: body.arguments ?? {}
						})
					);
				} catch {
					clearTimeout(timer);
					this.pending.delete(id);
					reject(new Error('The WebTAU browser connection was lost.'));
				}
			});
			return json({ result });
		} catch (error) {
			return json(
				{ error: error instanceof Error ? error.message : 'WebTAU tool call failed.' },
				504
			);
		}
	}

	async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const messageSize =
			typeof message === 'string'
				? new TextEncoder().encode(message).byteLength
				: message.byteLength;
		if (messageSize > 1_000_000) {
			socket.close(1009, 'Message too large');
			return;
		}

		let data: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(readMessage(message));
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
			data = parsed as Record<string, unknown>;
		} catch {
			socket.close(1007, 'Invalid JSON');
			return;
		}

		const attachment = socket.deserializeAttachment() as SocketAttachment | null;
		if (!attachment?.authenticated) {
			if (
				data.type !== 'authenticate' ||
				typeof data.token !== 'string' ||
				!(await sameSecret(data.token, this.env.BRIDGE_SECRET))
			) {
				socket.send(JSON.stringify({ type: 'authentication_failed' }));
				socket.close(1008, 'Authentication failed');
				return;
			}
			socket.serializeAttachment({
				kind: 'browser',
				authenticated: true
			} satisfies SocketAttachment);
			socket.send(JSON.stringify({ type: 'authenticated' }));
			return;
		}

		if (data.type === 'pong') return;
		if (data.type !== 'tool_result' || typeof data.id !== 'string') return;

		const pending = this.pending.get(data.id);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pending.delete(data.id);
		pending.resolve(data.result);
	}

	webSocketClose(socket: WebSocket, code: number, reason: string): void {
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error(reason || 'The WebTAU browser disconnected.'));
			this.pending.delete(id);
		}
	}

	webSocketError(): void {
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(new Error('The WebTAU browser connection failed.'));
			this.pending.delete(id);
		}
	}
}
