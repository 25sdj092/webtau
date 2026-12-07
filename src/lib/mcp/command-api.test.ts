import { beforeEach, describe, expect, it } from 'vitest';
import { executeMcpTool, MCP_PPQ } from './command-api';
import { project } from '#lib/state/project.svelte';

beforeEach(() => {
	project.load({ name: 'Test project', notes: [] });
});

describe('WebTAU MCP command API', () => {
	it('creates a song and applies its musical settings', async () => {
		const result = await executeMcpTool('create_song', {
			name: 'MCP Song',
			bpm: 128,
			numerator: 3,
			denominator: 4
		});

		expect(result.ok).toBe(true);
		expect(project.name).toBe('MCP Song');
		expect(project.primaryTempo).toBe(128);
		expect(project.timeSignature).toEqual({ numerator: 3, denominator: 4 });
	});

	it('adds a batch of notes as one undoable edit', async () => {
		const result = await executeMcpTool('add_notes', {
			notes: [
				{ tick: 0, length: 240, pitch: 60, lyric: 'ka' },
				{ tick: 240, length: 240, pitch: 62, lyric: 'ki' }
			]
		});

		expect(result.ok).toBe(true);
		expect(project.notes).toHaveLength(2);
		expect(project.notes.map((note) => note.lyric)).toEqual(['ka', 'ki']);
		expect(project.canUndo).toBe(true);
		expect(MCP_PPQ).toBe(480);
	});

	it('rejects an invalid batch without partially changing the project', async () => {
		const result = await executeMcpTool('add_notes', {
			notes: [
				{ tick: 0, length: 240, pitch: 60, lyric: 'ka' },
				{ tick: -1, length: 240, pitch: 62, lyric: 'ki' }
			]
		});

		expect(result.ok).toBe(false);
		expect(project.notes).toHaveLength(0);
	});

	it('updates multiple lyrics in one edit', async () => {
		await executeMcpTool('add_notes', {
			notes: [
				{ tick: 0, length: 240, pitch: 60, lyric: 'a' },
				{ tick: 240, length: 240, pitch: 62, lyric: 'i' }
			]
		});
		const [first, second] = project.notes;

		const result = await executeMcpTool('set_lyrics', {
			updates: [
				{ noteId: first.id, lyric: 'ka' },
				{ noteId: second.id, lyric: 'ki' }
			]
		});

		expect(result.ok).toBe(true);
		expect(project.notes.map((note) => note.lyric)).toEqual(['ka', 'ki']);
	});

	it('rejects unknown note IDs without changing any lyrics', async () => {
		await executeMcpTool('add_notes', {
			notes: [{ tick: 0, length: 240, pitch: 60, lyric: 'a' }]
		});

		const result = await executeMcpTool('set_lyrics', {
			updates: [{ noteId: 'not-a-real-note', lyric: 'ka' }]
		});

		expect(result.ok).toBe(false);
		expect(project.notes[0].lyric).toBe('a');
	});


	it('requires explicit confirmation before replacing an existing song', async () => {
		await executeMcpTool('add_notes', {
			notes: [{ tick: 0, length: 240, pitch: 60, lyric: 'ka' }]
		});

		const blocked = await executeMcpTool('create_song', { name: 'Replacement' });
		expect(blocked.ok).toBe(false);
		expect(project.notes).toHaveLength(1);

		const replaced = await executeMcpTool('create_song', {
			name: 'Replacement',
			confirmReplace: true
		});
		expect(replaced.ok).toBe(true);
		expect(project.name).toBe('Replacement');
		expect(project.notes).toHaveLength(0);
	});

	it('rejects unknown tool names', async () => {
		const result = await executeMcpTool('run_javascript', { code: 'alert(1)' });
		expect(result).toMatchObject({
			ok: false,
			error: { code: 'UNKNOWN_TOOL' }
		});
	});
});
