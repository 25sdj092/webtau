import OAuthProvider, {
	AuthorizationError,
	type AuthRequest
} from '@cloudflare/workers-oauth-provider';
import { McpServer } from '@modelcontextprotocol/server';
import { env as workerEnv } from 'cloudflare:workers';
import { createMcpHandler } from 'agents/mcp/server';
import { z } from 'zod';
import { WebtauRelay } from './relay';

interface OAuthApi {
	parseAuthRequest(request: Request): Promise<AuthRequest>;
	describeConsent(request: AuthRequest): Promise<{
		clientName: string;
		clientDomain?: string | null;
		redirectHost: string;
		redirectIsLoopback: boolean;
		scope: string[];
	}>;
	beginConsent(request: AuthRequest): Promise<{ handle: string; headers: Headers }>;
	approveConsent(
		request: Request,
		handle: string,
		options: { scope: string[] }
	): Promise<{ request: AuthRequest; headers: Headers }>;
	denyConsent(request: Request, handle: string): Promise<{ headers: Headers }>;
	completeAuthorization(options: {
		request: AuthRequest;
		userId: string;
		metadata: Record<string, unknown>;
		scope: string[];
		props: Record<string, unknown>;
	}): Promise<{ redirectTo: string }>;
}

interface Env {
	OAUTH_KV: KVNamespace;
	OAUTH_PROVIDER: OAuthApi;
	RELAY: DurableObjectNamespace<WebtauRelay>;
	BRIDGE_SECRET: string;
	ALLOWED_ORIGIN: string;
	MCP_RESOURCE: string;
}

type ToolPayload = {
	ok: boolean;
	data?: unknown;
	error?: { code: string; message: string };
};

const RELAY_ID = 'webtau-owner';
const OAUTH_SCOPES = ['mcp:read', 'mcp:write', 'offline_access'];
const HTML_HEADERS = {
	'Content-Type': 'text/html; charset=utf-8',
	'Cache-Control': 'no-store',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
	'Content-Security-Policy':
		"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
};

function html(value: string, status = 200): Response {
	return new Response(value, { status, headers: HTML_HEADERS });
}

function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(c) =>
			({
				'&': '&amp;',
				'<': '&lt;',
				'>': '&gt;',
				'"': '&quot;',
				"'": '&#39;'
			})[c]!
	);
}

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

function consentPage(
	details: {
		clientName: string;
		clientDomain?: string | null;
		redirectHost: string;
		redirectIsLoopback: boolean;
		scope: string[];
	},
	handle: string
): string {
	const name = escapeHtml(details.clientName);
	const redirect = escapeHtml(details.redirectHost);
	const publisher = details.clientDomain
		? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
		: 'This app registered its own name; its identity is not independently verified.';
	const scopes = details.scope
		.map(
			(scope) =>
				`<li>${escapeHtml(
					scope === 'mcp:read'
						? 'Read song, note, track and voicebank information'
						: scope === 'mcp:write'
							? 'Create and edit songs, notes, lyrics and tempo; render audio'
							: scope
				)}</li>`
		)
		.join('');
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize WebTAU MCP</title>
<style>
:root{color-scheme:dark;font:16px system-ui,sans-serif;background:#111318;color:#f4f4f5}
body{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px;box-sizing:border-box}
main{width:min(460px,100%);padding:28px;border:1px solid #383b45;border-radius:18px;background:#1b1e25;box-sizing:border-box}
h1{font-size:22px;margin:0 0 10px}p{line-height:1.5;color:#c3c5cd}
ul{padding-left:22px;color:#e1e2e7;line-height:1.7}
label{display:block;margin:20px 0 7px;font-size:14px}
input[type=password]{width:100%;box-sizing:border-box;padding:12px;border:1px solid #555966;border-radius:9px;background:#111318;color:white;font:inherit}
.actions{display:flex;gap:10px}.actions button{flex:1;padding:12px;margin-top:16px;border:0;border-radius:9px;font:600 15px system-ui;cursor:pointer}
.allow{background:#ee4d91;color:white}.deny{background:#343844;color:white}
small{display:block;margin-top:14px;color:#9da1ad;line-height:1.45}
</style>
</head>
<body>
<main>
<h1>Allow ${name} to use WebTAU?</h1>
<p>${publisher}</p>
<p>Access will be sent to <strong>${redirect}</strong>.</p>
${details.redirectIsLoopback ? '<p><strong>This sends access to an app running on this device.</strong> Continue only if you started this connection.</p>' : ''}
<p>This connection requests:</p>
<ul>${scopes}</ul>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
${details.scope.map((scope) => `<input type="hidden" name="scope" value="${escapeHtml(scope)}">`).join('')}
<label for="bridge-secret">WebTAU Bridge secret</label>
<input id="bridge-secret" name="secret" type="password" minlength="32" maxlength="512" autocomplete="current-password" required>
<div class="actions">
<button class="deny" name="decision" value="deny" formnovalidate>Deny</button>
<button class="allow" name="decision" value="approve">Allow access</button>
</div>
</form>
<small>The secret is checked by this Worker and is not shared with the AI client. Do not paste it into an AI chat or publish it.</small>
</main>
</body>
</html>`;
}

async function authorize(request: Request, env: Env): Promise<Response> {
	if (request.method === 'GET') {
		try {
			const authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
			const details = await env.OAUTH_PROVIDER.describeConsent(authRequest);
			const consent = await env.OAUTH_PROVIDER.beginConsent(authRequest);
			const headers = new Headers(consent.headers);
			for (const [key, value] of Object.entries(HTML_HEADERS)) headers.set(key, value);
			return new Response(consentPage(details, consent.handle), { headers });
		} catch (error) {
			if (error instanceof AuthorizationError && error.redirectTo) {
				return Response.redirect(error.redirectTo, 302);
			}
			if (error instanceof AuthorizationError) {
				return html(
					`<h1>Invalid authorization request</h1><p>${escapeHtml(error.description)}</p>`,
					400
				);
			}
			throw error;
		}
	}

	if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
	if (request.headers.get('Origin') !== new URL(request.url).origin) {
		return html('<h1>Request rejected</h1>', 403);
	}

	const form = await request.formData();
	const handle = String(form.get('handle') ?? '');
	if (!handle || handle.length > 512)
		return html('<h1>Authorization expired. Start again.</h1>', 400);

	if (String(form.get('decision') ?? '') !== 'approve') {
		const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle);
		return new Response(null, { status: 302, headers: denied.headers });
	}

	const suppliedSecret = String(form.get('secret') ?? '');
	if (!(await sameSecret(suppliedSecret, env.BRIDGE_SECRET))) {
		return html(
			'<h1>Incorrect Bridge secret</h1><p>Return to the AI connector and retry authorization.</p>',
			403
		);
	}

	const selectedScopes = form.getAll('scope').map(String);
	if (
		!OAUTH_SCOPES.filter((scope) => scope !== 'offline_access').every((scope) =>
			selectedScopes.includes(scope)
		)
	) {
		return html('<h1>Both read and edit access are required for WebTAU MCP.</h1>', 400);
	}

	try {
		const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle, {
			scope: selectedScopes.filter((scope) => OAUTH_SCOPES.includes(scope))
		});
		const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
			request: approved.request,
			userId: 'webtau-owner',
			metadata: { application: 'WebTAU' },
			scope: approved.request.scope,
			props: { userId: 'webtau-owner' }
		});
		approved.headers.set('Location', redirectTo);
		approved.headers.set('Cache-Control', 'no-store');
		return new Response(null, { status: 302, headers: approved.headers });
	} catch (error) {
		if (error instanceof AuthorizationError && error.redirectTo) {
			return Response.redirect(error.redirectTo, 302);
		}
		if (error instanceof AuthorizationError) {
			return html(
				`<h1>Authorization expired or was rejected</h1><p>${escapeHtml(error.description)}</p>`,
				400
			);
		}
		throw error;
	}
}
async function relayStatus(env: Env): Promise<{ connected: boolean; inFlight: number }> {
	const stub = env.RELAY.get(env.RELAY.idFromName(RELAY_ID));
	const response = await stub.fetch('https://relay/status');
	if (!response.ok) throw new Error('Unable to read the browser relay status.');
	return response.json();
}

async function callBrowser(env: Env, tool: string, args: unknown = {}): Promise<ToolPayload> {
	const stub = env.RELAY.get(env.RELAY.idFromName(RELAY_ID));
	const response = await stub.fetch('https://relay/tool', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ tool, arguments: args })
	});
	const body = (await response.json()) as { result?: ToolPayload; error?: string };
	if (!response.ok)
		throw new Error(body.error ?? 'The WebTAU browser did not complete the request.');
	if (!body.result || typeof body.result.ok !== 'boolean') {
		throw new Error('The WebTAU browser returned an invalid response.');
	}
	return body.result;
}

function asMcpResult(result: ToolPayload) {
	const value = result.ok ? result.data : result.error;
	return {
		content: [{ type: 'text' as const, text: JSON.stringify(value ?? null) }],
		...(result.ok ? {} : { isError: true })
	};
}

const bindings = workerEnv as unknown as Env;

function requireScopes<const Scopes extends readonly [string, ...string[]]>(scopes: Scopes) {
	return ({ authInfo }: { authInfo?: { scopes: string[] } }) =>
		scopes.every((scope) => authInfo?.scopes.includes(scope)) ? undefined : { scopes };
}

function createServer() {
	const server = new McpServer({
		name: 'webtau',
		version: '0.3.0'
	});

	server.registerTool(
		'get_bridge_status',
		{
			description:
				'Check whether the WebTAU browser tab is connected and how many tool calls are active.',
			inputSchema: z.object({}),
			scopeChallenge: requireScopes(['mcp:read'])
		},
		async () => ({
			content: [{ type: 'text', text: JSON.stringify(await relayStatus(bindings)) }]
		})
	);

	server.registerTool(
		'get_status',
		{
			description:
				'Read the current WebTAU project, voicebank, tempo, track count and render status.',
			inputSchema: z.object({}),
			scopeChallenge: requireScopes(['mcp:read'])
		},
		async () => asMcpResult(await callBrowser(bindings, 'get_status'))
	);

	server.registerTool(
		'get_project',
		{
			description:
				'Read the current WebTAU song. Notes may be truncated; use maxNotes to control the returned amount.',
			inputSchema: z.object({
				includeNotes: z.boolean().optional(),
				maxNotes: z.number().int().min(1).max(512).optional()
			}),
			scopeChallenge: requireScopes(['mcp:read'])
		},
		async (args) => asMcpResult(await callBrowser(bindings, 'get_project', args))
	);

	server.registerTool(
		'create_song',
		{
			description:
				'Create a new empty WebTAU song and set its name, tempo and time signature. If the current song contains notes, pass confirmReplace:true only after the user has confirmed replacing it.',
			inputSchema: z.object({
				name: z.string().min(1).max(100).optional(),
				confirmReplace: z.boolean().optional(),
				bpm: z.number().min(20).max(400).optional(),
				numerator: z.number().int().min(1).max(16).optional(),
				denominator: z
					.number()
					.int()
					.refine((n) => [1, 2, 4, 8, 16].includes(n))
					.optional()
			}),
			scopeChallenge: requireScopes(['mcp:read', 'mcp:write'])
		},
		async (args) => asMcpResult(await callBrowser(bindings, 'create_song', args))
	);

	server.registerTool(
		'set_tempo',
		{
			description: 'Set the song tempo in BPM at a tick position. One quarter note is 480 ticks.',
			inputSchema: z.object({
				bpm: z.number().min(20).max(400),
				tick: z.number().int().min(0).max(10_000_000).optional()
			}),
			scopeChallenge: requireScopes(['mcp:read', 'mcp:write'])
		},
		async (args) => asMcpResult(await callBrowser(bindings, 'set_tempo', args))
	);

	server.registerTool(
		'add_track',
		{
			description: 'Add a new track to the current WebTAU song.',
			inputSchema: z.object({ name: z.string().min(1).max(80).optional() }),
			scopeChallenge: requireScopes(['mcp:read', 'mcp:write'])
		},
		async (args) => asMcpResult(await callBrowser(bindings, 'add_track', args))
	);

	server.registerTool(
		'add_notes',
		{
			description:
				'Add up to 512 notes in one undoable batch. Positions and lengths are ticks; one quarter note is 480 ticks. Pitch is a MIDI note number.',
			inputSchema: z.object({
				notes: z
					.array(
						z.object({
							tick: z.number().int().min(0).max(10_000_000),
							length: z.number().int().min(15).max(10_000_000),
							pitch: z.number().int().min(12).max(119),
							lyric: z.string().min(1).max(80).optional(),
							trackId: z.string().min(1).max(100).optional()
						})
					)
					.min(1)
					.max(512)
			}),
			scopeChallenge: requireScopes(['mcp:read', 'mcp:write'])
		},
		async (args) => asMcpResult(await callBrowser(bindings, 'add_notes', args))
	);

	server.registerTool(
		'set_lyrics',
		{
			description:
				'Change the lyrics of existing notes in one undoable batch. Use note IDs returned by add_notes or get_project.',
			inputSchema: z.object({
				updates: z
					.array(
						z.object({
							noteId: z.string().min(1).max(100),
							lyric: z.string().min(1).max(80)
						})
					)
					.min(1)
					.max(512)
			}),
			scopeChallenge: requireScopes(['mcp:read', 'mcp:write'])
		},
		async (args) => asMcpResult(await callBrowser(bindings, 'set_lyrics', args))
	);

	server.registerTool(
		'validate_lyrics',
		{
			description:
				'Check whether each current note lyric can be resolved by the voicebank loaded in WebTAU.',
			inputSchema: z.object({}),
			scopeChallenge: requireScopes(['mcp:read'])
		},
		async () => asMcpResult(await callBrowser(bindings, 'validate_lyrics'))
	);

	server.registerTool(
		'render_song',
		{
			description:
				'Start synthesis of the current WebTAU song in the connected browser and return immediately. Poll get_render_status for completion; this does not start playback.',
			inputSchema: z.object({}),
			scopeChallenge: requireScopes(['mcp:read', 'mcp:write'])
		},
		async () => asMcpResult(await callBrowser(bindings, 'render_song'))
	);

	server.registerTool(
		'get_render_status',
		{
			description: 'Read the current browser-side audio rendering progress and missing lyrics.',
			inputSchema: z.object({}),
			scopeChallenge: requireScopes(['mcp:read'])
		},
		async () => asMcpResult(await callBrowser(bindings, 'get_render_status'))
	);

	return server;
}

const mcpHandler = createMcpHandler(createServer, { route: '/mcp', responseMode: 'auto' });

// OAuthProvider expects an ExportedHandler object with a fetch method.
const apiHandler = {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		return mcpHandler(request, env, ctx);
	}
};

const provider = new OAuthProvider<Env>({
	apiRoute: '/mcp',
	apiHandler,
	defaultHandler: {
		async fetch(request, env) {
			const path = new URL(request.url).pathname;
			if (path === '/authorize') return authorize(request, env);
			if (path === '/browser') {
				const stub = env.RELAY.get(env.RELAY.idFromName(RELAY_ID));
				return stub.fetch(request);
			}
			return new Response('Not found', { status: 404 });
		}
	},
	authorizeEndpoint: '/authorize',
	tokenEndpoint: '/oauth/token',
	clientRegistrationEndpoint: '/oauth/register',
	scopesSupported: OAUTH_SCOPES,
	requiredScopes: ['mcp:read'],
	clientIdMetadataDocumentEnabled: true,
	resourceMetadata: {
		resource: bindings.MCP_RESOURCE,
		authorization_servers: [new URL(bindings.MCP_RESOURCE).origin]
	}
});

export { WebtauRelay };
export default provider;
