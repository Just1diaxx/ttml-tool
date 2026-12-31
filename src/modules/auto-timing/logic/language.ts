import { franc } from "franc-min";
import type { LyricLine } from "$/types/ttml";

/** Alphabets that name their language. Kana goes before the Han it's mixed with. */
const SCRIPTS: [language: string, pattern: RegExp][] = [
	["ja", /[\p{Script=Hiragana}\p{Script=Katakana}]/gu],
	["ko", /\p{Script=Hangul}/gu],
	["th", /\p{Script=Thai}/gu],
	["el", /\p{Script=Greek}/gu],
	["he", /\p{Script=Hebrew}/gu],
	["zh", /\p{Script=Han}/gu],
];

const FROM_FRANC: Record<string, string> = {
	eng: "en",
	spa: "es",
	por: "pt",
	fra: "fr",
	deu: "de",
	ita: "it",
	nld: "nl",
	pol: "pl",
	ron: "ro",
	tur: "tr",
	swe: "sv",
	ces: "cs",
	hun: "hu",
	ind: "id",
	vie: "vi",
	rus: "ru",
	ukr: "uk",
	arb: "ar",
	hin: "hi",
	tgl: "tl",
};

const count = (text: string, pattern: RegExp) =>
	text.match(pattern)?.length ?? 0;

/**
 * The language the lyrics are written in, when their alphabet or words say so
 * clearly: that is surer than guessing it from the singing. Otherwise undefined,
 * and it's detected from the song.
 */
export function guessLyricsLanguage(
	lines: readonly LyricLine[],
): string | undefined {
	const text = lines
		.filter((line) => !line.ignoreSync)
		.map((line) => line.words.map((word) => word.word).join(""))
		.join("\n");
	const letters = count(text, /\p{L}/gu);
	if (letters === 0) return undefined;
	for (const [language, pattern] of SCRIPTS)
		if (count(text, pattern) >= 0.15 * letters) return language;
	// A few short lines aren't enough to tell Spanish from Portuguese.
	return letters >= 120 ? FROM_FRANC[franc(text)] : undefined;
}

/** What Whisper understands best, offered when the guess is wrong. */
export const SONG_LANGUAGES = [
	"ar",
	"bg",
	"ca",
	"cs",
	"cy",
	"da",
	"de",
	"el",
	"en",
	"es",
	"et",
	"fa",
	"fi",
	"fr",
	"gl",
	"he",
	"hi",
	"hr",
	"hu",
	"id",
	"is",
	"it",
	"ja",
	"ko",
	"la",
	"lt",
	"lv",
	"mk",
	"ms",
	"nl",
	"no",
	"pl",
	"pt",
	"ro",
	"ru",
	"sk",
	"sl",
	"sq",
	"sr",
	"sv",
	"sw",
	"ta",
	"te",
	"th",
	"tl",
	"tr",
	"uk",
	"ur",
	"vi",
	"zh",
] as const;
