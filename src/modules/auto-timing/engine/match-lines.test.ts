import { describe, expect, it } from "vitest";
import { matchLines } from "./match-lines";

const CHORUS = [
	"carry me over the hills tonight".split(" "),
	"never let the music stop again".split(" "),
	"dancing under yellow lamps forever".split(" "),
	"waiting patiently for the sunrise".split(" "),
];
const hear = (lines: string[][], start: number) =>
	lines.flat().map((text, i) => ({
		text,
		start: start + i * 0.4,
		end: start + i * 0.4 + 0.4,
	}));
const matchedLines = (lines: string[][], pairs: Map<number, number>) => {
	let at = 0;
	return lines.map((line) => {
		const first = at;
		at += line.length;
		return line.every((_, k) => pairs.has(first + k));
	});
};

describe("lines that come twice and were heard once", () => {
	const lines = [...CHORUS, ...CHORUS];

	it("were heard the second time when the first had time to go unheard", () => {
		const pairs = matchLines(lines, hear(CHORUS, 20), 29);
		expect(matchedLines(lines, pairs)).toEqual([
			...CHORUS.map(() => false),
			...CHORUS.map(() => true),
		]);
	});

	it("were heard the first time when the time is after it", () => {
		const pairs = matchLines(lines, hear(CHORUS, 1), 29);
		expect(matchedLines(lines, pairs)).toEqual([
			...CHORUS.map(() => true),
			...CHORUS.map(() => false),
		]);
	});

	it("stay as they are when both were heard", () => {
		const heard = [...hear(CHORUS, 1), ...hear(CHORUS, 20)];
		expect(matchLines(lines, heard, 29).size).toBe(heard.length);
	});
});
