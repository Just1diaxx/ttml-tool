import { describe, expect, it } from "vitest";
import type { Mel } from "./mel";
import { findRepeats, shareRepeats } from "./repeats";
import { timeSong } from "./time-song";
import { seededRandom } from "./transcribe";
import type { HeardWord, TimedLine } from "./types";

const VERSE = ["walking down the empty road", "nobody else is around"];
const CHORUS = ["carry me over the hills", "never let the music stop"];
const SECOND = ["somewhere far beyond tomorrow", "waiting there for sunrise"];

/** Six lines of five seconds each: verse, chorus, verse, chorus. */
const DISTANCE = 20;

const makeLine = (
	text: string,
	source: number,
	section?: string,
): TimedLine => ({
	row: source,
	source,
	section,
	backing: false,
	start: 0,
	end: 0,
	words: text.split(" ").map((word) => ({ text: word, start: 0, end: 0 })),
});

const song = (sectioned = true) =>
	[VERSE, CHORUS, SECOND, CHORUS].flatMap((texts, part) =>
		texts.map((text, n) =>
			makeLine(text, part * 2 + n, sectioned ? `part ${part}` : undefined),
		),
	);

const sungAt = (line: number, word: number) => 1 + line * 5 + word * 0.8;

const hear = (lines: readonly TimedLine[]): HeardWord[] =>
	lines.flatMap((line, n) =>
		line.words.map(({ text }, k) => ({
			text,
			start: sungAt(n, k),
			end: sungAt(n, k) + 0.7,
		})),
	);

/** Noise that never repeats, except for the seconds copied to later ones. */
function spectrogram(copies: [from: number, to: number, length: number][]) {
	const bands = 80;
	const frames = 4000;
	const random = seededRandom(7);
	const mel: Mel = {
		bands,
		frames,
		data: Float32Array.from({ length: bands * frames }, random),
	};
	// Sound changes slower than a frame.
	for (let band = 0; band < bands; band++)
		for (let frame = 1; frame < frames; frame++) {
			const at = band * frames + frame;
			mel.data[at] = 0.8 * mel.data[at - 1] + 0.2 * mel.data[at];
		}
	for (const [from, to, length] of copies)
		for (let band = 0; band < bands; band++)
			mel.data.copyWithin(
				band * frames + to * 100,
				band * frames + from * 100,
				band * frames + (from + length) * 100,
			);
	return mel;
}

/** The second chorus is the first one again, and only its first words are heard. */
const MUMBLED = new Set(["over", "the", "hills", "never", "let", "music"]);
const mumbledChorus = (lines: readonly TimedLine[]) =>
	hear(lines).filter((word) => word.start < 30 || !MUMBLED.has(word.text));

const inSecondChorus = (words: readonly HeardWord[]) =>
	words.filter((word) => word.start >= 30).map((word) => word.text);

describe("finding repeats", () => {
	it("pairs the lines sections share, whatever is between them", () => {
		const lines = [
			makeLine(CHORUS[0], 0, "a"),
			makeLine(CHORUS[1], 1, "a"),
			makeLine(CHORUS[0], 2, "b"),
			makeLine("one more time", 3, "b"),
			makeLine(CHORUS[1], 4, "b"),
		];
		expect(findRepeats(lines)).toEqual([
			[
				[0, 2],
				[1, 4],
			],
		]);
	});

	it("finds lines that follow each other again without sections", () => {
		expect(findRepeats(song(false))).toEqual([
			[
				[2, 6],
				[3, 7],
			],
		]);
	});

	it("ignores lines without letters", () => {
		expect(findRepeats([makeLine("...", 0), makeLine("...", 1)])).toEqual([]);
	});
});

describe("sharing what was heard between repeats", () => {
	it.each([
		true,
		false,
	])("takes the words of the clearer chorus (sections: %s)", (sectioned) => {
		const lines = song(sectioned);
		const shared = shareRepeats(
			lines,
			mumbledChorus(lines),
			spectrogram([[10, 10 + DISTANCE, 10]]),
		);
		expect(inSecondChorus(shared)).toEqual(CHORUS.join(" ").split(" "));
		hear(lines).forEach((word, i) => {
			expect(shared[i].text).toBe(word.text);
			expect(shared[i].start).toBeCloseTo(word.start, 1);
		});
	});

	it("works backwards, from a later chorus to an earlier one", () => {
		const lines = song();
		const heard = hear(lines).filter(
			(word) => word.start < 10 || word.start >= 20 || !MUMBLED.has(word.text),
		);
		const shared = shareRepeats(lines, heard, spectrogram([[10, 30, 10]]));
		expect(shared.map((word) => word.text)).toEqual(
			hear(lines).map((word) => word.text),
		);
	});

	it("changes nothing when the chorus is another recording", () => {
		const lines = song();
		const heard = mumbledChorus(lines);
		expect(shareRepeats(lines, heard, spectrogram([]))).toEqual(heard);
		expect(shareRepeats(lines, heard, null)).toEqual(heard);
	});

	it("leaves out a line that was sung differently", () => {
		const lines = song();
		const heard = mumbledChorus(lines);
		// Only the first line of the chorus is the same recording.
		const shared = shareRepeats(lines, heard, spectrogram([[10, 30, 5]]));
		const second = inSecondChorus(shared);
		expect(second.slice(0, 5)).toEqual(CHORUS[0].split(" "));
		expect(second.slice(5)).toEqual(inSecondChorus(heard).slice(2));
	});

	it("doesn't guess when the same sound comes back in several places", () => {
		const lines = song();
		// Nothing of the second chorus was heard, and it would fit twice.
		const heard = hear(lines).filter((word) => word.start < 20);
		const mel = spectrogram([
			[10, 20, 10],
			[10, 30, 10],
		]);
		expect(shareRepeats(lines, heard, mel)).toEqual(heard);
	});

	it("times a chorus nobody could hear, and stops calling it a guess", async () => {
		const lines = song();
		const heard = hear(lines).filter((word) => word.start < 30);
		const result = await timeSong("plain", lines, {
			language: "en",
			duration: 40,
			spectrogram: () => spectrogram([[10, 30, 10]]),
			voice: () => null,
			heard: async () => heard,
			again: async (start, end) =>
				heard.filter((word) => word.start >= start && word.start < end),
			force: async () => null,
		});
		expect(result.unsure).toEqual([]);
		lines.slice(6).forEach((line, n) => {
			line.words.forEach((word, k) => {
				expect(Math.abs(word.start - sungAt(6 + n, k))).toBeLessThan(0.35);
			});
		});
	});
});
