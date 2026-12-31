import { describe, expect, it } from "vitest";
import { alignTokens, warp } from "./align-tokens";
import { computeMel, SAMPLE_RATE, sliceMel } from "./mel";
import { mergePunctuation, seededRandom, splitSegments } from "./transcribe";
import { isStuck } from "./whisper";

const tone = (hertz: number, seconds: number) =>
	Float32Array.from({ length: SAMPLE_RATE * seconds }, (_, i) =>
		Math.sin((2 * Math.PI * hertz * i) / SAMPLE_RATE),
	);

describe("spectrogram", () => {
	const loudestBand = (hertz: number) => {
		const mel = computeMel(tone(hertz, 1), 80);
		const levels = Array.from(
			{ length: 80 },
			(_, band) => mel.data[band * mel.frames + 50],
		);
		return levels.indexOf(Math.max(...levels));
	};

	it("has a hundred frames a second and puts higher tones in higher bands", () => {
		expect(computeMel(tone(440, 2), 80).frames).toBe(200);
		expect(loudestBand(440)).toBeLessThan(loudestBand(1000));
		expect(loudestBand(1000)).toBeLessThan(loudestBand(4000));
	});

	it("matches a plain Fourier sum", () => {
		// 1000 Hz sits exactly on bin 25, so a Hann window leaves a quarter of
		// the window's length squared: (400 / 4) ** 2 = 10000.
		const mel = computeMel(tone(1000, 1), 80);
		const levels = Array.from(
			{ length: 80 },
			(_, band) => mel.data[band * mel.frames + 50] * 4 - 4,
		);
		const power = 10 ** Math.max(...levels);
		// Filters have a height of 2 / width; the ones near 1 kHz are ~70 Hz apart.
		expect(power).toBeGreaterThan(100);
		expect(power).toBeLessThan(400);
	});

	it("fills up a slice past the end with silence", () => {
		const slice = sliceMel(computeMel(tone(440, 1), 80), 90, 30);
		expect(slice.frames).toBe(30);
		expect([...slice.data.subarray(10, 30)].every((v) => v === 0)).toBe(true);
	});
});

describe("aligning tokens", () => {
	it("walks the cheapest path", () => {
		const cost = Float32Array.from([0, 0, 9, 9, 9, 9, 0, 9, 9, 9, 9, 0]);
		expect(warp(cost, 3, 4)).toEqual([0, 2, 3]);
	});

	it("starts each token where its head looks", () => {
		const frames = 30;
		const data = new Float32Array(3 * frames);
		// Token 0 looks at frames 0 to 9, token 1 at 10 to 19, token 2 at the rest.
		for (let i = 0; i < 3; i++)
			data.fill(1, i * frames + i * 10, i * frames + (i + 1) * 10);
		const starts = alignTokens(
			[{ attention: { data, heads: 1, tokens: 3, frames }, head: 0 }],
			0,
			3,
			frames,
		);
		expect(starts).toEqual([0, 10, 20]);
	});
});

describe("reading transcripts", () => {
	const T = 1000;

	it("cuts between paired timestamps and hears unfinished words again", () => {
		const { segments, advance } = splitSegments(
			[T, 1, 2, T + 100, T + 150, 3, T + 200, T + 200, 4],
			T,
			30,
			3000,
		);
		expect(segments.map(({ start, end }) => [start, end])).toEqual([
			[30, 32],
			[33, 34],
		]);
		expect(advance).toBe(400);
	});

	it("moves a whole window on when it ends on one timestamp", () => {
		const { segments, advance } = splitSegments(
			[T, 1, T + 100, T + 150, 2, T + 200],
			T,
			0,
			3000,
		);
		expect(segments).toHaveLength(2);
		expect(advance).toBe(3000);
	});

	it("joins punctuation to the word it's written against", () => {
		const words = [' "', "Hey", ",", " you"].map((text) => ({
			text,
			start: 0,
			end: 1,
			size: 1,
		}));
		mergePunctuation(words);
		expect(words.map((word) => word.text)).toEqual(["", ' "Hey,', "", " you"]);
	});

	it("notices a transcript that got stuck", () => {
		const loop = Array.from({ length: 120 }, (_, i) => i % 5);
		expect(isStuck(loop)).toBe(true);
		expect(isStuck(loop.slice(0, 60))).toBe(false);
		expect(isStuck(Array.from({ length: 120 }, (_, i) => i))).toBe(false);
	});

	it("draws the same numbers on every run", () => {
		const [a, b] = [seededRandom(1), seededRandom(1)];
		expect([a(), a(), a()]).toEqual([b(), b(), b()]);
	});
});
