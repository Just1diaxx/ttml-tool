import { matchExact } from "./match";
import { matchLines } from "./match-lines";
import {
	isDenseLanguage,
	letterCount,
	normalizeWord,
	sungLength,
} from "./text";
import type { HeardWord, SongListener, TimedLine, TimedWord } from "./types";
import { placeOnVoice, type VoiceMap } from "./voice";

const textsOf = (words: readonly TimedWord[]) => words.map((word) => word.text);

/**
 * Background words inside a line are sung over or between the main words: they
 * are placed afterwards. A line of nothing else is timed like any other.
 */
export function mainWords(line: TimedLine): TimedWord[] {
	const sung = line.words.filter((word) => word.aside === undefined);
	return sung.length > 0 ? sung : line.words;
}

/** Keeps starts in order and ends every word where the next begins. */
function closeGaps(words: readonly TimedWord[], end: number) {
	for (let k = 1; k < words.length; k++)
		words[k].start = Math.max(words[k].start, words[k - 1].start);
	words.forEach((word, k) => {
		word.end = Math.max(word.start + 0.05, words[k + 1]?.start ?? end);
	});
}

/** Times the words inside lines whose own times are known. */
export async function timeWordsInLines(
	lines: readonly TimedLine[],
	listener: SongListener,
	heard: readonly HeardWord[],
	onLine: (done: number) => void = () => {},
) {
	const { duration } = listener;
	for (const [i, line] of lines.entries()) {
		if (line.context) {
			onLine(i + 1);
			continue;
		}
		const { words, start } = line;
		const texts = textsOf(words);
		// No one sings faster than about 24 letters a second: a next line sooner
		// than that is another voice on top.
		const fastest = 0.042 * texts.join(" ").length;
		const after =
			lines
				.slice(i + 1)
				.find((next) => next.start > start + Math.max(0.05, fastest))?.start ??
			duration;
		const hasEnd = line.end > start;
		let end = Math.min(hasEnd ? line.end : after, start + 28, duration);
		if (!hasEnd) end = Math.min(end, start + Math.max(2, 0.9 * words.length));

		const found = await listener.force(texts, start - 0.1, end + 0.1);
		const lengths = texts.map((text) => text.length + 1);
		const total = lengths.reduce((sum, length) => sum + length, 0);
		let sung = 0;
		words.forEach((word, k) => {
			const guess = start + (sung / total) * (end - start);
			sung += lengths[k];
			word.start = Math.min(Math.max(found?.[k][0] ?? guess, start), end);
		});
		// Words really heard in this line are the surest.
		const ear = heard.filter(
			(word) => word.start > start - 0.2 && word.start < end,
		);
		for (const [k, j] of matchExact(texts, ear))
			words[k].start = Math.max(ear[j].start, start);
		words[0].start = start;
		closeGaps(words, end);
		line.end = words[words.length - 1].end;
		onLine(i + 1);
	}
}

/** Seconds between two words of a line, when nothing was heard to tell. */
const LONGEST_PAUSE = 2;

/** Words given the same moment share the time until the next one, by length. */
function unstack(words: readonly TimedWord[], duration: number) {
	let i = 0;
	while (i < words.length) {
		let j = i + 1;
		while (j < words.length && words[j].start - words[j - 1].start < 0.05) j++;
		if (j - i > 1) {
			const begin = words[i].start;
			const stack = words.slice(i, j);
			const sizes = stack.map((word) => sungLength(word.text));
			const total = sizes.reduce((sum, size) => sum + size, 0);
			const after = words[j]?.start ?? duration;
			const scale = Math.min(1, (after - begin) / total);
			let before = 0;
			stack.forEach((word, k) => {
				word.start = begin + before * scale;
				before += sizes[k];
			});
		}
		i = j;
	}
}

/**
 * Times the background runs of a line: where they were heard, else in the
 * pause that follows the word before them.
 */
function placeAsides(
	words: readonly TimedWord[],
	isAside: (word: TimedWord) => boolean,
	after: number,
	spare: readonly HeardWord[],
) {
	let i = 0;
	while (i < words.length) {
		if (!isAside(words[i])) {
			i++;
			continue;
		}
		let j = i;
		while (j < words.length && isAside(words[j])) j++;
		const run = words.slice(i, j);
		const before = words[i - 1];
		const limit = words[j]?.start ?? after;
		let begin = before
			? before.end
			: Math.max(
					0,
					limit - run.reduce((sum, word) => sum + sungLength(word.text), 0),
				);
		let step = Math.min(0.35, (limit - begin) / run.length);
		if (step < 0.12 && before) {
			// No pause to be sung in: it follows the word before it, sharing its time.
			step = Math.max(0.05, (limit - before.start) / (run.length + 1));
			begin = before.start + step;
		}
		run.forEach((word, k) => {
			word.start = begin + k * step;
			word.end = begin + (k + 1) * step;
		});
		const from = before ? before.start : begin - 1;
		const ear = spare.filter((word) => word.start > from && word.start < limit);
		for (const [k, h] of matchExact(textsOf(run), ear)) {
			run[k].start = ear[h].start;
			run[k].end = ear[h].end;
		}
		for (let k = 1; k < run.length; k++) {
			const previous = run[k - 1];
			run[k].start = Math.max(run[k].start, previous.start);
			previous.end = Math.min(
				previous.end,
				Math.max(previous.start + 0.05, run[k].start),
			);
		}
		i = j;
	}
}

/**
 * Times every word from nothing: heard words are the anchors, and aligning the
 * known text with the audio fills in between them. With `voice`, lines nobody
 * could make out go where someone sings.
 */
export async function timeEveryWord(
	lines: readonly TimedLine[],
	listener: SongListener,
	heard: readonly HeardWord[],
	voice: VoiceMap | null = null,
) {
	const { duration } = listener;
	const dense = isDenseLanguage(listener.language);
	const main = lines.map(mainWords);
	const words = main.flat();
	const texts = textsOf(words);
	const pairs = matchLines(main.map(textsOf), heard, duration);
	const used = new Set(pairs.values());
	const heardAt = (i: number): HeardWord | undefined => {
		const pair = pairs.get(i);
		return pair === undefined ? undefined : heard[pair];
	};
	const times: (number | undefined)[] = words.map((_, i) => heardAt(i)?.start);
	/** The line each word is in, and whether it's the first one there. */
	const places = main.flatMap((group, line) =>
		group.map((_, k) => ({ line, opens: k === 0 })),
	);
	const placed = new Set<number>();

	let i = 0;
	while (i < words.length) {
		if (times[i] !== undefined) {
			i++;
			continue;
		}
		let j = i;
		while (j < words.length && times[j] === undefined) j++;
		// Up to two known words on each side are aligned too, as context.
		let a = Math.max(0, i - 2);
		const b = Math.min(words.length, j + 2);
		while (a < i && times[a] === undefined) a++;
		const low = a < i ? (times[a] ?? 0) - 0.15 : 0;
		const context = heardAt(b - 1);
		const high = context ? context.end + 0.2 : (heardAt(j)?.end ?? duration);
		const left = heardAt(i - 1)?.end ?? 0;
		const right = times[j] ?? duration;
		const found =
			high - low <= 29.5
				? await listener.force(texts.slice(a, b), low, high)
				: null;
		// Aligning needs words to hold on to. Where whole lines weren't heard it
		// can end up in a pause, and has to go back to where someone sings.
		const missesLine = places
			.slice(i, j)
			.some(({ line, opens }, k) => opens && i + k + main[line].length <= j);
		const inPause =
			!!voice &&
			!!found
				?.slice(i - a, j - a)
				.some(([start]) => voice.between(start - 0.1, start + 0.2) < 0.05);
		const onVoice =
			voice && (missesLine || inPause)
				? placeOnVoice(
						words.slice(i, j).map((word, k) => ({
							text: word.text,
							opens: places[i + k].opens,
							near: found?.[i + k - a][0],
						})),
						voice,
						left,
						right,
					)
				: null;
		if (onVoice) {
			onVoice.forEach((time, k) => {
				times[i + k] = time;
				placed.add(i + k);
			});
			i = j;
			continue;
		}
		for (let k = i; k < j; k++) {
			const guess = left + ((right - left) * (k - i)) / (j - i);
			const previous = times[k - 1] ?? 0;
			// With nothing sung after it, the last line can stretch into the ending.
			const latest =
				j === words.length && k > 0 && !places[k].opens
					? previous + sungLength(texts[k - 1]) + LONGEST_PAUSE
					: right;
			times[k] = Math.min(
				Math.max(found?.[k - a][0] ?? guess, previous),
				latest,
				right,
			);
		}
		i = j;
	}
	const starts = times.map((time) => time ?? 0);

	// Whisper starts the first word of a phrase inside the pause before it: pull
	// it to the voice.
	let first = 0;
	for (const group of main) {
		const own = heardAt(first);
		let after =
			group.length > 1 ? (starts[first + 1] ?? duration) : starts[first] + 1;
		if (own) after = Math.min(after, own.end);
		// Regrouping has already done it, character by character.
		if (!(own && dense) && !placed.has(first))
			starts[first] = Math.max(
				starts[first],
				after - 0.16 - 0.06 * letterCount(texts[first]),
			);
		first += group.length;
	}
	words.forEach((word, k) => {
		word.start = Math.max(starts[k], words[k - 1]?.start ?? 0);
	});
	unstack(words, duration);
	words.forEach((word, k) => {
		word.end = Math.min(
			words[k + 1]?.start ?? duration,
			Math.max(word.start + sungLength(word.text), heardAt(k)?.end ?? 0),
		);
	});

	const spare = heard.filter((_, index) => !used.has(index));
	let next = 0;
	lines.forEach((line, n) => {
		const group = main[n];
		const mainWords = new Set(group);
		let count = 0;
		for (let k = 0; k < group.length; k++) if (pairs.has(next + k)) count++;
		line.heard = count / group.length;
		next += group.length;
		placeAsides(
			line.words,
			(word) => !mainWords.has(word),
			words[next]?.start ?? duration,
			spare,
		);
		line.start = Math.min(...line.words.map((word) => word.start));
		line.end = Math.max(...line.words.map((word) => word.end));
	});
}

/** Listens for where the syllables start, in lines that have words split up. */
export async function timeParts(
	lines: readonly TimedLine[],
	listener: SongListener,
	onLine: (done: number) => void = () => {},
) {
	// Those languages are heard a character at a time, which says no more.
	if (isDenseLanguage(listener.language)) return;
	for (const [i, line] of lines.entries()) {
		if (line.context) continue;
		const words = mainWords(line);
		// A background line is sung over another one, which is what would be heard.
		if (line.backing || !words.some((word) => word.parts)) continue;
		const pieces = words.flatMap((word) =>
			(word.parts ?? [word.text]).map((text, k) => ({ word, text, k })),
		);
		const found = await listener.force(
			pieces.map(({ text }) => text),
			words[0].start - 0.1,
			words[words.length - 1].end + 0.1,
			pieces.map(({ k }) => k > 0),
		);
		pieces.forEach(({ word, k }, at) => {
			if (!found || !word.parts) return;
			word.partStarts ??= [];
			word.partStarts[k] = found[at][0];
		});
		onLine(i + 1);
	}
}

/** Words without any letter can't be heard; they only follow their neighbours. */
export const canBeHeard = (word: Pick<TimedWord, "text">) =>
	normalizeWord(word.text) !== "";
