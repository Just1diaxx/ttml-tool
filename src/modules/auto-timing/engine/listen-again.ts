import { matchExact, regroupCharacters } from "./match";
import { isDenseLanguage } from "./text";
import type { HeardWord, SongListener, TimedLine } from "./types";

const inside = (words: readonly HeardWord[], low: number, high: number) =>
	words.filter((word) => word.start >= low && word.start < high);

const replaceInside = (
	words: readonly HeardWord[],
	low: number,
	high: number,
	replacement: readonly HeardWord[],
) => [
	...words.filter((word) => !(word.start >= low && word.start < high)),
	...replacement,
];

const inOrder = (words: HeardWord[]) => words.sort((a, b) => a.start - b.start);

const wordsOf = (lines: readonly TimedLine[]) =>
	lines.flatMap((line) => line.words.map((word) => word.text));

const confirmed = (texts: readonly string[], heard: readonly HeardWord[]) =>
	matchExact(texts, heard).size;

/** Below this share of heard words, a line counts as not understood. */
export const UNSURE_BELOW = 0.34;

/**
 * Hears the stretches that were not understood on their own: an intro or a solo
 * in the same 30 seconds can hide the singing after it. Where the cut falls
 * changes what Whisper understands, so a few lengths are tried and the best one
 * is kept.
 */
export async function listenToMissedParts(
	lines: readonly TimedLine[],
	listener: SongListener,
	heard: readonly HeardWord[],
	onLine: (done: number) => void = () => {},
	overlap = 4,
): Promise<HeardWord[]> {
	const { duration } = listener;
	let better = [...heard];
	let i = 0;
	while (i < lines.length) {
		let j = i;
		while (j < lines.length && (lines[j].heard ?? 0) < UNSURE_BELOW) j++;
		if (j === i) {
			i++;
			continue;
		}
		const low = Math.max(0, ...lines.slice(0, i).map((line) => line.end));
		const high = lines[j]?.start ?? duration;
		const texts = wordsOf(lines.slice(i, j));
		let best = inside(better, low, high);
		let most = confirmed(texts, best);
		for (const piece of [20, 17, 14]) {
			if (most >= 0.7 * texts.length) break;
			let found: HeardWord[] = [];
			let end = high;
			while (end - low > 1 && high - end < 60) {
				const start = Math.max(low, end - piece);
				// Neighbours share a few seconds: each keeps its own half.
				const stop = end === high ? end : end - overlap / 2;
				const first = start > low ? start + overlap / 2 : start;
				const words = await listener.again(
					Math.max(0, start - 0.3),
					Math.min(duration, end + 0.3),
					"",
				);
				found.push(...inside(words, first, stop));
				if (start === low) break;
				end = start + overlap;
			}
			found = inOrder(found);
			if (isDenseLanguage(listener.language))
				found = regroupCharacters(texts, found);
			const count = confirmed(texts, found);
			if (count > most) {
				best = found;
				most = count;
			}
		}
		better = replaceInside(better, low, high, best);
		i = j;
		onLine(i);
	}
	return inOrder(better);
}

/**
 * Hears the song again a few lines at a time, and keeps each piece that
 * confirms more of its lyrics than before.
 */
export async function listenCloser(
	lines: readonly TimedLine[],
	listener: SongListener,
	heard: readonly HeardWord[],
	onLine: (done: number) => void = () => {},
	size = 12,
): Promise<HeardWord[]> {
	const { duration } = listener;
	const dense = isDenseLanguage(listener.language);
	let better = [...heard];
	let i = 0;
	while (i < lines.length) {
		let j = i + 1;
		while (j < lines.length && lines[j].end - lines[i].start <= size) j++;
		const group = lines.slice(i, j);
		const from = Math.max(0, group[0].start - 0.6);
		const to = Math.min(duration, group[group.length - 1].end + 0.6, from + 28);
		const texts = wordsOf(group);
		// The cut edges are unreliable: they stay as they were.
		const low = group[0].start - 0.25;
		const high = lines[j] ? lines[j].start - 0.1 : duration;
		const before = confirmed(texts, inside(better, low, high));
		// A hint makes Whisper invent words where nothing was understood.
		if (before >= 0.3 * texts.length) {
			const hint = group
				.map((line) =>
					line.words.map((word) => word.text).join(dense ? "" : " "),
				)
				.join(" ");
			let found = await listener.again(from, to, hint);
			if (dense) found = regroupCharacters(texts, found);
			found = inside(found, low, high);
			if (confirmed(texts, found) >= before)
				better = replaceInside(better, low, high, found);
		}
		i = j;
		onLine(i);
	}
	return inOrder(better);
}
