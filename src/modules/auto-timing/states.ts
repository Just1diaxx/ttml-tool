import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { lyricLinesAtom } from "$/states/main";
import { hasLyricsToTime } from "./logic/lyric-words";
import type { ListeningModel } from "./logic/models";

export const autoTimingDialogAtom = atom(false);

/** There has to be a line with words that isn't skipped when syncing. */
export const canAutoTimeAtom = atom((get) =>
	hasLyricsToTime(get(lyricLinesAtom).lyricLines),
);

export const listeningModelAtom = atomWithStorage<ListeningModel>(
	"autoTimingModel",
	"fast",
);
