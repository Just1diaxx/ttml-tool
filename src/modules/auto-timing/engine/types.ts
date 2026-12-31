import type { Mel } from "./mel";
import type { VoiceMap } from "./voice";

/** A word as it was heard in the song. Times are in seconds. */
export interface HeardWord {
	text: string;
	start: number;
	end: number;
}

/** A lyric word being timed. */
export interface TimedWord {
	text: string;
	start: number;
	end: number;
	/** Its syllables, where the lyrics have it split. */
	parts?: string[];
	/** Where each of them was heard to start, the first one with the word. */
	partStarts?: number[];
	/** Set on background words that joined the main line, naming their run. */
	aside?: string;
}

export interface TimedLine {
	/** The editor lines sharing a row are sung together: a line and its background. */
	row: number;
	/** Index of the line in the list handed to the engine. */
	source: number;
	/** The section it's in, like one of the choruses, where lyrics have them. */
	section?: string;
	backing: boolean;
	/** Only here to help place the other lines: its own times aren't used. */
	context?: boolean;
	start: number;
	end: number;
	words: TimedWord[];
	/** Share of the line's words that were heard, 0 to 1. */
	heard?: number;
}

/** What the lyrics already carry: every word, only the lines, or nothing. */
export type TimingLevel = "word" | "line" | "plain";

/** Listens to the song. The Whisper one is in listener.ts; tests use a fake. */
export interface SongListener {
	/** The language being sung, known once `heard` has run. */
	language: string;
	/** Length of the song in seconds. */
	duration: number;
	/** What the song sounds like, known once `heard` has run. */
	spectrogram(): Mel | null;
	/** Where someone sings, when it's the vocals alone that are listened to. */
	voice(): VoiceMap | null;
	/** Every word understood in the song, in order. */
	heard(): Promise<HeardWord[]>;
	/** Listens to one stretch again, with the lyrics expected there as a hint. */
	again(start: number, end: number, hint: string): Promise<HeardWord[]>;
	/**
	 * Start and end of known words sung somewhere in a stretch of 30 s at most.
	 * The ones marked in `joined` go on the word before them, like syllables.
	 */
	force(
		words: string[],
		start: number,
		end: number,
		joined?: readonly boolean[],
	): Promise<[number, number][] | null>;
}

export type TimingOutcome =
	/** Every word was timed from the audio. */
	| "timed"
	/** The words inside already timed lines were timed. */
	| "words-timed"
	/** Existing word timings were kept, moved where the audio disagreed. */
	| "checked";

export interface TimingResult {
	outcome: TimingOutcome;
	language: string;
	lines: TimedLine[];
	/** Share of the lyrics heard word for word, 0 to 1. */
	fit: number;
	/** `source` of lines the audio did not confirm. */
	unsure: number[];
	/** Seconds the existing timings were moved by, when they were. */
	moved?: number;
	/** The existing timings belong to a faster, slower or differently cut version. */
	refitted?: boolean;
	/** The existing timings do not match the audio and could not be redone. */
	mismatch?: boolean;
}

/** The lyrics were barely heard: another song, another language or buried vocals. */
export class LyricsNotHeardError extends Error {
	fit: number;
	constructor(fit: number) {
		super("The lyrics were not heard in this audio");
		this.name = "LyricsNotHeardError";
		this.fit = fit;
	}
}
