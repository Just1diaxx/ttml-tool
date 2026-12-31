import { describe, expect, it, vi } from "vitest";
import { joinRows, tagBrackets, timeSong } from "./time-song";
import {
	type HeardWord,
	LyricsNotHeardError,
	type SongListener,
	type TimedLine,
} from "./types";

const SONG = [
	"walking down the empty road",
	"nobody else is around",
	"singing every single word",
	"until the morning light",
	"carry me over the hills",
	"never let the music stop",
	"remember all those summers",
	"dancing under yellow lamps",
	"somewhere far beyond tomorrow",
	"waiting patiently for sunrise",
];

/** Ten lines, one every 5 seconds, with a word every half second. */
const sungAt = (line: number, word: number) => 2 + line * 5 + word * 0.5;

const makeLine = (text: string, source: number): TimedLine => ({
	row: source,
	source,
	backing: false,
	start: 0,
	end: 0,
	words: text.split(" ").map((word) => ({ text: word, start: 0, end: 0 })),
});

const makeLines = () => SONG.map(makeLine);

const timedLines = (delay = 0, stretch = 1) =>
	makeLines().map((line, n) => {
		line.words.forEach((word, k) => {
			word.start = sungAt(n, k) * stretch + delay;
			word.end = word.start + 0.5 * stretch;
		});
		line.start = line.words[0].start;
		line.end = line.words[line.words.length - 1].end;
		return line;
	});

const everythingHeard = (): HeardWord[] =>
	timedLines()
		.flatMap((line) => line.words)
		.map(({ text, start, end }) => ({ text, start, end }));

function listenerFor(
	heard: HeardWord[],
	overrides: Partial<SongListener> = {},
): SongListener {
	return {
		language: "en",
		duration: 55,
		spectrogram: () => null,
		voice: () => null,
		heard: async () => heard,
		again: async (start, end) =>
			heard.filter((word) => word.start >= start && word.start < end),
		force: async () => null,
		...overrides,
	};
}

const startsOf = (lines: TimedLine[]) =>
	lines.map((line) => line.words.map((word) => word.start));
const expectSung = (lines: TimedLine[]) =>
	lines.forEach((line, n) => {
		line.words.forEach((word, k) => {
			expect(Math.abs(word.start - sungAt(n, k))).toBeLessThan(0.2);
		});
	});

describe("timing plain lyrics", () => {
	it("times every word where it was heard", async () => {
		const lines = makeLines();
		const result = await timeSong(
			"plain",
			lines,
			listenerFor(everythingHeard()),
		);
		expect(result.outcome).toBe("timed");
		expect(result.unsure).toEqual([]);
		expectSung(lines);
		for (const line of lines)
			for (const word of line.words)
				expect(word.end).toBeGreaterThan(word.start);
	});

	it("aligns the words between heard ones, inside what was heard around them", async () => {
		const heard = everythingHeard().filter((word) => word.text !== "single");
		const force = vi.fn<SongListener["force"]>(async (words, start) =>
			words.map((_, i) => [start + 0.15 + i * 0.5, start + 0.65 + i * 0.5]),
		);
		const lines = makeLines();
		await timeSong("plain", lines, listenerFor(heard, { force }));
		expect(force.mock.calls[0][0]).toEqual([
			"singing",
			"every",
			"single",
			"word",
			"until",
		]);
		expect(lines[2].words[2].start).toBeCloseTo(sungAt(2, 2));
	});

	it("names the lines it couldn't hear and listens to them again", async () => {
		const missing = new Set(SONG[4].split(" "));
		const heard = everythingHeard().filter(
			(word) =>
				!(missing.has(word.text) && word.start >= 22 && word.start < 25),
		);
		const again = vi.fn<SongListener["again"]>(async () => []);
		const lines = makeLines();
		const result = await timeSong(
			"plain",
			lines,
			listenerFor(heard, { again }),
		);
		expect(result.unsure).toEqual([4]);
		expect(again.mock.calls.some(([, , hint]) => hint === "")).toBe(true);
		// Still in order, between its neighbours.
		const starts = startsOf(lines).flat();
		expect(starts).toEqual([...starts].sort((a, b) => a - b));
	});

	it("refuses lyrics of another song", async () => {
		const other = "completely different words from somebody else entirely"
			.split(" ")
			.map((text, i) => ({ text, start: i, end: i + 1 }));
		await expect(
			timeSong("plain", makeLines(), listenerFor(other)),
		).rejects.toBeInstanceOf(LyricsNotHeardError);
	});

	it("times a background line in the pause after its line, without moving the main words", async () => {
		const lines = makeLines();
		lines.splice(1, 0, {
			...makeLine("(ooh yeah)", SONG.length),
			row: 0,
			backing: true,
		});
		await timeSong("plain", lines, listenerFor(everythingHeard()));
		const background = lines[1];
		expect(background.start).toBeGreaterThanOrEqual(lines[0].words[4].start);
		expect(background.end).toBeLessThanOrEqual(lines[2].start);
		expect(lines[2].start).toBeCloseTo(sungAt(1, 0), 1);
	});
});

describe("timing only some lines", () => {
	it("listens closely only to those", async () => {
		const lines = timedLines();
		for (const line of lines) if (line.source !== 3) line.context = true;
		const force = vi.fn<SongListener["force"]>(async () => null);
		await timeSong("line", lines, listenerFor(everythingHeard(), { force }));
		expect(force).toHaveBeenCalledOnce();
		expect(force.mock.calls[0][0]).toEqual(SONG[3].split(" "));
	});

	it("names only those as unsure, also a background line on its own", async () => {
		const missing = new Set([...SONG[4].split(" "), ...SONG[7].split(" ")]);
		const heard = everythingHeard().filter((word) => !missing.has(word.text));
		const lines = makeLines();
		for (const line of lines) line.context = true;
		lines.splice(5, 0, {
			...makeLine("(ooh yeah)", SONG.length),
			row: 4,
			backing: true,
		});
		const result = await timeSong("plain", lines, listenerFor(heard));
		expect(result.unsure).toEqual([SONG.length]);
	});
});

describe("timing syllables", () => {
	it("listens for them only in lines that are split", async () => {
		const lines = makeLines();
		lines[2].words[1].parts = ["ev", "ery"];
		const force = vi.fn<SongListener["force"]>(async (words, start) =>
			words.map((_, i) => [start + i, start + i + 1]),
		);
		await timeSong("plain", lines, listenerFor(everythingHeard(), { force }));
		expect(force).toHaveBeenCalledOnce();
		const [words, start, , joined] = force.mock.calls[0];
		expect(words).toEqual(["singing", "ev", "ery", "single", "word"]);
		expect(joined).toEqual([false, false, true, false, false]);
		expect(lines[2].words[1].partStarts).toEqual([start + 1, start + 2]);
		expect(lines[2].words[0].partStarts).toBeUndefined();
	});
});

describe("timing lyrics that already have times", () => {
	it("leaves timings that fit alone", async () => {
		const lines = timedLines(0.05);
		const before = startsOf(lines);
		const result = await timeSong(
			"word",
			lines,
			listenerFor(everythingHeard()),
		);
		expect(result).toMatchObject({ outcome: "checked", fit: 1 });
		expect(result.moved).toBeUndefined();
		expect(startsOf(lines)).toEqual(before);
	});

	it("moves timings that are late as a whole", async () => {
		const lines = timedLines(0.8);
		const result = await timeSong(
			"word",
			lines,
			listenerFor(everythingHeard()),
		);
		expect(result.moved).toBeCloseTo(-0.8);
		expectSung(lines);
	});

	it("stretches timings of a faster version", async () => {
		const lines = timedLines(0, 0.96);
		const result = await timeSong(
			"word",
			lines,
			listenerFor(everythingHeard()),
		);
		expect(result.refitted).toBe(true);
		expectSung(lines);
	});

	it("only times the words of timed lines", async () => {
		const lines = timedLines();
		for (const line of lines)
			for (const word of line.words) word.start = word.end = 0;
		const result = await timeSong(
			"line",
			lines,
			listenerFor(everythingHeard()),
		);
		expect(result.outcome).toBe("words-timed");
		expect(lines.map((line) => line.start)).toEqual(
			SONG.map((_, n) => sungAt(n, 0)),
		);
		expectSung(lines);
	});
});

describe("background vocals", () => {
	it("tags bracketed words inside a line, and leaves a bracketed line whole", () => {
		const mixed = makeLine("one (two three) four", 0);
		tagBrackets(mixed);
		expect(mixed.words.map((word) => word.aside)).toEqual([
			undefined,
			"bracket 0",
			"bracket 0",
			undefined,
		]);
		const whole = makeLine("(all of it)", 0);
		tagBrackets(whole);
		expect(whole.words.every((word) => word.aside === undefined)).toBe(true);
		const open = makeLine("one (two three", 0);
		tagBrackets(open);
		expect(open.words.every((word) => word.aside === undefined)).toBe(true);
	});

	it("times two voices on the same words once", () => {
		const [line] = timedLines();
		const twin = { ...line, row: 1, words: line.words.map((w) => ({ ...w })) };
		const { joined, twins } = joinRows([line, twin], true);
		expect(joined).toHaveLength(1);
		expect(twins).toHaveLength(1);
	});
});
