<script lang="ts">
	import { mcpConnection } from '#lib/state/mcp-connection.svelte';

	let endpoint = $state(mcpConnection.endpoint);
	let secret = $state('');

	function connect() {
		if (!mcpConnection.connect(endpoint, secret)) return;
		secret = '';
	}
</script>

<section class="mcp-settings" aria-label="AI MCP connection">
	<p class="hint">
		Connect this open WebTAU tab to your remote MCP Worker. Audio synthesis and voicebank files stay
		in this browser.
	</p>
	<div class="field">
		<label for="mcp-endpoint">Browser Bridge URL</label>
		<input
			id="mcp-endpoint"
			type="url"
			bind:value={endpoint}
			placeholder="wss://webtau-mcp.example.workers.dev/browser"
			autocomplete="url"
			spellcheck="false"
		/>
	</div>
	<div class="field">
		<label for="mcp-secret">Bridge secret</label>
		<input
			id="mcp-secret"
			type="password"
			bind:value={secret}
			placeholder="32+ character secret"
			autocomplete="off"
		/>
	</div>
	<div class="row actions">
		<button class="btn primary" onclick={connect} disabled={!endpoint.trim() || !secret}>
			Connect
		</button>
		<button
			class="btn"
			onclick={() => mcpConnection.disconnect()}
			disabled={mcpConnection.status === 'closed'}
		>
			Disconnect
		</button>
	</div>
	<div
		class="status"
		class:connected={mcpConnection.status === 'connected'}
		role="status"
		aria-live="polite"
	>
		<span class="dot"></span>
		<span>{mcpConnection.status}: {mcpConnection.detail}</span>
	</div>
	<p class="hint security">
		The secret is held in memory only. Do not send it to Claude, ChatGPT, or anyone else. Keep this
		tab open while an AI uses WebTAU tools.
	</p>
</section>

<style>
	.mcp-settings {
		display: grid;
		gap: 8px;
		padding: 4px 0 8px;
	}
	.field {
		display: grid;
		gap: 6px;
	}
	.field label {
		font-size: 13px;
		color: var(--muted);
	}
	input {
		width: 100%;
		min-width: 0;
		box-sizing: border-box;
	}
	.actions {
		display: flex;
		gap: 8px;
	}
	.status {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		padding: 10px;
		border: 1px solid var(--border);
		border-radius: 9px;
		font-size: 12px;
		line-height: 1.45;
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.dot {
		flex: none;
		width: 8px;
		height: 8px;
		margin-top: 4px;
		border-radius: 50%;
		background: #858b98;
	}
	.connected .dot {
		background: #33c58b;
	}
	.security {
		margin-top: 0;
	}
</style>
