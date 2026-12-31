import { computeMel, type Mel, SAMPLE_RATE, sliceMel } from "./mel";
import { isDenseLanguage } from "./text";
import { Transcriber } from "./transcribe";
import type { HeardWord, SongListener } from "./types";
import { VoiceMap } from "./voice";
import {
	type EncodedAudio,
	FRAMES_PER_SECOND,
	type Whisper,
	WINDOW_FRAMES,
} from "./whisper";

const WINDOW_SECONDS = WINDOW_FRAMES / FRAMES_PER_SECOND;
const WINDOW_STEP = WINDOW_SECONDS / 2;

/** Listens to one song with Whisper. `audio` is mono at 16 kHz. */
export class WhisperListener implements SongListener {
	language: string;
	readonly duration: number;
	private readonly transcriber: Transcriber;
	private mel: Mel | null = null;
	private voiceMap: VoiceMap | null = null;
	/** Encoded windows by their start, shared by every alignment inside them. */
	private readonly windows = new Map<number, Promise<EncodedAudio>>();

	constructor(
		private readonly whisper: Whisper,
		private readonly audio: Float32Array,
		language: string | null,
		private readonly onProgress: (progress: number) => void = () => {},
		/** Whether `audio` is the vocals without the music. */
		private readonly vocalsOnly = false,
	) {
		this.language = language ?? "";
		this.duration = audio.length / SAMPLE_RATE;
		this.transcriber = new Transcriber(whisper);
	}

	private melOf(start: number, end: number): Mel {
		return computeMel(
			this.audio.subarray(
				Math.floor(start * SAMPLE_RATE),
				Math.floor(end * SAMPLE_RATE),
			),
			this.whisper.bands,
		);
	}

	spectrogram() {
		return this.mel;
	}

	voice() {
		return this.voiceMap;
	}

	async heard(): Promise<HeardWord[]> {
		const mel = this.melOf(0, this.duration);
		this.mel = mel;
		if (this.vocalsOnly) this.voiceMap = new VoiceMap(mel);
		if (!this.language)
			this.language = await this.transcriber.detectLanguage(mel);
		return this.transcriber.listen(mel, this.language, {
			onProgress: this.onProgress,
		});
	}

	async again(start: number, end: number, hint: string): Promise<HeardWord[]> {
		if (end - start < 0.1) return [];
		const words = await this.transcriber.listen(
			this.melOf(start, end),
			this.language,
			{ hint, steady: true },
		);
		return words.map((word) => ({
			...word,
			start: word.start + start,
			end: word.end + start,
		}));
	}

	/** Encoded sound cut out of 30 second windows that overlap by half. */
	private async encoded(start: number, end: number) {
		const from = Math.max(0, start);
		const step = Math.floor(from / WINDOW_STEP) * WINDOW_STEP;
		const base = end <= step + WINDOW_SECONDS ? step : from;
		let window = this.windows.get(base);
		if (!window) {
			const mel = this.melWithSilence(base);
			window = this.whisper.encode(mel);
			this.windows.set(base, window);
		}
		const { type, data, width } = await window;
		const first = Math.floor((from - base) * FRAMES_PER_SECOND);
		const last = Math.min(
			WINDOW_FRAMES,
			Math.ceil((end - base) * FRAMES_PER_SECOND),
		);
		const cut: EncodedAudio = {
			type,
			data: data.slice(first * width, last * width),
			frames: last - first,
			width,
		};
		return { cut, begin: base + first / FRAMES_PER_SECOND };
	}

	private melWithSilence(start: number): Mel {
		const clip = new Float32Array(WINDOW_SECONDS * SAMPLE_RATE);
		const from = Math.floor(start * SAMPLE_RATE);
		clip.set(this.audio.subarray(from, from + clip.length));
		const mel = computeMel(clip, this.whisper.bands);
		return sliceMel(mel, 0, WINDOW_FRAMES * 2);
	}

	async force(
		words: string[],
		start: number,
		end: number,
		joined: readonly boolean[] = [],
	): Promise<[number, number][] | null> {
		const stop = Math.min(end, this.duration);
		if (stop - start < 0.1) return null;
		const dense = isDenseLanguage(this.language);
		const tokens = words.map((word, i) =>
			this.whisper.tokensOf(dense || joined[i] ? word : ` ${word}`),
		);
		const text = tokens.flat();
		// Whisper reads at most this much at once, with its own marks around it.
		if (text.length === 0 || text.length > this.whisper.maxLength - 8)
			return null;
		const { cut, begin } = await this.encoded(start, stop);
		if (cut.frames < 2) return null;
		const { starts } = await this.whisper.align(
			cut,
			this.language,
			text,
			cut.frames,
		);
		let at = 0;
		return tokens.map((own) => {
			const from = begin + starts[at];
			at += own.length;
			return [from, begin + starts[at]];
		});
	}
}
