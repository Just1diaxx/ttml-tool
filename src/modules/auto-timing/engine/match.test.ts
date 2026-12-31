import { describe, expect, it } from "vitest";
import { matchExact, matchWords, regroupCharacters } from "./match";
import { normalizeWord, similarity } from "./text";
import type { HeardWord } from "./types";

const heard = (...words: string[]): HeardWord[] =>
	words.map((text, i) => ({ text, start: i, end: i + 1 }));

describe("comparing words", () => {
	it("ignores case, accents and punctuation", () => {
		expect(normalizeWord("Perché,")).toBe("perche");
		expect(normalizeWord("♪ - !")).toBe("");
	});

	it("scores words by their shared runs of letters", () => {
		expect(similarity("water", "water")).toBe(1);
		expect(similarity("abcd", "bcde")).toBeCloseTo(0.75);
		expect(similarity("one", "two")).toBeCloseTo(1 / 3);
	});
});

describe("matchWords", () => {
	it("pairs words in order and passes over what wasn't sung", () => {
		const pairs = matchWords(
			["down", "by", "the", "river"],
			heard("down", "uh", "by", "river"),
		);
		expect([...pairs].sort()).toEqual([
			[0, 0],
			[1, 2],
			[3, 3],
		]);
	});

	it("prefers a run of matches to a lone word before it", () => {
		const pairs = matchWords(
			["love", "me", "do"],
			heard("love", "something", "else", "love", "me", "do"),
		);
		expect(pairs.get(0)).toBe(3);
	});

	it("tells a misheard word from the exact one", () => {
		const words = heard("singing", "loud");
		expect(matchWords(["singin", "loud"], words).size).toBe(2);
		expect([...matchExact(["singin", "loud"], words)]).toEqual([[1, 1]]);
	});
});

describe("regroupCharacters", () => {
	it("joins characters heard one by one into the words of the lyrics", () => {
		const ear: HeardWord[] = [
			{ text: "キ", start: 1, end: 1.2 },
			{ text: "ミ", start: 1.2, end: 1.4 },
			{ text: "の", start: 1.4, end: 1.6 },
			{ text: "作", start: 1.7, end: 1.8 },
			{ text: "名", start: 2, end: 2.2 },
			{ text: "前", start: 2.2, end: 2.4 },
		];
		expect(regroupCharacters(["きみの", "名前"], ear)).toEqual([
			{ text: "きみの", start: 1, end: 1.6 },
			{ text: "作", start: 1.7, end: 1.8 },
			{ text: "名前", start: 2, end: 2.4 },
		]);
	});
});
