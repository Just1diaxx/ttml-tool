import { fitSections, measureOffset, shiftLines } from "./existing-timing";
import {
	listenCloser,
	listenToMissedParts,
	UNSURE_BELOW,
} from "./listen-again";
import { matchExact, regroupCharacters } from "./match";
import { shareRepeats } from "./repeats";
import { isDenseLanguage } from "./text";
import {
	canBeHeard,
	timeEveryWord,
	timeParts,
	timeWordsInLines,
} from "./time-words";
import {
	type HeardWord,
	LyricsNotHeardError,
	type SongListener,
	type TimedLine,
	type TimingLevel,
	type TimingResult,
} from "./types";

/** Below this, existing timings are more precise than the measurement. */
const MIN_OFFSET = 0.15;

/** Right songs measure 0.4 to 0.7, wrong ones under 0.03. */
const MIN_FIT = 0.06;

export type TimingStage = "listening" | "missed" | "closer" | "aligning";

/** Share of the lyrics heard word for word in runs of two or more. */
export function measureFit(
	lines: readonly TimedLine[],
	heard: readonly HeardWord[],
): number {
	const texts = lines
		.flatMap((line) => line.words)
		.filter(canBeHeard)
		.map((word) => word.text);
	const found = matchExact(texts, heard);
	let inRuns = 0;
	for (const [i, j] of found)
		if (found.get(i - 1) === j - 1 || found.get(i + 1) === j + 1) inRuns++;
	return inRuns / Math.max(1, texts.length);
}

/** Marks the words in (parentheses) as background, unless the whole line is. */
export function tagBrackets(line: TimedLine) {
	const count = (text: string, char: string) => text.split(char).length - 1;
	const depthOf = (text: string) =>
		count(text, "(") + count(text, "（") - count(text, ")") - count(text, "）");
	// An unclosed bracket doesn't say where the background ends.
	if (line.words.reduce((sum, word) => sum + depthOf(word.text), 0) !== 0)
		return;
	let depth = 0;
	let run = -1;
	const runs = line.words.map((word) => {
		const opens = /^[(（]/.test(word.text);
		if (opens && depth === 0) run++;
		if (depth === 0 && !opens) return undefined;
		depth = Math.max(0, depth + depthOf(word.text));
		return `bracket ${run}`;
	});
	if (runs.every((name) => name !== undefined)) return;
	line.words.forEach((word, i) => {
		if (runs[i]) word.aside = runs[i];
	});
}

/**
 * Background lines join the line they are sung with, so the main words can be
 * timed first. The words stay the same objects, so their own lines get the
 * times too. `twins` are second voices on the same words at the same time.
 */
export function joinRows(lines: readonly TimedLine[], alreadyTimed: boolean) {
	const rows = new Map<number, TimedLine[]>();
	for (const line of lines) {
		const row = rows.get(line.row) ?? [];
		row.push(line);
		rows.set(line.row, row);
	}
	const groups = [...rows.values()].map((group) => ({
		group,
		base: group.find((line) => !line.backing) ?? group[0],
	}));
	if (alreadyTimed) groups.sort((a, b) => a.base.start - b.base.start);

	const seen = new Map<string, TimedLine>();
	const twins: { line: TimedLine; of: TimedLine }[] = [];
	const joined: TimedLine[] = [];
	for (const { group, base } of groups) {
		if (alreadyTimed) {
			const text = base.words.map((word) => word.text).join(" ");
			const key = `${text.toLowerCase()} ${base.start.toFixed(1)}`;
			const twin = seen.get(key);
			if (twin && group.length === 1) {
				twins.push({ line: base, of: twin });
				continue;
			}
			seen.set(key, base);
			group.sort(
				(a, b) => a.start - b.start || Number(a.backing) - Number(b.backing),
			);
		}
		group.forEach((line, n) => {
			if (line.backing && !base.backing)
				for (const word of line.words) word.aside = `line ${n}`;
		});
		joined.push({ ...base, words: group.flatMap((line) => line.words) });
	}
	return { joined, twins };
}

function fitLinesToWords(lines: readonly TimedLine[]) {
	for (const line of lines) {
		line.start = Math.min(...line.words.map((word) => word.start));
		line.end = Math.max(...line.words.map((word) => word.end));
	}
}

/**
 * Times lyrics against a song. What they already carry decides how: word
 * timings are checked and moved, line timings get their words timed, and plain
 * lyrics are timed from the audio. `lines` are changed in place.
 */
export async function timeSong(
	level: TimingLevel,
	lines: TimedLine[],
	listener: SongListener,
	onProgress: (stage: TimingStage, progress: number) => void = () => {},
): Promise<TimingResult> {
	for (const line of lines) if (!line.backing) tagBrackets(line);
	let heard = await listener.heard();
	const dense = isDenseLanguage(listener.language);
	const texts = lines.flatMap((line) => line.words.map((word) => word.text));
	if (dense) heard = regroupCharacters(texts, heard);

	const fit = measureFit(lines, heard);
	const result: TimingResult = {
		outcome: "checked",
		language: listener.language,
		lines,
		fit,
		unsure: [],
	};
	if (fit < MIN_FIT) throw new LyricsNotHeardError(fit);

	let current = level;
	if (current !== "plain") {
		const { offset, spread, drift } = measureOffset(lines, heard, current);
		if (spread !== null) {
			if (
				Math.abs(drift.slope) * listener.duration > 0.3 &&
				drift.spread < 0.15 &&
				drift.spread < 0.7 * spread
			) {
				shiftLines(lines, drift.base, drift.slope);
				result.refitted = true;
			} else if (spread > 0.5) {
				// Another version of the song: start over, if enough was understood.
				if (matchExact(texts, heard).size >= 0.4 * texts.length)
					current = "plain";
				else result.mismatch = true;
			} else if (Math.abs(offset) >= MIN_OFFSET) {
				shiftLines(lines, offset);
				result.moved = offset;
			}
		}
		if (current !== "plain" && fitSections(lines, heard, current) > 0) {
			const rest = measureOffset(lines, heard, current).offset;
			if (Math.abs(rest) > 0.06) shiftLines(lines, rest);
			result.refitted = true;
		}
	}

	if (current === "line") {
		result.outcome = "words-timed";
		onProgress("aligning", 0);
		const ordered = [...lines].sort((a, b) => a.start - b.start);
		heard = shareRepeats(
			ordered.filter((line) => !line.backing),
			heard,
			listener.spectrogram(),
			true,
		);
		await timeWordsInLines(ordered, listener, heard, (done) =>
			onProgress("aligning", done / lines.length),
		);
	} else if (current === "plain") {
		result.outcome = "timed";
		const { joined, twins } = joinRows(lines, level !== "plain");
		const report = (stage: TimingStage) => (done: number) =>
			onProgress(stage, done / joined.length);
		await timeEveryWord(joined, listener, heard);
		onProgress("missed", 0);
		heard = await listenToMissedParts(
			joined,
			listener,
			heard,
			report("missed"),
		);
		await timeEveryWord(joined, listener, heard);
		onProgress("closer", 0);
		heard = await listenCloser(joined, listener, heard, report("closer"));
		// Last, because moving where the song is cut to listen again also changes
		// what is understood in parts that have nothing to do with a repeat.
		heard = shareRepeats(joined, heard, listener.spectrogram());
		onProgress("aligning", 0);
		const voice = listener.voice();
		// Whisper makes up words where no one sings.
		if (voice)
			heard = heard.filter(
				(word) => voice.between(word.start - 0.1, word.end + 0.1) > 0.05,
			);
		await timeEveryWord(joined, listener, heard, voice);
		for (const { line, of } of twins)
			line.words.forEach((word, i) => {
				word.start = of.words[i].start;
				word.end = of.words[i].end;
			});
		fitLinesToWords(lines);
		result.unsure = joined
			.filter((line) => (line.heard ?? 0) < UNSURE_BELOW)
			// A line can be left alone while the background sung with it is timed.
			.flatMap((line) =>
				line.context
					? lines.filter((own) => own.row === line.row && !own.context)
					: [line],
			)
			.map((line) => line.source);
	}
	if (result.outcome !== "checked") await timeParts(lines, listener);
	return result;
}
