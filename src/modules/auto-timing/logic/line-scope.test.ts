import { describe, expect, it } from "vitest";
import {
	type LyricLine,
	type LyricSection,
	newLyricLine,
	newLyricWord,
} from "$/types/ttml";
import { hasIntro, type LINE_SCOPES, linesInScope } from "./line-scope";

const line = (id: string, extra: Partial<LyricLine> = {}): LyricLine => ({
	...newLyricLine(),
	id,
	words: [{ ...newLyricWord(), word: id }],
	...extra,
});

const timed = (id: string, extra: Partial<LyricLine> = {}): LyricLine => ({
	...line(id, extra),
	startTime: 1000,
	endTime: 2000,
	words: [{ ...newLyricWord(), word: id, startTime: 1000, endTime: 2000 }],
});

const sections: LyricSection[] = [
	{ id: "i", label: "[Intro]", category: "intro" },
	{ id: "v", label: "[Verse]", category: "verse" },
];
const intro = { sectionId: "i" };
const verse = { sectionId: "v" };
const lyricLines = [
	line("intro", intro),
	line("intro-bg", { ...intro, isBG: true }),
	timed("intro-timed", intro),
	line("verse", verse),
	line("verse-bg", { ...verse, isBG: true }),
	timed("verse-timed", verse),
	timed("verse-timed-bg", { ...verse, isBG: true }),
	line("skipped", { ...verse, ignoreSync: true }),
];
const lyrics = { lyricLines, sections };
const pick = (scope: (typeof LINE_SCOPES)[number], selected: string[] = []) =>
	linesInScope(scope, lyrics, new Set(selected)).map(({ id }) => id);

describe("choosing the lines to time", () => {
	it.each([
		[
			"all",
			[
				"intro",
				"intro-bg",
				"intro-timed",
				"verse",
				"verse-bg",
				"verse-timed",
				"verse-timed-bg",
			],
		],
		[
			"all-except-intro",
			["verse", "verse-bg", "verse-timed", "verse-timed-bg"],
		],
		["main", ["intro", "intro-timed", "verse", "verse-timed"]],
		["main-except-intro", ["verse", "verse-timed"]],
		["untimed", ["intro", "intro-bg", "verse", "verse-bg"]],
		["untimed-main", ["intro", "verse"]],
		["untimed-main-except-intro", ["verse"]],
	] as const)("%s", (scope, expected) => {
		expect(pick(scope)).toEqual(expected);
	});

	it("takes exactly the selected lines, unless they are skipped", () => {
		expect(pick("selected", ["verse-timed", "intro-bg", "skipped"])).toEqual([
			"intro-bg",
			"verse-timed",
		]);
		expect(pick("selected")).toEqual([]);
	});

	it("counts a line as untimed until its words have times", () => {
		const half = timed("half");
		half.words.push({ ...newLyricWord(), word: "more" });
		const lineOnly = line("line-only", { startTime: 1000, endTime: 2000 });
		const found = linesInScope(
			"untimed",
			{ lyricLines: [half, lineOnly, timed("whole")] },
			new Set(),
		);
		expect(found).toEqual([half, lineOnly]);
	});

	it("knows an intro only by its section", () => {
		expect(hasIntro(lyrics)).toBe(true);
		expect(hasIntro({ lyricLines: [line("one")], sections: [] })).toBe(false);
		expect(hasIntro({ lyricLines: [line("one")] })).toBe(false);
	});
});
