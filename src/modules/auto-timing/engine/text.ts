/** Languages Whisper hears a character or two at a time instead of in words. */
const DENSE_LANGUAGES = new Set(["ja", "zh", "yue", "th", "lo", "km", "my"]);
export const isDenseLanguage = (language: string) =>
	DENSE_LANGUAGES.has(language);

/** Letters and digits only, without case or accents. */
export const normalizeWord = (word: string) =>
	word
		.toLowerCase()
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.replace(/[^\p{L}\p{N}_]/gu, "");

/** A word's length in Latin letters: a Chinese character is sung for longer than one letter. */
export function letterCount(text: string): number {
	let total = 0;
	for (const char of normalizeWord(text)) {
		if (char >= "\u4e00" && char <= "\u9fff") total += 3.5;
		else if (char >= "\u3040" && char <= "\u30ff") total += 2;
		else total += 1;
	}
	return total;
}

/** How long a word takes to sing when nothing else says so, in seconds. */
export const sungLength = (text: string) => 0.15 + 0.06 * letterCount(text);

function matchingCharacters(
	a: string[],
	b: string[],
	aLow: number,
	aHigh: number,
	bLow: number,
	bHigh: number,
): number {
	let size = 0;
	let aStart = aLow;
	let bStart = bLow;
	let previous = new Map<number, number>();
	for (let i = aLow; i < aHigh; i++) {
		const current = new Map<number, number>();
		for (let j = bLow; j < bHigh; j++) {
			if (a[i] !== b[j]) continue;
			const length = (previous.get(j - 1) ?? 0) + 1;
			current.set(j, length);
			if (length > size) {
				size = length;
				aStart = i - length + 1;
				bStart = j - length + 1;
			}
		}
		previous = current;
	}
	if (size === 0) return 0;
	return (
		size +
		matchingCharacters(a, b, aLow, aStart, bLow, bStart) +
		matchingCharacters(a, b, aStart + size, aHigh, bStart + size, bHigh)
	);
}

/** Similarity of two words from 0 to 1, by their longest shared runs of letters. */
export function similarity(a: string, b: string): number {
	if (a === b) return 1;
	const left = [...a];
	const right = [...b];
	const total = left.length + right.length;
	return (
		(2 * matchingCharacters(left, right, 0, left.length, 0, right.length)) /
		total
	);
}

export function median(values: readonly number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2
		? sorted[middle]
		: (sorted[middle - 1] + sorted[middle]) / 2;
}
