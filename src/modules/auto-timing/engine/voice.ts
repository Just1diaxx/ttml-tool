import type { Mel } from "./mel";
import { sungLength } from "./text";

/** Spectrogram frames a second. */
const RATE = 100;
/** Quieter than the usual singing by this much counts as a pause. */
const PAUSE = 0.35;

/**
 * Where someone sings, read from a spectrogram of the vocals alone. With the
 * music in it there is no telling: that is as loud in the pauses.
 */
export class VoiceMap {
	/** Seconds of singing up to each frame. */
	private readonly sung: Float64Array;
	private readonly voiced: Uint8Array;

	constructor(mel: Mel) {
		const { bands, frames, data } = mel;
		// About 200 to 4000 Hz, where voices are.
		const low = Math.round(bands * 0.075);
		const high = Math.round(bands * 0.775);
		const loudness = new Float32Array(frames);
		for (let band = low; band < high; band++)
			for (let frame = 0; frame < frames; frame++)
				loudness[frame] += data[band * frames + frame] / (high - low);
		const smooth = loudness.map((_, frame) => {
			const near = loudness.subarray(Math.max(0, frame - 2), frame + 3);
			return near.reduce((sum, value) => sum + value, 0) / near.length;
		});
		// Only the louder half of the range is singing for sure: a song can be
		// silent for most of its length.
		const sorted = smooth.slice().sort();
		const loudest = sorted[Math.floor(frames * 0.99)];
		const middle = (sorted[0] + loudest) / 2;
		const loud = sorted.filter((value) => value >= middle);
		const usual = loud[Math.floor(loud.length * 0.75)];
		this.voiced = Uint8Array.from(smooth, (value) =>
			value > usual - PAUSE ? 1 : 0,
		);
		this.keepRuns(0, 0.15);
		this.keepRuns(1, 0.1);
		this.sung = new Float64Array(frames + 1);
		for (let frame = 0; frame < frames; frame++)
			this.sung[frame + 1] = this.sung[frame] + this.voiced[frame] / RATE;
	}

	/** A pause or a sound too short to be one is part of what's around it. */
	private keepRuns(kind: 0 | 1, shortest: number) {
		const { voiced } = this;
		let start = 0;
		for (let frame = 1; frame <= voiced.length; frame++) {
			if (frame < voiced.length && voiced[frame] === voiced[start]) continue;
			if (voiced[start] === kind && frame - start < shortest * RATE)
				voiced.fill(1 - kind, start, frame);
			start = frame;
		}
	}

	private frameAt(time: number) {
		return Math.min(this.voiced.length, Math.max(0, Math.round(time * RATE)));
	}

	/** Seconds of singing between two moments. */
	between(start: number, end: number): number {
		return Math.max(
			0,
			this.sung[this.frameAt(end)] - this.sung[this.frameAt(start)],
		);
	}

	/** Whether singing starts here, after a pause. */
	startsAt(time: number): boolean {
		const frame = this.frameAt(time);
		return this.voiced[frame] === 1 && this.voiced[frame - 1] !== 1;
	}

	/** Every moment singing starts at, in a stretch of the song. */
	starts(from: number, to: number): number[] {
		const found: number[] = [];
		for (let frame = this.frameAt(from); frame < this.frameAt(to); frame++)
			if (this.startsAt(frame / RATE)) found.push(frame / RATE);
		return found;
	}
}

/** A word whose time is only a guess. */
export interface Guess {
	text: string;
	/** The first word of its line: singers breathe before it. */
	opens: boolean;
	/** Where aligning put it, if it could. */
	near?: number;
}

/** How much a second of singing without words costs, or words without singing. */
const UNEXPLAINED = 1;
/** What starting right after a pause is worth to a word, and to a line. */
const AFTER_PAUSE = 0.15;
const OPENS_AFTER_PAUSE = 0.4;
/** What each second away from where aligning put a word costs, up to a second. */
const MOVED = 0.5;
/** Moments compared at most, whatever the length of the stretch. */
const MOST_MOMENTS = 700;

/**
 * Spreads words nobody could make out over the singing between two moments:
 * they start after pauses where they can, never sound in one, and leave as
 * little singing without words as possible. Nothing when no one sings there.
 */
export function placeOnVoice(
	words: readonly Guess[],
	voice: VoiceMap,
	from: number,
	to: number,
): number[] | null {
	if (words.length === 0 || voice.between(from, to) < 0.1) return null;
	const step = Math.max(0.05, (to - from) / MOST_MOMENTS);
	const grid = Array.from(
		{ length: Math.max(1, Math.ceil((to - from) / step)) },
		(_, i) => from + i * step,
	);
	const moments = [...new Set([...grid, ...voice.starts(from, to)])]
		.filter((time) => voice.between(time, time + 0.05) > 0.02)
		.sort((a, b) => a - b);
	if (moments.length === 0) return null;

	const sung = moments.map((time) => voice.between(from, time));
	const total = voice.between(from, to);
	const fresh = moments.map((time) => voice.startsAt(time));
	const lengths = words.map((word) => sungLength(word.text));
	const reward = (word: number, moment: number) => {
		const { opens, near } = words[word];
		const pause = opens ? OPENS_AFTER_PAUSE : AFTER_PAUSE;
		const moved =
			near === undefined ? 0 : Math.min(1, Math.abs(moments[moment] - near));
		return (fresh[moment] ? pause : 0) - MOVED * moved;
	};

	let costs = moments.map((_, m) => UNEXPLAINED * sung[m] - reward(0, m));
	const cameFrom: Int32Array[] = [];
	for (let w = 1; w < words.length; w++) {
		const from = new Int32Array(moments.length).fill(-1);
		const next = moments.map((_, m) => {
			let least = Number.POSITIVE_INFINITY;
			for (let p = 0; p < m; p++) {
				const cost =
					costs[p] + UNEXPLAINED * Math.abs(sung[m] - sung[p] - lengths[w - 1]);
				if (cost < least) {
					least = cost;
					from[m] = p;
				}
			}
			return least - reward(w, m);
		});
		cameFrom.push(from);
		costs = next;
	}
	let best = -1;
	let least = Number.POSITIVE_INFINITY;
	costs.forEach((cost, m) => {
		const whole =
			cost +
			UNEXPLAINED * Math.abs(total - sung[m] - lengths[lengths.length - 1]);
		if (whole < least) {
			least = whole;
			best = m;
		}
	});
	// More words than there are moments to start them at.
	if (best === -1) return null;
	const chosen = [best];
	for (let w = words.length - 2; w >= 0; w--)
		chosen.unshift(cameFrom[w][chosen[0]]);
	return chosen.map((m) => moments[m]);
}
