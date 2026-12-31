import { matchLines } from "./match-lines";
import type { Mel } from "./mel";
import { median, normalizeWord } from "./text";
import { mainWords } from "./time-words";
import type { HeardWord, TimedLine } from "./types";

/** Lines sung again elsewhere: pairs of line indexes that share one distance. */
export type Repeat = [from: number, to: number][];

const textOf = (line: TimedLine) =>
	mainWords(line)
		.map((word) => normalizeWord(word.text))
		.filter(Boolean)
		.join(" ");

/** The same lines in the same order, in two sections that may differ in others. */
function pairLines(
	texts: readonly string[],
	from: readonly number[],
	to: readonly number[],
): Repeat {
	const width = to.length + 1;
	const longest = new Uint16Array((from.length + 1) * width);
	const same = (i: number, j: number) =>
		texts[from[i]] !== "" && texts[from[i]] === texts[to[j]];
	for (let i = from.length - 1; i >= 0; i--)
		for (let j = to.length - 1; j >= 0; j--)
			longest[i * width + j] = same(i, j)
				? longest[(i + 1) * width + j + 1] + 1
				: Math.max(longest[(i + 1) * width + j], longest[i * width + j + 1]);
	const pairs: Repeat = [];
	let i = 0;
	let j = 0;
	while (i < from.length && j < to.length) {
		if (same(i, j)) pairs.push([from[i++], to[j++]]);
		else if (longest[(i + 1) * width + j] >= longest[i * width + j + 1]) i++;
		else j++;
	}
	return pairs;
}

/**
 * Finds what is sung more than once: sections with the same lines, whatever
 * they are called, and outside of sections any lines that follow each other
 * again. Every repeat is listed once, the earlier part first.
 */
export function findRepeats(lines: readonly TimedLine[]): Repeat[] {
	const texts = lines.map(textOf);
	const sections = new Map<string, number[]>();
	lines.forEach(({ section }, i) => {
		if (section === undefined) return;
		const own = sections.get(section) ?? [];
		own.push(i);
		sections.set(section, own);
	});
	const repeats: Repeat[] = [];
	const parts = [...sections.values()];
	parts.forEach((from, n) => {
		for (const to of parts.slice(n + 1)) {
			const pairs = pairLines(texts, from, to);
			if (pairs.length > 0) repeats.push(pairs);
		}
	});

	const again = (i: number, j: number) => {
		if (j >= lines.length || texts[i] === "" || texts[i] !== texts[j])
			return false;
		const [a, b] = [lines[i].section, lines[j].section];
		return a === undefined || b === undefined || a === b;
	};
	for (let i = 0; i < lines.length; i++)
		for (let j = i + 1; j < lines.length; j++) {
			if (!again(i, j) || (i > 0 && again(i - 1, j - 1))) continue;
			const run: Repeat = [];
			while (i + run.length < j && again(i + run.length, j + run.length))
				run.push([i + run.length, j + run.length]);
			repeats.push(run);
		}
	return repeats;
}

/** Spectrogram frames a second. */
const RATE = 100;
/** Frames and bands put together for the first, rough search. */
const ROUGH = 4;

/**
 * The part of the spectrogram voices are in, about 200 to 4000 Hz, with every
 * band's average taken out so that only what changes is compared.
 */
interface Voice {
	data: Float32Array;
	bands: number;
	frames: number;
	rate: number;
}

function voiceOf(mel: Mel): Voice {
	const low = Math.round(mel.bands * 0.075);
	const bands = Math.round(mel.bands * 0.775) - low;
	const data = new Float32Array(mel.frames * bands);
	for (let band = 0; band < bands; band++) {
		const row = (low + band) * mel.frames;
		let sum = 0;
		for (let frame = 0; frame < mel.frames; frame++)
			sum += mel.data[row + frame];
		const mean = sum / mel.frames;
		for (let frame = 0; frame < mel.frames; frame++)
			data[frame * bands + band] = mel.data[row + frame] - mean;
	}
	return { data, bands, frames: mel.frames, rate: RATE };
}

function roughen(voice: Voice): Voice {
	const bands = Math.floor(voice.bands / ROUGH);
	const frames = Math.floor(voice.frames / ROUGH);
	const data = new Float32Array(frames * bands);
	for (let frame = 0; frame < frames * ROUGH; frame++)
		for (let band = 0; band < bands * ROUGH; band++)
			data[Math.floor(frame / ROUGH) * bands + Math.floor(band / ROUGH)] +=
				voice.data[frame * voice.bands + band];
	return { data, bands, frames, rate: voice.rate / ROUGH };
}

/** Seconds of the song. */
type Span = [start: number, end: number];

/** How alike some spans sound to what comes `shift` frames later, up to 1. */
function likeness(voice: Voice, spans: readonly Span[], shift: number) {
	const { data, bands, frames, rate } = voice;
	let both = 0;
	let here = 0;
	let there = 0;
	for (const [start, end] of spans) {
		const last = Math.min(frames, Math.round(end * rate));
		for (let f = Math.max(0, Math.round(start * rate)); f < last; f++) {
			const other = f + shift;
			const exists = other >= 0 && other < frames;
			for (let band = 0; band < bands; band++) {
				const a = data[f * bands + band];
				const b = exists ? data[other * bands + band] : 0;
				both += a * b;
				here += a * a;
				there += b * b;
			}
		}
	}
	return here > 0 && there > 0 ? both / Math.sqrt(here * there) : 0;
}

/**
 * Measured on hand-timed songs: parts sung or pasted again reach 0.4 to 0.95
 * where they line up, and under half of that anywhere else.
 */
const SAME_PART = 0.4;
const RUNNER_UP = 0.65;
/** A line sung differently over the same music stays under this. */
const SAME_LINE = 0.5;
/** Less than this many seconds of sound can fit by chance. */
const MIN_SOUND = 2;

/**
 * How many seconds later the same sound comes again, within a range. Nothing
 * when it doesn't, or when it fits in more than one place.
 */
function findDistance(
	voice: Voice,
	rough: Voice,
	spans: readonly Span[],
	[low, high]: Span,
): number | undefined {
	const first = Math.ceil(low * rough.rate);
	const last = Math.floor(high * rough.rate);
	const scores: number[] = [];
	let best = 0;
	for (let shift = first; shift <= last; shift++) {
		// Everything sounds like itself.
		const itself = Math.abs(shift) < rough.rate / 2;
		scores.push(itself ? 0 : likeness(rough, spans, shift));
		if (scores[scores.length - 1] > scores[best]) best = scores.length - 1;
	}
	if (scores.length === 0 || scores[best] < SAME_PART) return undefined;
	const near = 0.3 * rough.rate;
	if (
		scores.some(
			(score, i) =>
				Math.abs(i - best) > near && score > RUNNER_UP * scores[best],
		)
	)
		return undefined;

	const middle = (first + best) * ROUGH;
	let top = 0;
	let distance: number | undefined;
	for (let shift = middle - 2 * ROUGH; shift <= middle + 2 * ROUGH; shift++) {
		const score = likeness(voice, spans, shift);
		if (score > top) {
			top = score;
			distance = shift / voice.rate;
		}
	}
	return top >= SAME_PART ? distance : undefined;
}

/** The words of a line that were heard, and how many were the right ones. */
interface HeardLine {
	/** Indexes into the heard words, by place in the line. */
	words: Map<number, number>;
	/** By place in the line, where the word was heard exactly. */
	exact: Map<number, HeardWord>;
	share: number;
}

function hearLines(
	lines: readonly TimedLine[],
	heard: readonly HeardWord[],
	duration: number,
): HeardLine[] {
	const texts = lines.map((line) => mainWords(line).map((word) => word.text));
	const pairs = matchLines(texts, heard, duration);
	let first = 0;
	return texts.map((own) => {
		const words = new Map<number, number>();
		const exact = new Map<number, HeardWord>();
		own.forEach((text, k) => {
			const at = pairs.get(first + k);
			if (at === undefined) return;
			words.set(k, at);
			if (normalizeWord(text) === normalizeWord(heard[at].text))
				exact.set(k, heard[at]);
		});
		first += own.length;
		return { words, exact, share: exact.size / own.length };
	});
}

/**
 * A chorus is often understood better one time than the next. Where the
 * spectrogram shows that two parts with the same lyrics are the same recording,
 * each line takes the words it's missing from the time that has most of them.
 * Words it was heard with itself stay. `lineTimes` says the lines' own starts
 * are right, and not only what was heard so far.
 */
export function shareRepeats(
	lines: readonly TimedLine[],
	heard: readonly HeardWord[],
	mel: Mel | null,
	lineTimes = false,
): HeardWord[] {
	const repeats = mel ? findRepeats(lines) : [];
	if (!mel || repeats.length === 0) return [...heard];
	const duration = mel.frames / RATE;
	const lineEars = hearLines(lines, heard, duration);
	const voice = voiceOf(mel);
	const rough = roughen(voice);
	const spanOf = (i: number): Span => {
		const own = [...lineEars[i].words.values()];
		const starts = own.map((at) => heard[at].start);
		const ends = own.map((at) => heard[at].end);
		return [Math.min(...starts), Math.max(...ends, Math.min(...starts) + 0.3)];
	};
	/** The places in a line that were only heard the other time. */
	const missing = (from: number, to: number) =>
		[...lineEars[from].exact.keys()].filter((k) => !lineEars[to].exact.has(k));
	const isClear = (i: number) => lineEars[i].share >= 0.5;

	const best = new Map<number, { from: number; distance: number }>();
	const learn = (repeat: Repeat) => {
		const clear = repeat.filter(([from]) => isClear(from));
		// Nothing to gain where the other time was heard as well.
		if (!clear.some(([from, to]) => missing(from, to).length > 0)) return;
		const spans = clear.map(([from]) => spanOf(from));
		const sound = spans.reduce((sum, [start, end]) => sum + end - start, 0);
		if (sound < MIN_SOUND) return;
		const start = Math.min(...spans.map((span) => span[0]));
		const end = Math.max(...spans.map((span) => span[1]));

		// The lyrics around it say between which lines it has to be.
		const firstTo = repeat[0][1];
		const lastTo = repeat[repeat.length - 1][1];
		let before = firstTo - 1;
		while (before >= 0 && !isClear(before)) before--;
		let after = lastTo + 1;
		while (after < lines.length && !isClear(after)) after++;
		const wide: Span = [
			(before >= 0 ? spanOf(before)[0] : 0) - start,
			(after < lines.length ? spanOf(after)[1] : duration) - end,
		];
		const distances = lineTimes
			? repeat.map(([from, to]) => lines[to].start - lines[from].start)
			: repeat.flatMap(([from, to]) =>
					[...lineEars[from].exact].flatMap(([k, word]) => {
						const other = lineEars[to].exact.get(k);
						return other ? [other.start - word.start] : [];
					}),
				);
		const expected = median(distances);
		let distance: number | undefined;
		if (lineTimes || distances.length >= 3)
			distance = findDistance(voice, rough, spans, [
				expected - 1.5,
				expected + 1.5,
			]);
		if (distance === undefined && !lineTimes)
			distance = findDistance(voice, rough, spans, wide);
		if (distance === undefined) return;

		for (const [from, to] of clear) {
			const known = best.get(to);
			const gain = missing(from, to).length;
			if (gain <= (known ? missing(known.from, to).length : 0)) continue;
			const shift = Math.round(distance * voice.rate);
			if (likeness(voice, [spanOf(from)], shift) >= SAME_LINE)
				best.set(to, { from, distance });
		}
	};
	for (const repeat of repeats) {
		learn(repeat);
		learn(repeat.map(([from, to]) => [to, from]));
	}
	if (best.size === 0) return [...heard];

	const paired = new Set(lineEars.flatMap((ear) => [...ear.words.values()]));
	const dropped = new Set<number>();
	const added: HeardWord[] = [];
	for (const [to, { from, distance }] of best) {
		const own = lineEars[to];
		for (const k of missing(from, to)) {
			const word = lineEars[from].exact.get(k);
			if (!word) continue;
			const start = word.start + distance;
			const end = word.end + distance;
			// It has to fit between the words that were heard here.
			const fits = [...own.exact].every(([other, { start: at }]) =>
				other < k ? at < start : at > start,
			);
			if (start < 0 || end > duration || !fits) continue;
			added.push({ ...word, start, end });
			// What was understood there instead goes; other lines keep their words.
			const instead = own.words.get(k);
			if (instead !== undefined) dropped.add(instead);
			heard.forEach((other, at) => {
				if (!paired.has(at) && other.start >= start && other.start < end)
					dropped.add(at);
			});
		}
	}
	return [...heard.filter((_, at) => !dropped.has(at)), ...added].sort(
		(a, b) => a.start - b.start,
	);
}
