import type { LyricLine, TTMLLyric } from "$/types/ttml";
import { detectTimingLevel, isUsable } from "./lyric-words";

/** Which lines get new times. The others only help to find them in the song. */
export const LINE_SCOPES = [
	"all",
	"all-except-intro",
	"main",
	"main-except-intro",
	"untimed",
	"untimed-main",
	"untimed-main-except-intro",
	"selected",
] as const;

export type LineScope = (typeof LINE_SCOPES)[number];

type Lyrics = Pick<TTMLLyric, "lyricLines" | "sections">;

const introSections = (lyrics: Lyrics) =>
	new Set(
		lyrics.sections
			?.filter(({ category }) => category === "intro")
			.map(({ id }) => id),
	);

const isInIntro = (line: LyricLine, intros: ReadonlySet<string>) =>
	line.sectionId !== undefined && intros.has(line.sectionId);

/** Only a section says where the intro is, so lyrics without one have none. */
export function hasIntro(lyrics: Lyrics): boolean {
	const intros = introSections(lyrics);
	return lyrics.lyricLines.some(
		(line) => isUsable(line) && isInIntro(line, intros),
	);
}

/**
 * The lines a scope stands for, without the ones that can't be timed. A line
 * counts as untimed until every word in it has a time.
 */
export function linesInScope(
	scope: LineScope,
	lyrics: Lyrics,
	selected: ReadonlySet<string>,
): LyricLine[] {
	const usable = lyrics.lyricLines.filter(isUsable);
	if (scope === "selected") return usable.filter(({ id }) => selected.has(id));
	const intros = introSections(lyrics);
	const untimed = scope.startsWith("untimed");
	const main = scope.includes("main");
	const exceptIntro = scope.endsWith("except-intro");
	return usable.filter(
		(line) =>
			!(untimed && detectTimingLevel([line]) === "word") &&
			!(main && line.isBG) &&
			!(exceptIntro && isInIntro(line, intros)),
	);
}
