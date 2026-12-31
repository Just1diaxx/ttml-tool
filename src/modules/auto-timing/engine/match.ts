import { normalizeWord, similarity } from "./text";
import type { HeardWord } from "./types";

/** Lyric word index to heard word index, both in order. */
export type Pairs = Map<number, number>;

const UNMATCHED = -1e9;

/**
 * Pairs lyric words with heard words, in order. Runs of matches beat scattered
 * ones, so a chorus isn't matched one word at a time all over the song.
 */
export function matchWords(
	lyrics: readonly string[],
	heard: readonly Pick<HeardWord, "text">[],
): Pairs {
	const a = lyrics.map(normalizeWord);
	const b = heard.map((word) => normalizeWord(word.text));
	const n = a.length;
	const m = b.length;
	const pairs: Pairs = new Map();
	if (n === 0 || m === 0) return pairs;

	const gain = new Float64Array(n * m);
	const known = new Map<string, number>();
	for (let i = 0; i < n; i++) {
		if (!a[i]) continue;
		for (let j = 0; j < m; j++) {
			const total = a[i].length + b[j].length;
			if (
				a[i] !== b[j] &&
				(2 * Math.min(a[i].length, b[j].length)) / total < 0.5
			)
				continue;
			const key = `${a[i]} ${b[j]}`;
			let value = known.get(key);
			if (value === undefined) {
				const alike = similarity(a[i], b[j]);
				value =
					alike >= 0.6 ? alike * (0.4 + Math.min([...a[i]].length, 6) / 10) : 0;
				known.set(key, value);
			}
			gain[i * m + j] = value;
		}
	}

	const width = m + 1;
	const best = new Float64Array((n + 1) * width);
	// The best score that pairs word i with heard word j.
	const paired = new Float64Array((n + 1) * width).fill(UNMATCHED);
	for (let i = 1; i <= n; i++) {
		for (let j = 1; j <= m; j++) {
			const at = i * width + j;
			const before = at - width - 1;
			const value = gain[(i - 1) * m + j - 1];
			if (value)
				paired[at] = value + Math.max(best[before], paired[before] + 0.5);
			best[at] = Math.max(best[at - width], best[at - 1], paired[at]);
		}
	}

	let i = n;
	let j = m;
	let inRun = false;
	while (i > 0 && j > 0) {
		const at = i * width + j;
		if (inRun || (paired[at] === best[at] && gain[(i - 1) * m + j - 1])) {
			pairs.set(i - 1, j - 1);
			const before = at - width - 1;
			inRun = paired[before] + 0.5 > best[before];
			i--;
			j--;
		} else if (best[at - width] === best[at]) i--;
		else j--;
	}
	return pairs;
}

/** Only the pairs that are the same word, letter for letter. */
export function matchExact(
	lyrics: readonly string[],
	heard: readonly Pick<HeardWord, "text">[],
): Pairs {
	const exact: Pairs = new Map();
	for (const [i, j] of matchWords(lyrics, heard)) {
		if (normalizeWord(lyrics[i]) === normalizeWord(heard[j].text))
			exact.set(i, j);
	}
	return exact;
}

/** Both kinds of kana are the same sound. */
const soundsOf = (text: string) =>
	[...normalizeWord(text)].map((char) =>
		char >= "\u30a1" && char <= "\u30f6"
			? String.fromCharCode(char.charCodeAt(0) - 0x60)
			: char,
	);

/**
 * Joins what was heard one character at a time into the words of the lyrics,
 * wherever most of a word was heard.
 */
export function regroupCharacters(
	lyrics: readonly string[],
	heard: readonly HeardWord[],
): HeardWord[] {
	const mine: { char: string; word: number }[] = lyrics.flatMap((text, word) =>
		soundsOf(text).map((char) => ({ char, word })),
	);
	const ear = heard.flatMap(({ text, start, end }, from) => {
		const chars = soundsOf(text);
		const length = (end - start) / chars.length;
		return chars.map((char, i) => ({
			text: char,
			start: start + length * i,
			end: start + length * (i + 1),
			from,
		}));
	});
	const pairs = matchWords(
		mine.map(({ char }) => char),
		ear,
	);
	const spots = new Map<number, ((typeof ear)[number] | undefined)[]>();
	mine.forEach(({ word }, i) => {
		const pair = pairs.get(i);
		const list = spots.get(word) ?? [];
		list.push(pair === undefined ? undefined : ear[pair]);
		spots.set(word, list);
	});

	const joined: HeardWord[] = [];
	const used = new Set<number>();
	for (const [word, found] of spots) {
		const hits = found.filter((spot) => spot !== undefined);
		if (hits.length < 0.6 * found.length || hits.length === 0) continue;
		const first = found.findIndex((spot) => spot !== undefined);
		const last = hits[hits.length - 1];
		if (
			first > found.length / 3 ||
			last.end - hits[0].start > 1.5 + 0.5 * found.length
		)
			continue;
		// A first character often begins inside the pause before it.
		let start = Math.max(hits[0].start, hits[0].end - 0.4);
		start -= first * Math.min(0.15, (last.end - start) / found.length);
		joined.push({
			text: lyrics[word],
			start: Math.max(0, start),
			end: last.end,
		});
		for (const hit of hits) used.add(hit.from);
	}
	return [...joined, ...heard.filter((_, index) => !used.has(index))].sort(
		(a, b) => a.start - b.start,
	);
}
