import { describe, expect, it } from "vitest";
import { type LyricLine, newLyricLine, newLyricWord } from "$/types/ttml";
import { guessLyricsLanguage } from "./language";
import {
	applyTimedLines,
	detectTimingLevel,
	hasLyricsToTime,
	prepareLyrics,
	splitUnsplitWords,
	sungWords,
} from "./lyric-words";

/** `wa|ter falls`: a space is a word of its own, a bar splits syllables. */
function line(text: string, extra: Partial<LyricLine> = {}): LyricLine {
	return {
		...newLyricLine(),
		words: text
			.split(/(\s+)|\|/)
			.filter(Boolean)
			.map((word) => ({ ...newLyricWord(), word })),
		...extra,
	};
}

function timed(source: LyricLine, start: number, step = 100): LyricLine {
	let at = start;
	const words = source.words.map((word) => {
		if (!word.word.trim()) return word;
		const startTime = at;
		at += step;
		return { ...word, startTime, endTime: at };
	});
	return { ...source, words, startTime: start, endTime: at };
}

const texts = (source: LyricLine) => source.words.map((word) => word.word);
const times = (source: LyricLine) =>
	source.words.map((word) => [word.startTime, word.endTime]);

describe("what the lyrics already carry", () => {
	it("tells word, line and missing timing apart", () => {
		expect(detectTimingLevel([timed(line("one two"), 1000)])).toBe("word");
		expect(
			detectTimingLevel([line("one two", { startTime: 0, endTime: 900 })]),
		).toBe("line");
		expect(
			detectTimingLevel([timed(line("one"), 1000), line("not timed")]),
		).toBe("plain");
	});

	it("reads a line-synced song as line timing, though its one word has times", () => {
		const imported = timed(line("one"), 1000);
		expect(detectTimingLevel([{ ...imported, isLineSynced: true }])).toBe(
			"line",
		);
	});

	it("passes over lines skipped when syncing", () => {
		const skipped = line("credits", { ignoreSync: true });
		expect(detectTimingLevel([timed(line("one"), 0), skipped])).toBe("word");
		expect(hasLyricsToTime([skipped, line(" ")])).toBe(false);
	});
});

describe("finding the sung words", () => {
	it("joins syllables and keeps where words are", () => {
		expect(sungWords("water falls")).toEqual([
			{ text: "water", from: 0 },
			{ text: "falls", from: 6 },
		]);
	});

	it("cuts Japanese into words without losing a character", () => {
		const text = "君の名前は「夢」 baby";
		const words = sungWords(text);
		expect(words.length).toBeGreaterThan(3);
		for (const { text: word, from } of words)
			expect(text.slice(from, from + word.length)).toBe(word);
		expect(words.map((word) => word.text).join("")).toBe(
			text.replace(/\s/g, ""),
		);
	});

	it("gives a line that came as one piece a word for each word", () => {
		const whole = line("x");
		whole.words[0].word = "Hello there, you";
		expect(texts(splitUnsplitWords(whole))).toEqual([
			"Hello",
			" ",
			"there,",
			" ",
			"you",
		]);
		const split = line("wa|ter falls");
		expect(splitUnsplitWords(split)).toBe(split);
	});

	it("shares out a romanization, or leaves the word whole", () => {
		const whole = line("x");
		Object.assign(whole.words[0], { word: "네가 좋아", romanWord: "nega joa" });
		expect(
			splitUnsplitWords(whole).words.map((word) => word.romanWord),
		).toEqual(["nega", "", "joa"]);
		whole.words[0].romanWord = "negajoa";
		expect(splitUnsplitWords(whole)).toBe(whole);
	});
});

describe("writing the times back", () => {
	const run = (
		original: LyricLine[],
		change: (words: { start: number; end: number }[], n: number) => void,
	) => {
		const prepared = prepareLyrics(original, "plain");
		prepared.lines.forEach((item, n) => {
			change(item.words, n);
		});
		return applyTimedLines(original, original, prepared, prepared.lines, false);
	};

	it("shares a word's time among its syllables and leaves spaces untimed", () => {
		const [result] = run([line("wat|er falls")], ([water, falls]) => {
			Object.assign(water, { start: 1, end: 2 });
			Object.assign(falls, { start: 2, end: 2.5 });
		});
		expect(times(result)).toEqual([
			[1000, 1600],
			[1600, 2000],
			[0, 0],
			[2000, 2500],
		]);
		expect([result.startTime, result.endTime]).toEqual([1000, 2500]);
		expect(result.isLineSynced).toBe(false);
	});

	it("meets a syllable halfway to where it was heard, inside its word", () => {
		const syllables = [line("wat|er falls")];
		expect(prepareLyrics(syllables, "plain").lines[0].words).toEqual([
			{ text: "water", start: 0, end: 0, parts: ["wat", "er"] },
			{ text: "falls", start: 0, end: 0 },
		]);
		const startOf = (heard: number) => {
			const [result] = run(syllables, ([water, falls]) => {
				Object.assign(water, { start: 1, end: 2, partStarts: [1, heard] });
				Object.assign(falls, { start: 2, end: 2.5 });
			});
			return result.words[1].startTime;
		};
		// By its letters it starts at 1.6.
		expect(startOf(1.8)).toBe(1700);
		expect(startOf(9)).toBe(1800);
		expect(startOf(0)).toBe(1300);
	});

	it("gives a symbol sung as a syllable the time of a letter", () => {
		const [result] = run([line("R|&|B")], ([word]) => {
			Object.assign(word, { start: 1, end: 1.6 });
		});
		expect(times(result)).toEqual([
			[1000, 1200],
			[1200, 1400],
			[1400, 1600],
		]);
	});

	it("keeps every syllable of a word without any length", () => {
		const [result] = run([line("a|b|c")], ([word]) => {
			Object.assign(word, { start: 1, end: 1 });
		});
		expect(times(result)).toEqual([
			[1000, 1001],
			[1001, 1002],
			[1002, 1003],
		]);
	});

	it("never lets the words of a line overlap", () => {
		const [result] = run([line("one two three")], ([one, two, three]) => {
			Object.assign(one, { start: 1, end: 3 });
			Object.assign(two, { start: 2, end: 2 });
			Object.assign(three, { start: 1.5, end: 4 });
		});
		const sung = result.words.filter((word) => word.word.trim());
		for (const [i, word] of sung.entries()) {
			expect(word.endTime).toBeGreaterThan(word.startTime);
			if (i > 0)
				expect(word.startTime).toBeGreaterThanOrEqual(sung[i - 1].endTime);
		}
	});

	it("puts background lines in the row of the line above", () => {
		const { lines } = prepareLyrics(
			[line("one"), line("(two)", { isBG: true }), line("three")],
			"plain",
		);
		expect(lines.map(({ row, backing }) => [row, backing])).toEqual([
			[0, false],
			[0, true],
			[2, false],
		]);
	});

	it("keeps the lines of an intro of only background apart", () => {
		const background = { isBG: true };
		const { lines } = prepareLyrics(
			[
				line("(one two)", background),
				line("(three)", background),
				line("one two"),
				line("(three)", background),
			],
			"plain",
		);
		expect(lines.map(({ row }) => row)).toEqual([0, 1, 2, 2]);
	});

	it("tells which section a line is in", () => {
		const { lines } = prepareLyrics(
			[line("one two", { sectionId: "chorus" }), line("three")],
			"plain",
		);
		expect(lines.map(({ section }) => section)).toEqual(["chorus", undefined]);
	});

	it("writes only the wanted lines, with the others as context", () => {
		const original = [
			line("one"),
			line("(two)", { isBG: true }),
			timed(line("three"), 5000),
		];
		const wanted = new Set([original[1].id]);
		const prepared = prepareLyrics(original, "plain", wanted);
		expect(prepared.lines.map(({ row, context }) => [row, context])).toEqual([
			[0, true],
			[0, undefined],
			[2, true],
		]);
		for (const item of prepared.lines)
			Object.assign(item.words[0], { start: 1, end: 2 });
		const result = applyTimedLines(
			original,
			original,
			prepared,
			prepared.lines,
			false,
		);
		expect(result[0]).toBe(original[0]);
		expect(result[1].startTime).toBe(1000);
		expect(result[2]).toBe(original[2]);
	});

	it("leaves out context without the times a check needs", () => {
		const original = [
			timed(line("one"), 1000),
			line("two"),
			timed(line("three"), 5000),
		];
		const { lines } = prepareLyrics(
			original,
			"word",
			new Set([original[0].id]),
		);
		expect(lines.map(({ source }) => source)).toEqual([0, 2]);
	});

	it("leaves lines edited or skipped meanwhile alone", () => {
		const original = [
			line("one"),
			line("two"),
			line("x", { ignoreSync: true }),
		];
		const prepared = prepareLyrics(original, "plain");
		for (const item of prepared.lines)
			Object.assign(item.words[0], { start: 1, end: 2 });
		const edited = { ...original[1] };
		const result = applyTimedLines(
			[original[0], edited, original[2]],
			original,
			prepared,
			prepared.lines,
			false,
		);
		expect(result[0].startTime).toBe(1000);
		expect(result[1]).toBe(edited);
		expect(result[2]).toBe(original[2]);
	});

	it("moves checked timings without touching lengths or syllables", () => {
		const original = [timed(line("wa|ter falls"), 1003, 157)];
		const prepared = prepareLyrics(original, "word");
		const [item] = prepared.lines;
		expect(item.words.map(({ start, end }) => [start, end])).toEqual([
			[1.003, 1.317],
			[1.317, 1.474],
		]);
		expect(
			applyTimedLines(original, original, prepared, prepared.lines, true)[0],
		).toBe(original[0]);
		item.start += 0.5;
		item.end += 0.5;
		const [moved] = applyTimedLines(
			original,
			original,
			prepared,
			prepared.lines,
			true,
		);
		expect(times(moved)).toEqual([
			[1503, 1660],
			[1660, 1817],
			[0, 0],
			[1817, 1974],
		]);
	});
});

describe("guessing the language", () => {
	it("goes by the alphabet, then by the words", () => {
		expect(guessLyricsLanguage([line("君の名前")])).toBe("ja");
		expect(guessLyricsLanguage([line("사랑해 baby")])).toBe("ko");
		expect(guessLyricsLanguage([line("我愛你")])).toBe("zh");
		const italian = line(
			"sono qui che ti aspetto ancora una volta sotto la pioggia e non so più che cosa dire di questa notte senza te quando il cielo diventa scuro e tutto quello che ho è soltanto il tuo nome",
		);
		expect(guessLyricsLanguage([italian])).toBe("it");
	});

	it("leaves a few short words to the song", () => {
		expect(guessLyricsLanguage([line("la la oh no")])).toBeUndefined();
	});
});
