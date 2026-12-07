import { executeMcpTool } from './command-api';

export type BrowserBridgeStatus = 'connecting' | 'connected' | 'closed' | 'error';

export interface BrowserBridgeOptions {
	endpoint: string;
	token: string;
	onStatus?: (status: BrowserBridgeStatus, detail?: string) => void;
}

/**
 * Connects the open WebTAU tab to the remote MCP relay.
 *
 * Wire protocol (implemented by mcp-server/src/relay.ts):
 * - Browser -> relay: { type: "authenticate", token }
 * - Relay -> browser: { type: "authenticated" }
 * - Relay -> browser: { type: "tool_call", id, tool, arguments }
 * - Browser -> relay: { type: "tool_result", id, result }
 * - Ping/pong: { type: "ping" } / { type: "pong" }
 *
 * Credentials stay in memory and are never written to localStorage.
 */
export function connectBrowserBridge(options: BrowserBridgeOptions) {
	const endpoint = new URL(options.endpoint);
	if (
		endpoint.protocol !== 'wss:' &&
		!(endpoint.protocol === 'ws:' && endpoint.hostname === 'localhost')
	) {
		throw new Error('The MCP Bridge must use secure WebSocket (wss). Only localhost may use ws.');
	}
	if (endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
		throw new Error('The bridge URL must not contain credentials, query parameters or a fragment.');
	}
	if (endpoint.pathname !== '/browser') {
		throw new Error('The bridge endpoint must end with /browser.');
	}
	if (typeof options.token !== 'string' || !/^[A-Za-z0-9_-]{32,512}$/.test(options.token)) {
		throw new Error('The bridge token must be a 32–512 character base64url-style secret.');
	}

	const report = (status: BrowserBridgeStatus, detail?: string) =>
		options.onStatus?.(status, detail);
	const socket = new WebSocket(endpoint);
	const inFlight = new Set<string>();
	let authenticated = false;
	let closedByUser = false;

	report('connecting');

	const send = (message: unknown): boolean => {
		if (socket.readyState !== WebSocket.OPEN) return false;
		const payload = JSON.stringify(message);
		if (new TextEncoder().encode(payload).byteLength > 1_000_000) return false;
		socket.send(payload);
		return true;
	};

	socket.addEventListener('open', () => {
		send({ type: 'authenticate', token: options.token });
	});

	socket.addEventListener('message', async (event: MessageEvent) => {
		if (
			typeof event.data !== 'string' ||
			new TextEncoder().encode(event.data).byteLength > 1_000_000
		) {
			report('error', 'Rejected an invalid or oversized bridge message.');
			return;
		}

		let message: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(event.data);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
			message = parsed as Record<string, unknown>;
		} catch {
			report('error', 'The bridge sent invalid JSON.');
			return;
		}

		if (message.type === 'authenticated') {
			authenticated = true;
			report('connected');
			return;
		}
		if (message.type === 'authentication_failed') {
			authenticated = false;
			report('error', 'Bridge authentication failed.');
			socket.close(1008, 'Authentication failed');
			return;
		}
		if (message.type === 'ping') {
			send({ type: 'pong' });
			return;
		}
		if (message.type !== 'tool_call') return;

		const id = message.id;
		const tool = message.tool;
		if (!authenticated) {
			send({
				type: 'tool_result',
				id: typeof id === 'string' ? id : '',
				result: {
					ok: false,
					error: {
						code: 'NOT_AUTHENTICATED',
						message: 'Authenticate the bridge before sending tools.'
					}
				}
			});
			return;
		}
		if (
			typeof id !== 'string' ||
			!/^[a-zA-Z0-9._:-]{1,128}$/.test(id) ||
			typeof tool !== 'string'
		) {
			send({
				type: 'tool_result',
				id: typeof id === 'string' ? id : '',
				result: {
					ok: false,
					error: { code: 'INVALID_REQUEST', message: 'Invalid tool call ID or name.' }
				}
			});
			return;
		}
		if (inFlight.has(id)) {
			send({
				type: 'tool_result',
				id,
				result: {
					ok: false,
					error: {
						code: 'DUPLICATE_REQUEST',
						message: 'A request with this ID is already running.'
					}
				}
			});
			return;
		}

		inFlight.add(id);
		try {
			const result = await executeMcpTool(tool, message.arguments ?? {});
			if (!send({ type: 'tool_result', id, result })) {
				send({
					type: 'tool_result',
					id,
					result: {
						ok: false,
						error: {
							code: 'RESULT_TOO_LARGE',
							message:
								'The result is too large to send. Reduce maxNotes or request fewer project details.'
						}
					}
				});
			}
		} finally {
			inFlight.delete(id);
		}
	});

	socket.addEventListener('close', (event) => {
		authenticated = false;
		report(
			'closed',
			event.reason || (closedByUser ? 'Disconnected.' : 'The bridge connection closed.')
		);
	});

	socket.addEventListener('error', () => {
		report('error', 'Unable to connect to the MCP Bridge.');
	});

	return {
		close() {
			closedByUser = true;
			authenticated = false;
			socket.close(1000, 'Disconnected by user');
		},
		get status(): BrowserBridgeStatus {
			if (socket.readyState === WebSocket.CONNECTING) return 'connecting';
			if (socket.readyState === WebSocket.OPEN && authenticated) return 'connected';
			if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING)
				return 'closed';
			return 'connecting';
		}
	};
}
