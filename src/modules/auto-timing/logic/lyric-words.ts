import { uid } from "uid";
import type { LyricLine, LyricWord } from "$/types/ttml";
import { letterCount, normalizeWord } from "../engine/text";
import type { TimedLine, TimedWord, TimingLevel } from "../engine/types";

/** Scripts written without spaces, where a line has to be cut into words first. */
const DENSE =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const OPENING = /^[\p{Ps}\p{Pi}"']+$/u;

const isSung = (word: LyricWord) => word.word.trim() !== "";
const isTimed = (item: { startTime: number; endTime: number }) =>
	item.endTime > item.startTime;

interface Span {
	text: string;
	/** Where it starts in the line's text. */
	from: number;
}

/** The part of Intl.Segmenter used here; the compiler's library predates it. */
interface WordSegmenter {
	segment(text: string): Iterable<{ segment: string; isWordLike?: boolean }>;
}
const { Segmenter } = Intl as {
	Segmenter?: new (
		locale: string,
		options: { granularity: "word" },
	) => WordSegmenter;
};
let segmenter: WordSegmenter | undefined;

function cutDenseText(text: string): string[] {
	if (!Segmenter) return [...text];
	segmenter ??= new Segmenter("ja", { granularity: "word" });
	const parts: string[] = [];
	let opening = "";
	for (const { segment, isWordLike } of segmenter.segment(text)) {
		if (isWordLike || parts.length === 0 || opening) {
			// An opening bracket is sung with the word after it, never alone.
			if (!isWordLike && OPENING.test(segment)) {
				opening += segment;
				continue;
			}
			parts.push(opening + segment);
			opening = "";
		} else if (OPENING.test(segment)) opening = segment;
		else parts[parts.length - 1] += segment;
	}
	if (opening) {
		if (parts.length > 0) parts[parts.length - 1] += opening;
		else parts.push(opening);
	}
	return parts;
}

/** The words of a text as they are sung, however the editor has them split. */
export function sungWords(text: string): Span[] {
	const spans: Span[] = [];
	for (const match of text.matchAll(/\S+/g)) {
		if (!DENSE.test(match[0])) {
			spans.push({ text: match[0], from: match.index });
			continue;
		}
		let from = match.index;
		for (const part of cutDenseText(match[0])) {
			spans.push({ text: part, from });
			from += part.length;
		}
	}
	return spans;
}

/**
 * Lines that came in as one piece of text, like the ones from an LRC, get a
 * word for each word. Only the split changes, never the text.
 */
export function splitUnsplitWords(line: LyricLine): LyricLine {
	const single = line.words.filter(isSung).length === 1;
	let changed = false;
	const words = line.words.flatMap((word) => {
		const text = word.word.trim();
		const spaced = /\s/.test(text);
		if (!spaced && !(single && DENSE.test(text))) return [word];
		const pieces = word.word
			.split(/(\s+)/)
			.filter(Boolean)
			.flatMap((piece) =>
				single && DENSE.test(piece) ? cutDenseText(piece) : [piece],
			);
		if (pieces.length < 2) return [word];
		// A romanization is shared out word by word, or the word stays whole.
		const romanized = word.romanWord.trim();
		const sung = pieces.filter((piece) => piece.trim() !== "").length;
		const romanWords = romanized ? romanized.split(/\s+/) : [];
		if (romanized && romanWords.length !== sung) return [word];
		changed = true;
		let next = 0;
		return pieces.map(
			(piece): LyricWord => ({
				...word,
				id: uid(),
				word: piece,
				romanWord: piece.trim() ? (romanWords[next++] ?? "") : "",
				startTime: 0,
				endTime: 0,
			}),
		);
	});
	return changed ? { ...line, words } : line;
}

/** A line with words that isn't skipped when syncing. */
export const isUsable = (line: LyricLine) =>
	!line.ignoreSync && line.words.some(isSung);

/** What the lyrics already carry; anything untimed means starting over. */
export function detectTimingLevel(lines: readonly LyricLine[]): TimingLevel {
	const usable = lines.filter(isUsable);
	if (usable.length === 0) return "plain";
	if (usable.every((line) => carries(line, "word"))) return "word";
	return usable.every((line) => carries(line, "line")) ? "line" : "plain";
}

/** Whether a line has the times that a level builds on. */
function carries(line: LyricLine, level: TimingLevel): boolean {
	if (level === "plain") return true;
	if (level === "line") return isTimed(line);
	return !line.isLineSynced && line.words.filter(isSung).every(isTimed);
}

/** Whether any line or word would lose a time when starting over. */
export const hasAnyTiming = (lines: readonly LyricLine[]) =>
	lines.some(
		(line) => isUsable(line) && (isTimed(line) || line.words.some(isTimed)),
	);

export const hasLyricsToTime = (lines: readonly LyricLine[]) =>
	lines.some(isUsable);

export interface PreparedLyrics {
	/** What the engine times. `source` is an index into `documentLines`. */
	lines: TimedLine[];
	/** The document's lines, with unsplit text cut into words. */
	documentLines: LyricLine[];
}

const lineText = (line: LyricLine) =>
	line.words.map((word) => word.word).join("");

/**
 * Reads the lyrics for the engine. With `wanted`, only the lines with those ids
 * are timed; the others go along as context, if they have what `level` needs.
 */
export function prepareLyrics(
	original: readonly LyricLine[],
	level: TimingLevel,
	wanted?: ReadonlySet<string>,
): PreparedLyrics {
	const documentLines = original.map((line) =>
		isUsable(line) ? splitUnsplitWords(line) : line,
	);
	const lines: TimedLine[] = [];
	let row = -1;
	let mainAbove = false;
	documentLines.forEach((line, source) => {
		if (!isUsable(line)) return;
		// Background lines are sung with the line above them. An intro of nothing
		// else is lines of its own.
		if (!line.isBG) mainAbove = true;
		if (!line.isBG || !mainAbove) row = source;
		const context = wanted !== undefined && !wanted.has(line.id);
		if (context && !carries(line, level)) return;
		const editor = editorSpans(line);
		const words = sungWords(lineText(line)).map((span): TimedWord => {
			const parts = partsOf(span, editor);
			return {
				text: span.text,
				start: 0,
				end: 0,
				...(parts.length > 1 && {
					parts: parts.map(({ from, to }) => span.text.slice(from, to)),
				}),
			};
		});
		const timed: TimedLine = {
			row,
			source,
			section: line.sectionId,
			backing: line.isBG,
			...(context && { context }),
			start: 0,
			end: 0,
			words,
		};
		if (level !== "plain") {
			timed.start = line.startTime / 1000;
			timed.end = line.endTime / 1000;
		}
		if (level === "word") readWordTimes(line, words);
		lines.push(timed);
	});
	return { lines, documentLines };
}

/** Every sung editor word with its place in the line's text. */
function editorSpans(line: LyricLine) {
	let from = 0;
	return line.words.flatMap((word, index) => {
		const start = from + (word.word.length - word.word.trimStart().length);
		from += word.word.length;
		return isSung(word)
			? [{ index, from: start, to: start + word.word.trim().length }]
			: [];
	});
}

/** The syllables the editor has a sung word in, by their place in it. */
function partsOf(span: Span, editor: readonly { from: number; to: number }[]) {
	const { length } = span.text;
	return editor
		.map(({ from, to }) => ({
			from: Math.max(0, from - span.from),
			to: Math.min(length, to - span.from),
		}))
		.filter(({ from, to }) => to > from);
}

function readWordTimes(line: LyricLine, words: TimedWord[]) {
	const editor = editorSpans(line);
	sungWords(lineText(line)).forEach((span, i) => {
		const to = span.from + span.text.length;
		const parts = editor.filter(
			(part) => part.from < to && part.to > span.from,
		);
		if (parts.length === 0) return;
		words[i].start = line.words[parts[0].index].startTime / 1000;
		words[i].end = line.words[parts[parts.length - 1].index].endTime / 1000;
	});
}

/**
 * How far into a word some of its characters reach, by how long they are sung.
 * `symbols` are the ends of its syllables without a letter, like the "&" of
 * "R|&|B", which are as long as a letter.
 */
function shareOf(
	text: string,
	characters: number,
	symbols: readonly number[],
): number {
	if (characters <= 0) return 0;
	if (characters >= text.length) return 1;
	const length = (to: number) =>
		letterCount(text.slice(0, to)) + symbols.filter((end) => end <= to).length;
	const total = length(text.length);
	return total > 0 ? length(characters) / total : characters / text.length;
}

/** Writes sung word times to the editor's words, which may be syllables of them. */
function writeWordTimes(
	line: LyricLine,
	words: readonly TimedWord[],
): LyricLine {
	const text = lineText(line);
	const spans = sungWords(text);
	const editor = editorSpans(line);
	const symbols = editor
		.filter(({ from, to }) => letterCount(text.slice(from, to)) === 0)
		.map(({ to }) => to);
	const timeAt = (position: number, edge: "start" | "end") => {
		// A position between two words belongs to the end of one and the start of
		// the next.
		const index =
			edge === "start"
				? spans.filter((span) => span.from <= position).length - 1
				: spans.findIndex((span) => span.from + span.text.length >= position);
		const word = words[index];
		const { text: sung, from } = spans[index];
		const share = shareOf(
			sung,
			position - from,
			symbols.flatMap((end) =>
				end > from && end <= from + sung.length ? [end - from] : [],
			),
		);
		const byLength = word.start + (word.end - word.start) * share;
		// Neither how long a syllable is written nor where it was heard is right
		// every time: between the two is closer than either.
		const part = partsOf(spans[index], editor).findIndex(
			(own) => own.from === position - from,
		);
		const heard = part > 0 ? word.partStarts?.[part] : undefined;
		if (heard === undefined) return Math.round(byLength * 1000);
		const inWord = Math.min(word.end, Math.max(word.start, heard));
		return Math.round(((byLength + inWord) / 2) * 1000);
	};
	const times = new Map<number, { startTime: number; endTime: number }>();
	let previous: { startTime: number; endTime: number } | undefined;
	for (const { index, from, to } of editor) {
		// Every word keeps some length, however short the time for all of them.
		const startTime = Math.max(
			timeAt(from, "start"),
			previous ? previous.startTime + 1 : 0,
		);
		const time = {
			startTime,
			endTime: Math.max(startTime + 1, timeAt(to, "end")),
		};
		// Words of one line never overlap.
		if (previous && previous.endTime > startTime) previous.endTime = startTime;
		times.set(index, time);
		previous = time;
	}
	const all = [...times.values()];
	return {
		...line,
		isLineSynced: false,
		startTime: all[0].startTime,
		endTime: all[all.length - 1].endTime,
		// The space between two words is a word of its own, and has no time.
		words: line.words.map((word, index) => ({
			...word,
			...(times.get(index) ?? { startTime: 0, endTime: 0 }),
		})),
	};
}

/** Moves a line's times. Its words keep their lengths, or stretch with the line. */
function moveLine(line: LyricLine, timed: TimedLine): LyricLine {
	const start = Math.round(timed.start * 1000);
	const length = line.endTime - line.startTime;
	const newLength = Math.round(timed.end * 1000) - start;
	// Rounding alone is no reason to touch the length of a word.
	const stretch =
		length > 0 && Math.abs(newLength - length) > 1 ? newLength / length : 1;
	if (start === line.startTime && stretch === 1) return line;
	const moved = (time: number) =>
		Math.max(0, start + Math.round((time - line.startTime) * stretch));
	const move = <T extends { startTime: number; endTime: number }>(
		item: T,
	): T =>
		isTimed(item)
			? {
					...item,
					startTime: moved(item.startTime),
					endTime: moved(item.endTime),
				}
			: item;
	return { ...move(line), words: line.words.map(move) };
}

/**
 * The document's lines with the times the engine found. `current` is the
 * document now: a line edited since `original` was read keeps its own state.
 */
export function applyTimedLines(
	current: readonly LyricLine[],
	original: readonly LyricLine[],
	prepared: PreparedLyrics,
	timed: readonly TimedLine[],
	keepsWords: boolean,
): LyricLine[] {
	const results = new Map<LyricLine, LyricLine>();
	for (const line of timed) {
		if (line.context) continue;
		const source = original[line.source];
		const split = prepared.documentLines[line.source];
		results.set(
			source,
			keepsWords ? moveLine(source, line) : writeWordTimes(split, line.words),
		);
	}
	return current.map((line) => results.get(line) ?? line);
}

export const hasLetters = (line: LyricLine) =>
	normalizeWord(lineText(line)) !== "";
