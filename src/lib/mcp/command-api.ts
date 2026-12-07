import { createNote, createTrack } from '#lib/core/music';
import { sortNotes } from '#lib/core/ops';
import { PPQ, type Note } from '#lib/core/types';
import { lyrics } from '#lib/state/lyrics.svelte';
import { playback } from '#lib/state/playback.svelte';
import { project } from '#lib/state/project.svelte';
import { voicebank } from '#lib/state/voicebank.svelte';

const MAX_BATCH_NOTES = 512;
const MAX_PROJECT_NOTES = 2000;
const MAX_RETURNED_NOTES = 512;
const MAX_TICK = 10_000_000;

export type McpToolName =
	| 'get_status'
	| 'get_project'
	| 'create_song'
	| 'set_tempo'
	| 'add_track'
	| 'add_notes'
	| 'set_lyrics'
	| 'validate_lyrics'
	| 'render_song'
	| 'get_render_status';

export interface McpToolResult {
	ok: boolean;
	data?: unknown;
	error?: { code: string; message: string };
}

type Dict = Record<string, unknown>;

function object(value: unknown, label = 'arguments'): Dict {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error(`${label} must be an object.`);
	}
	return value as Dict;
}

function string(value: unknown, label: string, max = 120, optional = false): string {
	if (optional && value === undefined) return '';
	if (typeof value !== 'string' || !value.trim() || value.length > max) {
		throw new Error(`${label} must be a non-empty string of at most ${max} characters.`);
	}
	return value.trim();
}

function number(
	value: unknown,
	label: string,
	min: number,
	max: number,
	fallback?: number
): number {
	const n = value === undefined ? fallback : value;
	if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) {
		throw new Error(`${label} must be a number between ${min} and ${max}.`);
	}
	return Math.round(n);
}

function snapshotNote(note: Note) {
	return {
		id: note.id,
		track: note.track,
		tick: note.tick,
		length: note.length,
		pitch: note.pitch,
		lyric: note.lyric,
		velocity: note.velocity,
		volume: note.volume,
		modulation: note.modulation,
		flags: note.flags,
		pitchPoints: note.pitchPoints,
		vibrato: note.vibrato
	};
}

function getStatus() {
	return {
		projectName: project.name,
		noteCount: project.notes.length,
		trackCount: project.tracks.length,
		bpm: project.primaryTempo,
		timeSignature: project.timeSignature,
		voicebank: voicebank.current
			? { name: voicebank.current.name, aliasCount: voicebank.current.aliases.length }
			: null,
		render: {
			status: playback.status,
			progress: playback.progress,
			message: playback.message,
			playing: playback.playing,
			durationMs: playback.durationMs
		}
	};
}

async function runTool(tool: McpToolName, rawArgs: unknown): Promise<unknown> {
	const args = object(rawArgs);

	switch (tool) {
		case 'get_status':
			return getStatus();

		case 'get_project': {
			const includeNotes = args.includeNotes !== false;
			const maxNotes = number(args.maxNotes, 'maxNotes', 1, MAX_RETURNED_NOTES, 500);
			const data = project.toData();
			return {
				...data,
				notes: includeNotes ? data.notes.slice(0, maxNotes).map(snapshotNote) : undefined,
				notesReturned: includeNotes ? Math.min(data.notes.length, maxNotes) : 0,
				notesTotal: data.notes.length,
				truncated: includeNotes && data.notes.length > maxNotes
			};
		}

		case 'create_song': {
			if ((project.notes.length > 0 || project.dirty) && args.confirmReplace !== true) {
				throw new Error(
					'The current project has notes or unsaved changes. Ask the user to confirm replacing it, then call create_song with confirmReplace: true.'
				);
			}
			const name = args.name === undefined ? 'Untitled' : string(args.name, 'name', 100);
			const bpm = number(args.bpm, 'bpm', 20, 400, 120);
			const numerator = number(args.numerator, 'numerator', 1, 16, 4);
			const denominator = number(args.denominator, 'denominator', 1, 16, 4);
			if (![1, 2, 4, 8, 16].includes(denominator)) {
				throw new Error('denominator must be one of 1, 2, 4, 8, or 16.');
			}
			playback.stop();
			project.load({
				name,
				notes: [],
				tracks: [createTrack(0)],
				tempos: [{ tick: 0, bpm }],
				timeSignature: { numerator, denominator },
				voicebank: project.voicebankName
			});
			return getStatus();
		}

		case 'set_tempo': {
			const bpm = number(args.bpm, 'bpm', 20, 400);
			const tick = number(args.tick, 'tick', 0, MAX_TICK, 0);
			project.setTempo(bpm, tick);
			return { bpm, tick, tempos: project.tempos };
		}

		case 'add_track': {
			const name = args.name === undefined ? undefined : string(args.name, 'name', 80);
			const track = project.addTrack(name);
			return { id: track.id, name: track.name, trackCount: project.tracks.length };
		}

		case 'add_notes': {
			if (!Array.isArray(args.notes) || args.notes.length === 0) {
				throw new Error('notes must be a non-empty array.');
			}
			if (args.notes.length > MAX_BATCH_NOTES) {
				throw new Error(`A single request may add at most ${MAX_BATCH_NOTES} notes.`);
			}
			if (project.notes.length + args.notes.length > MAX_PROJECT_NOTES) {
				throw new Error(
					`The project is limited to ${MAX_PROJECT_NOTES} notes for MCP batch operations.`
				);
			}
			const trackIds = new Set(project.tracks.map((track) => track.id));
			const additions = args.notes.map((raw, index) => {
				const item = object(raw, `notes[${index}]`);
				const tick = number(item.tick, `notes[${index}].tick`, 0, MAX_TICK);
				const length = number(item.length, `notes[${index}].length`, 15, MAX_TICK);
				const pitch = number(item.pitch, `notes[${index}].pitch`, 12, 119);
				const track =
					item.trackId === undefined
						? project.activeTrack
						: string(item.trackId, `notes[${index}].trackId`, 100);
				if (!trackIds.has(track)) throw new Error(`notes[${index}] refers to an unknown track.`);
				const lyric =
					item.lyric === undefined ? 'a' : string(item.lyric, `notes[${index}].lyric`, 80);
				return createNote({ track, tick, length, pitch, lyric });
			});
			project.edit((existing) => sortNotes([...existing, ...additions]));
			return {
				added: additions.length,
				noteIds: additions.map((note) => note.id),
				totalNotes: project.notes.length
			};
		}

		case 'set_lyrics': {
			if (!Array.isArray(args.updates) || args.updates.length === 0) {
				throw new Error('updates must be a non-empty array.');
			}
			if (args.updates.length > MAX_BATCH_NOTES) {
				throw new Error(`A single request may update at most ${MAX_BATCH_NOTES} lyrics.`);
			}
			const updates = new Map<string, string>();
			for (const [index, raw] of args.updates.entries()) {
				const item = object(raw, `updates[${index}]`);
				const id = string(item.noteId, `updates[${index}].noteId`, 100);
				const lyric = string(item.lyric, `updates[${index}].lyric`, 80);
				if (updates.has(id)) throw new Error(`Duplicate noteId in updates: ${id}`);
				updates.set(id, lyric);
			}
			const existingIds = new Set(project.notes.map((note) => note.id));
			for (const id of updates.keys()) {
				if (!existingIds.has(id)) throw new Error(`Unknown noteId: ${id}`);
			}
			project.edit((notes) =>
				notes.map((note) => {
					const lyric = updates.get(note.id);
					return lyric === undefined ? note : { ...note, lyric };
				})
			);
			return { updated: updates.size };
		}

		case 'validate_lyrics': {
			if (!voicebank.current) {
				return { available: false, reason: 'Load a voicebank in WebTAU first.', results: [] };
			}
			const results = project.notes.map((note) => {
				const resolution = lyrics.resolutions.get(note.id);
				return {
					noteId: note.id,
					lyric: note.lyric,
					status: resolution?.status ?? 'unknown',
					alias: resolution && 'alias' in resolution ? resolution.alias : undefined
				};
			});
			return {
				available: true,
				valid: results.every((result) => result.status !== 'missing'),
				missingCount: results.filter((result) => result.status === 'missing').length,
				results
			};
		}

		case 'render_song': {
			if (!voicebank.current) throw new Error('Load a voicebank in WebTAU before rendering.');
			if (!project.notes.length) throw new Error('Add notes before rendering.');
			// Start rendering without keeping the MCP request open for the full song.
			const renderTask = playback.render();
			void renderTask.catch(() => {});
			return {
				started: playback.busy || playback.status === 'ready',
				status: playback.status,
				progress: playback.progress,
				message: playback.message,
				durationMs: playback.durationMs,
				unknownLyrics: [...playback.unknownLyrics]
			};
		}

		case 'get_render_status':
			return {
				status: playback.status,
				progress: playback.progress,
				message: playback.message,
				playing: playback.playing,
				buffering: playback.buffering,
				durationMs: playback.durationMs,
				unknownLyrics: [...playback.unknownLyrics]
			};

		default:
			throw new Error(`Unsupported MCP tool: ${String(tool)}`);
	}
}

/** Executes only the explicitly allow-listed WebTAU tools. No eval or arbitrary property access. */
export async function executeMcpTool(tool: string, args: unknown = {}): Promise<McpToolResult> {
	try {
		const allowed: readonly string[] = [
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
		];
		if (!allowed.includes(tool))
			return { ok: false, error: { code: 'UNKNOWN_TOOL', message: `Unknown tool: ${tool}` } };
		const data = await runTool(tool as McpToolName, args);
		return { ok: true, data };
	} catch (error) {
		return {
			ok: false,
			error: {
				code: 'INVALID_REQUEST',
				message: error instanceof Error ? error.message : 'The MCP command failed.'
			}
		};
	}
}

// Keep the music grid resolution visible to clients that create tick-based notes.
export const MCP_PPQ = PPQ;
