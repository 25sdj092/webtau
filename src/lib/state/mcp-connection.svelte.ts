import { connectBrowserBridge, type BrowserBridgeStatus } from '#lib/mcp';

class McpConnectionState {
	status = $state<BrowserBridgeStatus>('closed');
	detail = $state('Not connected.');
	endpoint = $state('');
	private connection: ReturnType<typeof connectBrowserBridge> | null = null;

	connect(endpoint: string, token: string): boolean {
		this.disconnect();
		try {
			this.endpoint = endpoint.trim();
			this.connection = connectBrowserBridge({
				endpoint: this.endpoint,
				token,
				onStatus: (status, detail) => {
					this.status = status;
					this.detail =
						detail ??
						(status === 'connected'
							? 'WebTAU is connected to the MCP relay.'
							: status === 'connecting'
								? 'Connecting to the MCP relay…'
								: status === 'closed'
									? 'Disconnected.'
									: 'Connection error.');
				}
			});
			return true;
		} catch (error) {
			this.status = 'error';
			this.detail = error instanceof Error ? error.message : 'Unable to start the MCP connection.';
			return false;
		}
	}

	disconnect() {
		this.connection?.close();
		this.connection = null;
		this.status = 'closed';
		this.detail = 'Disconnected.';
	}
}

export const mcpConnection = new McpConnectionState();
