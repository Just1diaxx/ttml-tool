import type { Tokenizer } from "@huggingface/tokenizers";
import type {
	InferenceSession,
	Tensor,
	TensorConstructor,
} from "onnxruntime-web";
import { type Attention, alignTokens } from "./align-tokens";
import type { Mel } from "./mel";
import { isDenseLanguage } from "./text";

/** Encoder frames a second; also how finely timestamps are written. */
export const FRAMES_PER_SECOND = 50;
/** What Whisper listens to at once: 30 seconds. */
export const WINDOW_FRAMES = 1500;

export interface WhisperConfig {
	num_mel_bins: number;
	decoder_layers: number;
	decoder_attention_heads: number;
	d_model: number;
	max_target_positions: number;
}

export interface WhisperGenerationConfig {
	alignment_heads: [layer: number, head: number][];
	decoder_start_token_id: number;
	eos_token_id: number;
	prev_sot_token_id: number;
	no_timestamps_token_id: number;
	lang_to_id: Record<string, number>;
	task_to_id: Record<string, number>;
	suppress_tokens?: number[];
	max_initial_timestamp_index?: number;
}

type FloatData = Float32Array | Uint16Array;

/** One stretch of sound as Whisper understood it. */
export interface EncodedAudio {
	type: "float32" | "float16";
	data: FloatData;
	frames: number;
	width: number;
}

export interface Generated {
	tokens: number[];
	averageLogProbability: number;
	noSpeechProbability: number;
	/** The same few words over and over: Whisper got stuck. */
	stuck: boolean;
}

export interface TokenAlignment {
	/** Seconds each token starts at, plus one more: where the last one ends. */
	starts: number[];
	probabilities: number[];
}

function halfToFloat(half: number): number {
	const sign = half & 0x8000 ? -1 : 1;
	const exponent = (half >> 10) & 0x1f;
	const fraction = half & 0x3ff;
	if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
	if (exponent === 31) return fraction ? Number.NaN : sign * Infinity;
	return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

let halfTable: Float32Array | undefined;
/** Reads float32 and float16 output alike; newer browsers have a real Float16Array. */
function toFloat32(data: Tensor["data"]): Float32Array {
	if (data instanceof Float32Array) return data;
	if (data instanceof Uint16Array) {
		halfTable ??= Float32Array.from({ length: 65536 }, (_, i) =>
			halfToFloat(i),
		);
		const table = halfTable;
		const out = new Float32Array(data.length);
		for (let i = 0; i < data.length; i++) out[i] = table[data[i]];
		return out;
	}
	return Float32Array.from(data as unknown as ArrayLike<number>);
}

function logSumExp(values: Float32Array, from: number, to: number) {
	let top = Number.NEGATIVE_INFINITY;
	for (let i = from; i < to; i++) if (values[i] > top) top = values[i];
	if (top === Number.NEGATIVE_INFINITY) return top;
	let sum = 0;
	for (let i = from; i < to; i++) sum += Math.exp(values[i] - top);
	return top + Math.log(sum);
}

/** Whether the newest tokens are one short phrase repeated many times. */
export function isStuck(tokens: readonly number[]): boolean {
	const span = 96;
	if (tokens.length < span + 4) return false;
	for (let period = 1; period <= 12; period++) {
		let same = true;
		for (let k = 1; k <= span && same; k++)
			same = tokens[tokens.length - k] === tokens[tokens.length - k - period];
		if (same) return true;
	}
	return false;
}

/** Whisper's encoder and decoder, driven step by step. */
export class Whisper {
	readonly bands: number;
	readonly maxLength: number;
	readonly endToken: number;
	readonly previousToken: number;
	readonly timestampBegin: number;
	readonly languages: ReadonlyMap<string, number>;
	private readonly suppressed: Uint32Array;
	private readonly pastType: "float32" | "float16";

	constructor(
		private readonly TensorClass: TensorConstructor,
		private readonly encoder: InferenceSession,
		private readonly decoder: InferenceSession,
		private readonly tokenizer: Tokenizer,
		private readonly config: WhisperConfig,
		private readonly generation: WhisperGenerationConfig,
	) {
		this.bands = config.num_mel_bins;
		this.maxLength = config.max_target_positions;
		this.endToken = generation.eos_token_id;
		this.previousToken = generation.prev_sot_token_id;
		this.timestampBegin = generation.no_timestamps_token_id + 1;
		this.languages = new Map(
			Object.entries(generation.lang_to_id).map(([token, id]) => [
				token.slice(2, -2),
				id,
			]),
		);
		this.suppressed = Uint32Array.from([
			...(generation.suppress_tokens ?? []),
			...this.languages.values(),
			generation.no_timestamps_token_id,
		]);
		const past = decoder.inputMetadata.find((input) =>
			input.name.startsWith("past_key_values"),
		);
		this.pastType =
			past?.isTensor && past.type === "float16" ? "float16" : "float32";
	}

	tokensOf(text: string): number[] {
		return this.tokenizer.encode(text, { add_special_tokens: false }).ids;
	}

	textOf(tokens: number[]): string {
		return this.tokenizer.decode(tokens, {
			skip_special_tokens: false,
			clean_up_tokenization_spaces: false,
		});
	}

	/** What every transcript starts with: "this is a transcription in ...". */
	startOf(language: string): number[] {
		return [
			this.generation.decoder_start_token_id,
			this.languages.get(language) ?? this.languages.get("en") ?? 0,
			this.generation.task_to_id.transcribe,
		];
	}

	async encode(mel: Mel): Promise<EncodedAudio> {
		const meta = this.encoder.inputMetadata[0];
		const input = this.floatTensor(
			meta.isTensor && meta.type === "float16" ? "float16" : "float32",
			mel.data,
			[1, mel.bands, mel.frames],
		);
		const output = await this.encoder.run({
			[this.encoder.inputNames[0]]: input,
		});
		const states = output[this.encoder.outputNames[0]];
		const encoded: EncodedAudio = {
			type: states.type === "float16" ? "float16" : "float32",
			data: (states.data as FloatData).slice() as FloatData,
			frames: states.dims[1],
			width: states.dims[2],
		};
		for (const tensor of Object.values(output)) tensor.dispose();
		return encoded;
	}

	private floatTensor(
		type: "float32" | "float16",
		values: Float32Array,
		dims: number[],
	): Tensor {
		if (type === "float32")
			return new this.TensorClass("float32", values, dims);
		const half = new Uint16Array(values.length);
		const view = new DataView(new ArrayBuffer(4));
		for (let i = 0; i < values.length; i++) {
			view.setFloat32(0, values[i]);
			const bits = view.getUint32(0);
			const sign = (bits >>> 16) & 0x8000;
			const exponent = ((bits >>> 23) & 0xff) - 112;
			if (exponent >= 31) half[i] = sign | 0x7bff;
			else if (exponent > 0)
				half[i] =
					sign | ((exponent << 10) + ((((bits >>> 12) & 0x7ff) + 1) >> 1));
			else half[i] = sign | Math.round(Math.abs(values[i]) * 2 ** 24);
		}
		return new this.TensorClass("float16", half, dims);
	}

	private encodedTensor(audio: EncodedAudio): Tensor {
		const dims = [1, audio.frames, audio.width];
		return audio.type === "float16"
			? new this.TensorClass("float16", audio.data as Uint16Array, dims)
			: new this.TensorClass("float32", audio.data as Float32Array, dims);
	}

	private inputTokens(tokens: readonly number[]): Tensor {
		return new this.TensorClass(
			"int64",
			BigInt64Array.from(tokens, (token) => BigInt(token)),
			[1, tokens.length],
		);
	}

	private emptyPast(): Record<string, Tensor> {
		const heads = this.config.decoder_attention_heads;
		const dims = [1, heads, 0, this.config.d_model / heads];
		const past: Record<string, Tensor> = {};
		for (const name of this.decoder.inputNames)
			if (name.startsWith("past_key_values"))
				past[name] =
					this.pastType === "float16"
						? new this.TensorClass("float16", new Uint16Array(0), dims)
						: new this.TensorClass("float32", new Float32Array(0), dims);
		return past;
	}

	private async firstPass(
		states: Tensor,
		tokens: readonly number[],
		outputs: string[],
	) {
		return this.decoder.run(
			{
				input_ids: this.inputTokens(tokens),
				encoder_hidden_states: states,
				use_cache_branch: new this.TensorClass("bool", [false], [1]),
				...this.emptyPast(),
			},
			outputs,
		);
	}

	/** Probability of each language being sung, most likely first. */
	async detectLanguage(audio: EncodedAudio): Promise<[string, number][]> {
		const states = this.encodedTensor(audio);
		const output = await this.firstPass(
			states,
			[this.generation.decoder_start_token_id],
			["logits"],
		);
		const logits = toFloat32(output.logits.data);
		output.logits.dispose();
		states.dispose();
		const scores = [...this.languages].map(
			([language, id]) => [language, logits[id]] as [string, number],
		);
		const top = Math.max(...scores.map(([, score]) => score));
		const total = scores.reduce(
			(sum, [, score]) => sum + Math.exp(score - top),
			0,
		);
		return scores
			.map(
				([language, score]) =>
					[language, Math.exp(score - top) / total] as [string, number],
			)
			.sort((a, b) => b[1] - a[1]);
	}

	/** Leaves only the tokens Whisper's timestamp rules allow next. */
	private applyRules(logits: Float32Array, written: readonly number[]) {
		const { endToken, timestampBegin } = this;
		const never = Number.NEGATIVE_INFINITY;
		for (const token of this.suppressed) logits[token] = never;
		const last = written[written.length - 1];
		if (written.length === 0) {
			logits.fill(never, 0, timestampBegin);
			const latest = this.generation.max_initial_timestamp_index ?? 50;
			logits.fill(never, timestampBegin + latest + 1);
		} else {
			const lastIsTime = last >= timestampBegin;
			const beforeIsTime =
				written.length < 2 || written[written.length - 2] >= timestampBegin;
			if (lastIsTime) {
				// Timestamps come in pairs, except right before the end.
				if (beforeIsTime) logits.fill(never, timestampBegin);
				else logits.fill(never, 0, endToken);
			}
			// Time doesn't go back.
			const latest = written.filter((token) => token >= timestampBegin).pop();
			if (latest !== undefined)
				logits.fill(
					never,
					timestampBegin,
					lastIsTime && !beforeIsTime ? latest : latest + 1,
				);
		}
		// When any timestamp is likelier than every word, it has to be one.
		let word = never;
		for (let i = 0; i < timestampBegin; i++)
			if (logits[i] > word) word = logits[i];
		if (logSumExp(logits, timestampBegin, logits.length) > word)
			logits.fill(never, 0, timestampBegin);
	}

	async generate(
		audio: EncodedAudio,
		prompt: readonly number[],
		temperature: number,
		random: () => number,
	): Promise<Generated> {
		const states = this.encodedTensor(audio);
		const keep = this.decoder.outputNames.filter(
			(name) => name === "logits" || name.startsWith("present"),
		);
		const selfKeep = keep.filter((name) => !name.includes(".encoder."));
		const result: Generated = {
			tokens: [],
			averageLogProbability: 0,
			noSpeechProbability: 0,
			stuck: false,
		};
		let output = await this.firstPass(states, prompt, keep);
		const past: Record<string, Tensor> = {};
		const remember = () => {
			for (const [name, tensor] of Object.entries(output)) {
				if (!name.startsWith("present")) continue;
				const key = name.replace("present", "past_key_values");
				past[key]?.dispose();
				past[key] = tensor;
			}
		};
		remember();

		let sum = 0;
		const start = prompt.lastIndexOf(this.generation.decoder_start_token_id);
		try {
			while (true) {
				const all = toFloat32(output.logits.data);
				const size = output.logits.dims[2];
				if (result.tokens.length === 0) {
					const row = all.subarray(start * size, (start + 1) * size);
					const silence = this.generation.no_timestamps_token_id - 1;
					result.noSpeechProbability = Math.exp(
						row[silence] - logSumExp(row, 0, size),
					);
				}
				const logits = all.slice(all.length - size);
				output.logits.dispose();
				this.applyRules(logits, result.tokens);
				const total = logSumExp(logits, 0, size);
				const next = pickToken(logits, temperature, random);
				sum += logits[next] - total;
				if (next === this.endToken) break;
				result.tokens.push(next);
				if (isStuck(result.tokens)) {
					result.stuck = true;
					break;
				}
				if (prompt.length + result.tokens.length >= this.maxLength) break;
				output = await this.decoder.run(
					{
						input_ids: this.inputTokens([next]),
						encoder_hidden_states: states,
						use_cache_branch: new this.TensorClass("bool", [true], [1]),
						...past,
					},
					selfKeep,
				);
				remember();
			}
		} finally {
			for (const tensor of Object.values(past)) tensor.dispose();
			states.dispose();
		}
		result.averageLogProbability = sum / (result.tokens.length + 1);
		return result;
	}

	/** When each token of a known text is sung in some audio. */
	async align(
		audio: EncodedAudio,
		language: string,
		text: readonly number[],
		frames: number,
	): Promise<TokenAlignment> {
		const start = this.startOf(language);
		const tokens = [
			...start,
			this.generation.no_timestamps_token_id,
			...text,
			this.endToken,
		];
		const layers = [
			...new Set(this.generation.alignment_heads.map(([layer]) => layer)),
		];
		const states = this.encodedTensor(audio);
		const output = await this.firstPass(states, tokens, [
			"logits",
			...layers.map((layer) => `cross_attentions.${layer}`),
		]);
		const attentions = new Map<number, Attention>(
			layers.map((layer) => {
				const tensor = output[`cross_attentions.${layer}`];
				const [, heads, count, width] = tensor.dims;
				return [
					layer,
					{
						data: toFloat32(tensor.data),
						heads,
						tokens: count,
						frames: width,
					},
				];
			}),
		);
		const logits = toFloat32(output.logits.data);
		const size = output.logits.dims[2];
		for (const tensor of Object.values(output)) tensor.dispose();
		states.dispose();

		const picked = this.generation.alignment_heads.flatMap(([layer, head]) => {
			const attention = attentions.get(layer);
			return attention ? [{ attention, head }] : [];
		});
		// Each row says where the token after it is: the "no timestamps" row holds
		// the first word, and the last word's row holds the end.
		const starts = alignTokens(
			picked,
			start.length,
			text.length + 1,
			Math.min(frames, audio.frames),
		).map((frame) => frame / FRAMES_PER_SECOND);
		const probabilities = text.map((token, i) => {
			const at = (start.length + i) * size;
			const row = logits.subarray(at, at + size);
			return Math.exp(row[token] - logSumExp(row, 0, this.endToken));
		});
		return { starts, probabilities };
	}

	/** Groups tokens into words; characters in languages written without spaces. */
	splitWords(tokens: readonly number[], language: string) {
		const pieces: { text: string; tokens: number[] }[] = [];
		let open: number[] = [];
		for (const token of tokens) {
			open.push(token);
			const text = this.textOf(open);
			// Half a character: the next token has the rest of it.
			if (text.includes("\ufffd") && open.length < 4) continue;
			pieces.push({ text, tokens: open });
			open = [];
		}
		if (open.length > 0) pieces.push({ text: this.textOf(open), tokens: open });
		if (isDenseLanguage(language)) return pieces;
		const words: typeof pieces = [];
		for (const piece of pieces) {
			const last = words[words.length - 1];
			const isPunctuation = /^[!-/:-@[-`{-~]?$/.test(piece.text.trim());
			if (!last || piece.text.startsWith(" ") || isPunctuation)
				words.push(piece);
			else {
				last.text += piece.text;
				last.tokens.push(...piece.tokens);
			}
		}
		return words;
	}

	async release() {
		await Promise.all([this.encoder.release(), this.decoder.release()]);
	}
}

function pickToken(
	logits: Float32Array,
	temperature: number,
	random: () => number,
): number {
	let top = 0;
	for (let i = 1; i < logits.length; i++) if (logits[i] > logits[top]) top = i;
	if (temperature === 0) return top;
	const highest = logits[top];
	let total = 0;
	for (const value of logits)
		total += Math.exp((value - highest) / temperature);
	let left = random() * total;
	for (let i = 0; i < logits.length; i++) {
		left -= Math.exp((logits[i] - highest) / temperature);
		if (left <= 0) return i;
	}
	return top;
}
