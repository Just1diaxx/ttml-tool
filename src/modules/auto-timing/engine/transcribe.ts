/*
 * The way a song is read window by window, and how word times are cleaned up,
 * follows faster-whisper. MIT License, Copyright (c) 2023 SYSTRAN.
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions: The above copyright
 * notice and this permission notice shall be included in all copies or
 * substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS",
 * WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
 * TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
 * FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
 * TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR
 * THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

import { type Mel, sliceMel } from "./mel";
import { median, normalizeWord } from "./text";
import type { HeardWord } from "./types";
import {
	type EncodedAudio,
	FRAMES_PER_SECOND,
	type Generated,
	type Whisper,
} from "./whisper";

const MEL_PER_SECOND = 100;
const MEL_WINDOW = 3000;
const NO_SPEECH = 0.6;
const MIN_LOG_PROBABILITY = -1;
const MAX_COMPRESSION = 2.4;
/** Tried in turn while the transcript looks wrong. */
const TEMPERATURES = [0, 0.4, 0.8];

const PREPENDED = "\"'“¿([{-";
const APPENDED = "\"'.。,，!！?？:：”)]}、";
const SENTENCE_END = ".。!！?？";

/** Numbers that look random but are the same on every run, so results are too. */
export function seededRandom(seed: number) {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** How well a text packs: one that repeats itself packs far too well. */
async function compressionRatio(text: string): Promise<number> {
	const bytes = new TextEncoder().encode(text);
	if (bytes.length === 0) return 0;
	const packed = new Response(
		new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate")),
	);
	return bytes.length / (await packed.arrayBuffer()).byteLength;
}

interface Segment {
	start: number;
	end: number;
	tokens: number[];
}

/** Cuts a window's transcript where Whisper wrote two timestamps in a row. */
export function splitSegments(
	tokens: readonly number[],
	timestampBegin: number,
	offset: number,
	frames: number,
) {
	const isTime = (token: number | undefined) =>
		token !== undefined && token >= timestampBegin;
	const timeOf = (token: number) =>
		(token - timestampBegin) / FRAMES_PER_SECOND;
	const endsOnOneTime =
		tokens.length >= 2 &&
		!isTime(tokens[tokens.length - 2]) &&
		isTime(tokens[tokens.length - 1]);
	const cuts: number[] = [];
	for (let i = 1; i < tokens.length; i++)
		if (isTime(tokens[i]) && isTime(tokens[i - 1])) cuts.push(i);

	const segments: Segment[] = [];
	let advance = frames;
	if (cuts.length > 0) {
		if (endsOnOneTime) cuts.push(tokens.length);
		let last = 0;
		for (const cut of cuts) {
			const part = tokens.slice(last, cut);
			segments.push({
				start: offset + timeOf(part[0]),
				end: offset + timeOf(part[part.length - 1]),
				tokens: part,
			});
			last = cut;
		}
		// Unfinished words after the last cut are heard again in the next window.
		if (!endsOnOneTime)
			advance = Math.round(timeOf(tokens[last - 1]) * MEL_PER_SECOND);
	} else {
		let length = frames / MEL_PER_SECOND;
		const times = tokens.filter(isTime);
		const lastTime = times[times.length - 1];
		if (lastTime !== undefined && lastTime !== timestampBegin)
			length = timeOf(lastTime);
		segments.push({ start: offset, end: offset + length, tokens: [...tokens] });
	}
	return { segments, advance, endsOnOneTime };
}

interface AlignedWord extends HeardWord {
	size: number;
}

/** Punctuation belongs to the word it's written against. */
export function mergePunctuation(words: AlignedWord[]) {
	let next = words.length - 1;
	for (let i = words.length - 2; i >= 0; i--) {
		const word = words[i];
		if (word.text.startsWith(" ") && PREPENDED.includes(word.text.trim())) {
			words[next].text = word.text + words[next].text;
			words[next].size += word.size;
			word.text = "";
			word.size = 0;
		} else next = i;
	}
	let previous = 0;
	for (let i = 1; i < words.length; i++) {
		const word = words[i];
		if (!words[previous].text.endsWith(" ") && APPENDED.includes(word.text)) {
			words[previous].text += word.text;
			words[previous].size += word.size;
			word.text = "";
			word.size = 0;
		} else previous = i;
	}
}

/** Listens to a spectrogram from start to end, 30 seconds at a time. */
export class Transcriber {
	constructor(private readonly whisper: Whisper) {}

	private async write(
		audio: EncodedAudio,
		prompt: readonly number[],
		temperatures: readonly number[],
		random: () => number,
	): Promise<Generated> {
		const tried: { result: Generated; repeats: boolean }[] = [];
		for (const temperature of temperatures) {
			const result = await this.whisper.generate(
				audio,
				prompt,
				temperature,
				random,
			);
			const text = this.whisper.textOf(
				result.tokens.filter((token) => token < this.whisper.endToken),
			);
			const repeats =
				result.stuck || (await compressionRatio(text.trim())) > MAX_COMPRESSION;
			tried.push({ result, repeats });
			const unlikely = result.averageLogProbability < MIN_LOG_PROBABILITY;
			const silent = result.noSpeechProbability > NO_SPEECH && unlikely;
			if (silent || !(repeats || unlikely)) return result;
		}
		const varied = tried.filter(({ repeats }) => !repeats);
		return (varied.length > 0 ? varied : tried).reduce((a, b) =>
			b.result.averageLogProbability > a.result.averageLogProbability ? b : a,
		).result;
	}

	private async timeSegments(
		segments: Segment[],
		audio: EncodedAudio,
		language: string,
		offset: number,
		frames: number,
		lastSpeech: number,
	): Promise<{ words: HeardWord[]; end: number | null; lastSpeech: number }> {
		const texts = segments.map((segment) =>
			segment.tokens.filter((token) => token < this.whisper.endToken),
		);
		const tokens = texts.flat();
		if (tokens.length === 0) return { words: [], end: null, lastSpeech };
		const { starts } = await this.whisper.align(
			audio,
			language,
			tokens,
			Math.floor(frames / 2),
		);
		let at = 0;
		const aligned = this.whisper
			.splitWords(tokens, language)
			.map((word): AlignedWord => {
				const size = word.tokens.length;
				const start = starts[at];
				at += size;
				return { text: word.text, start, end: starts[at], size };
			});
		const typical = Math.min(
			0.7,
			median(
				aligned
					.map((word) => word.end - word.start)
					.filter((length) => length > 0),
			),
		);
		const longest = typical * 2;
		// Words at the edge of a sentence swallow the pause next to them.
		for (let i = 1; i < aligned.length; i++) {
			const word = aligned[i];
			if (word.end - word.start <= longest) continue;
			if (SENTENCE_END.includes(word.text)) word.end = word.start + longest;
			else if (SENTENCE_END.includes(aligned[i - 1].text))
				word.start = word.end - longest;
		}
		mergePunctuation(aligned);

		const words: HeardWord[] = [];
		let next = 0;
		let end: number | null = null;
		segments.forEach((segment, n) => {
			const own: HeardWord[] = [];
			let saved = 0;
			while (next < aligned.length && saved < texts[n].length) {
				const word = aligned[next++];
				if (word.text)
					own.push({
						text: word.text,
						start: offset + word.start,
						end: offset + word.end,
					});
				saved += word.size;
			}
			if (own.length === 0) return;
			const [first, second] = own;
			const last = own[own.length - 1];
			// The first words after a pause are no longer than two usual ones.
			if (
				first.end - lastSpeech > typical * 4 &&
				(first.end - first.start > longest ||
					(second && second.end - first.start > longest * 2))
			) {
				if (second && second.end - second.start > longest) {
					const edge = Math.max(second.end / 2, second.end - longest);
					first.end = edge;
					second.start = edge;
				}
				first.start = Math.max(0, first.end - longest);
			}
			if (segment.start < first.end && segment.start - 0.5 > first.start)
				first.start = Math.max(0, Math.min(first.end - typical, segment.start));
			if (segment.end > last.start && segment.end + 0.5 < last.end)
				last.end = Math.max(last.start + typical, segment.end);
			lastSpeech = last.end;
			end = last.end;
			words.push(...own);
		});
		return { words, end, lastSpeech };
	}

	async listen(
		mel: Mel,
		language: string,
		{
			hint = "",
			steady = false,
			onProgress = () => {},
		}: {
			/** Lyrics expected here; only the first window gets them. */
			hint?: string;
			/** Takes the likeliest transcript, without trying others. */
			steady?: boolean;
			onProgress?: (progress: number) => void;
		} = {},
	): Promise<HeardWord[]> {
		const { whisper } = this;
		const random = seededRandom(1);
		const start = whisper.startOf(language);
		const hintTokens = hint
			? whisper
					.tokensOf(` ${hint.trim()}`)
					.slice(-(Math.floor(whisper.maxLength / 2) - 1))
			: [];
		const heard: HeardWord[] = [];
		let lastSpeech = 0;
		let seek = 0;
		while (seek < mel.frames) {
			const frames = Math.min(MEL_WINDOW, mel.frames - seek);
			const offset = seek / MEL_PER_SECOND;
			const audio = await whisper.encode(sliceMel(mel, seek, MEL_WINDOW));
			const prompt =
				hintTokens.length > 0 && seek === 0
					? [whisper.previousToken, ...hintTokens, ...start]
					: start;
			const written = await this.write(
				audio,
				prompt,
				steady ? [0] : TEMPERATURES,
				random,
			);
			if (
				written.noSpeechProbability > NO_SPEECH &&
				written.averageLogProbability <= MIN_LOG_PROBABILITY
			) {
				seek += frames;
				continue;
			}
			const { segments, advance, endsOnOneTime } = splitSegments(
				written.tokens,
				whisper.timestampBegin,
				offset,
				frames,
			);
			const timed = await this.timeSegments(
				segments,
				audio,
				language,
				offset,
				frames,
				lastSpeech,
			);
			lastSpeech = timed.lastSpeech;
			heard.push(...timed.words);
			const before = seek;
			seek += advance;
			if (!endsOnOneTime && timed.end !== null && timed.end > offset)
				seek = Math.round(timed.end * MEL_PER_SECOND);
			// Always move on, even when a window ends where it started.
			if (seek <= before) seek = before + frames;
			onProgress(Math.min(1, seek / mel.frames));
		}
		return heard
			.map((word) => ({ ...word, text: word.text.trim() }))
			.filter((word) => normalizeWord(word.text) !== "");
	}

	/** The language of a song, from up to four windows of it. */
	async detectLanguage(mel: Mel): Promise<string> {
		const votes = new Map<string, number[]>();
		for (let k = 0; k < 4 && k * MEL_WINDOW < mel.frames; k++) {
			const audio = await this.whisper.encode(
				sliceMel(mel, k * MEL_WINDOW, MEL_WINDOW),
			);
			const [[language, probability]] =
				await this.whisper.detectLanguage(audio);
			if (probability > 0.5) return language;
			votes.set(language, [...(votes.get(language) ?? []), probability]);
		}
		const ranked = [...votes].sort(
			([, a], [, b]) => b.length - a.length || Math.max(...b) - Math.max(...a),
		);
		return ranked[0]?.[0] ?? "en";
	}
}
