import { describe, expect, it } from "vitest";
import type { Mel } from "./mel";
import { timeSong } from "./time-song";
import type { HeardWord, SongListener, TimedLine } from "./types";
import { placeOnVoice, VoiceMap } from "./voice";

/** The vocals of a song: loud where someone sings, else silent. */
function vocals(seconds: number, sung: [start: number, end: number][]): Mel {
	const bands = 80;
	const frames = seconds * 100;
	const data = new Float32Array(bands * frames).fill(-0.5);
	for (const [start, end] of sung)
		for (let band = 0; band < bands; band++)
			data.fill(
				0.8,
				band * frames + Math.round(start * 100),
				band * frames + Math.round(end * 100),
			);
	return { bands, frames, data };
}

describe("where someone sings", () => {
	const voice = new VoiceMap(
		vocals(20, [
			[2, 4],
			[4.05, 6],
			[9, 9.04],
			[10, 18],
		]),
	);

	it("finds the starts, past short gaps and clicks", () => {
		const starts = voice.starts(0, 20);
		expect(starts).toHaveLength(2);
		expect(Math.abs(starts[0] - 2)).toBeLessThan(0.05);
		expect(Math.abs(starts[1] - 10)).toBeLessThan(0.05);
	});

	it("counts the singing between two moments", () => {
		expect(voice.between(0, 1.5)).toBe(0);
		expect(voice.between(3, 5)).toBeCloseTo(2);
		expect(voice.between(5, 3)).toBe(0);
	});
});

describe("placing words nobody could make out", () => {
	const voice = new VoiceMap(
		vocals(20, [
			[3, 3.5],
			[8, 8.5],
			[16, 20],
		]),
	);
	const words = [
		{ text: "yeah", opens: true },
		{ text: "okay", opens: true },
	];

	it("starts lines where singing starts", () => {
		const times = placeOnVoice(words, voice, 0, 15) ?? [];
		expect(times).toHaveLength(2);
		expect(Math.abs(times[0] - 3)).toBeLessThan(0.1);
		expect(Math.abs(times[1] - 8)).toBeLessThan(0.1);
	});

	it("gives up where no one sings", () => {
		expect(placeOnVoice(words, voice, 9, 15)).toBeNull();
		expect(placeOnVoice([], voice, 0, 15)).toBeNull();
	});
});

describe("timing a song with its vocals", () => {
	const makeLine = (text: string, source: number): TimedLine => ({
		row: source,
		source,
		backing: false,
		start: 0,
		end: 0,
		words: text.split(" ").map((word) => ({ text: word, start: 0, end: 0 })),
	});
	const HEARD = ["walking down the empty road", "nobody else is around"];
	const heard: HeardWord[] = HEARD.flatMap((text, n) =>
		text.split(" ").map((word, k) => ({
			text: word,
			start: 20 + n * 5 + k * 0.5,
			end: 20.5 + n * 5 + k * 0.5,
		})),
	);
	const listenerFor = (
		mel: Mel | null,
		words: HeardWord[],
		force: SongListener["force"] = async () => null,
	): SongListener => ({
		language: "en",
		duration: 40,
		spectrogram: () => null,
		voice: () => mel && new VoiceMap(mel),
		heard: async () => words,
		again: async (start, end) =>
			words.filter((word) => word.start >= start && word.start < end),
		force,
	});
	const singing: [number, number][] = [
		[6, 6.5],
		[20, 22.5],
		[25, 27],
	];

	it("puts an intro nobody understood where the voice is", async () => {
		const lines = ["yeah", ...HEARD].map(makeLine);
		const result = await timeSong(
			"plain",
			lines,
			listenerFor(vocals(40, singing), heard),
		);
		expect(Math.abs(lines[0].start - 6)).toBeLessThan(0.1);
		expect(lines[1].start).toBeCloseTo(20, 1);
		// It is still a guess, and says so.
		expect(result.unsure).toEqual([0]);
	});

	it("ignores words heard where no one sings", async () => {
		const lines = ["yeah", ...HEARD].map(makeLine);
		const invented = { text: "yeah", start: 13, end: 13.4 };
		await timeSong(
			"plain",
			lines,
			listenerFor(vocals(40, singing), [invented, ...heard]),
		);
		expect(Math.abs(lines[0].start - 6)).toBeLessThan(0.1);
	});

	it("keeps the last word near its line without the vocals", async () => {
		const lines = HEARD.map(makeLine);
		await timeSong(
			"plain",
			lines,
			listenerFor(null, heard.slice(0, -1), async (words, _, end) =>
				words.map(() => [end - 0.2, end]),
			),
		);
		expect(lines[1].words[3].start).toBeLessThan(30);
	});
});
