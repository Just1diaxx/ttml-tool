import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { lyricLinesAtom } from "$/states/main";
import { hasLyricsToTime } from "./logic/lyric-words";
import type { ListeningModel } from "./logic/models";

export const autoTimingDialogAtom = atom(false);

/** "keep" builds on the timing there is, "all" replaces it. */
export type AutoTimingTask = "keep" | "all";

/**
 * Set while the lines to time are being selected in the editor, with what the
 * dialog was set to, so it reopens the same.
 */
export const autoTimingPickAtom = atom<{
	task: AutoTimingTask;
	language: string;
} | null>(null);

/** There has to be a line with words that isn't skipped when syncing. */
export const canAutoTimeAtom = atom((get) =>
	hasLyricsToTime(get(lyricLinesAtom).lyricLines),
);

export const listeningModelAtom = atomWithStorage<ListeningModel>(
	"autoTimingModel",
	"fast",
);
