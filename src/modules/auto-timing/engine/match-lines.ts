import { matchWords, type Pairs } from "./match";
import { normalizeWord, sungLength } from "./text";
import type { HeardWord } from "./types";

/** Singing goes faster than the usual length of words by this much at most. */
const FASTEST = 0.5;
/** Seconds that have to be won before a repeat is given to other lines. */
const WORTH_MOVING = 3;

/** Seconds missing for the words that weren't heard, between the ones that were. */
function missingTime(
	words: readonly string[],
	heard: readonly HeardWord[],
	pairs: Pairs,
	duration: number,
): number {
	let missing = 0;
	let needed = 0;
	let left = 0;
	const close = (right: number) => {
		missing += Math.max(0, needed - Math.max(0, right - left));
		needed = 0;
	};
	words.forEach((word, i) => {
		const pair = pairs.get(i);
		if (pair === undefined) {
			if (normalizeWord(word)) needed += FASTEST * sungLength(word);
			return;
		}
		close(heard[pair].start);
		left = heard[pair].end;
	});
	close(duration);
	return missing;
}

/**
 * Pairs the words of lyric lines with heard words, in order. When lines come
 * twice and were heard once, words alone don't say which time that was. Lines
 * left without time to be sung do: it was theirs.
 */
export function matchLines(
	lines: readonly (readonly string[])[],
	heard: readonly HeardWord[],
	duration: number,
): Pairs {
	const words = lines.flat();
	let pairs = matchWords(words, heard);
	let missing = missingTime(words, heard, pairs, duration);
	if (missing < WORTH_MOVING) return pairs;

	const texts = lines.map((line) => line.map(normalizeWord).join(" "));
	const firstWord: number[] = [];
	let count = 0;
	for (const line of lines) {
		firstWord.push(count);
		count += line.length;
	}
	const heardWords = (line: number) =>
		lines[line].filter((_, k) => pairs.has(firstWord[line] + k)).length;

	for (let line = 0; line < lines.length; line++) {
		if (!texts[line].trim()) continue;
		const before = line > 0 ? texts.lastIndexOf(texts[line], line - 1) : -1;
		for (const twin of [before, texts.indexOf(texts[line], line + 1)]) {
			if (twin === -1 || heardWords(line) > 0) continue;
			if (heardWords(twin) < lines[twin].length / 2) continue;
			// As if the part around the other time wasn't there.
			const from = firstWord[twin];
			const to = firstWord[twin + Math.abs(line - twin)] ?? words.length;
			const others = words.map((word, i) => (i >= from && i < to ? "" : word));
			const moved = matchWords(others, heard);
			const left = missingTime(words, heard, moved, duration);
			const won = missing - left;
			// The two times can differ in a word or so.
			if (won < WORTH_MOVING || pairs.size - moved.size > won / WORTH_MOVING)
				continue;
			pairs = moved;
			missing = left;
		}
	}
	return pairs;
}
