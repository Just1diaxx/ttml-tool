import type { WhisperConfig, WhisperGenerationConfig } from "../engine/whisper";

/** `fast` is Whisper small, `accurate` is Whisper large-v3-turbo. */
export type ListeningModel = "fast" | "accurate";

/** Which build of a model a device can run. */
export type ModelBuild = "gpu16" | "gpu" | "cpu";

interface ModelFile {
	name: string;
	bytes: number;
}

export interface ModelFiles {
	/** Pinned to one revision, so a model never changes under a release. */
	base: string;
	encoder: ModelFile;
	decoder: ModelFile;
}

const REPOSITORIES: Record<ListeningModel, string> = {
	fast: "https://huggingface.co/onnx-community/whisper-small_timestamped/resolve/65caa70f294b46e1c33ff820aae6b16d048ab818/",
	accurate:
		"https://huggingface.co/onnx-community/whisper-large-v3-turbo_timestamped/resolve/b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a/",
};

const file = (name: string, bytes: number): ModelFile => ({
	name: `onnx/${name}.onnx`,
	bytes,
});

const BUILDS: Record<
	ListeningModel,
	Record<ModelBuild, Omit<ModelFiles, "base">>
> = {
	fast: {
		gpu16: {
			encoder: file("encoder_model_fp16", 176483570),
			decoder: file("decoder_model_merged_q4f16", 145778021),
		},
		gpu: {
			encoder: file("encoder_model_q4", 66178491),
			decoder: file("decoder_model_merged_q4", 233421212),
		},
		cpu: {
			encoder: file("encoder_model_int8", 92240465),
			decoder: file("decoder_model_merged_int8", 156795750),
		},
	},
	accurate: {
		gpu16: {
			encoder: file("encoder_model_q4f16", 370035242),
			decoder: file("decoder_model_merged_q4f16", 193566135),
		},
		gpu: {
			encoder: file("encoder_model_q4", 425003939),
			decoder: file("decoder_model_merged_q4", 334207912),
		},
		cpu: {
			encoder: file("encoder_model_q4", 425003939),
			decoder: file("decoder_model_merged_q4", 334207912),
		},
	},
};

export const modelFiles = (
	model: ListeningModel,
	build: ModelBuild,
): ModelFiles => ({ base: REPOSITORIES[model], ...BUILDS[model][build] });

export function modelBytes(model: ListeningModel, build: ModelBuild): number {
	const { encoder, decoder } = BUILDS[model][build];
	return encoder.bytes + decoder.bytes;
}

interface GpuNavigator {
	gpu?: {
		requestAdapter(options?: {
			powerPreference?: "high-performance";
		}): Promise<{ features: { has(name: string): boolean } } | null>;
	};
}

/** What this device can run: its graphics card when WebGPU is there, else the CPU. */
export async function pickModelBuild(): Promise<ModelBuild> {
	try {
		const adapter = await (navigator as GpuNavigator).gpu?.requestAdapter({
			powerPreference: "high-performance",
		});
		if (!adapter) return "cpu";
		return adapter.features.has("shader-f16") ? "gpu16" : "gpu";
	} catch {
		return "cpu";
	}
}

/** Kept by the cleanup of leftover website caches (see utils/pwa). */
export const MODEL_CACHE = "auto-timing-models";

/** Cache Storage is missing in some webviews; models then download every time. */
async function openCache(): Promise<Cache | undefined> {
	try {
		return await globalThis.caches?.open(MODEL_CACHE);
	} catch {
		return undefined;
	}
}

export async function isModelDownloaded(
	model: ListeningModel,
	build: ModelBuild,
): Promise<boolean> {
	const cache = await openCache();
	if (!cache) return false;
	const { base, encoder, decoder } = modelFiles(model, build);
	const found = await Promise.all(
		[encoder, decoder].map(({ name }) => cache.match(base + name)),
	);
	return found.every(Boolean);
}

export class ModelDownloadError extends Error {
	constructor(cause: unknown) {
		super(`The model could not be downloaded: ${cause}`);
		this.name = "ModelDownloadError";
	}
}

async function readBytes(
	response: Response,
	expected: number | undefined,
	onBytes: (count: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
	if (!response.ok || !response.body)
		throw new Error(`${response.status} ${response.url}`);
	const reader = response.body.getReader();
	if (expected === undefined) {
		return new Uint8Array(await new Response(streamOf(reader)).arrayBuffer());
	}
	// Written straight to its place, so a big model is in memory only once.
	const bytes = new Uint8Array(expected);
	let at = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (at + value.length > expected) throw new Error("Unexpected file size");
		bytes.set(value, at);
		at += value.length;
		onBytes(value.length);
	}
	if (at !== expected) throw new Error("The download stopped early");
	return bytes;
}

const streamOf = (reader: ReadableStreamDefaultReader<Uint8Array>) =>
	new ReadableStream<Uint8Array>({
		async pull(controller) {
			const { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
	});

async function loadFile(
	url: string,
	expected?: number,
	onBytes: (count: number, stored: boolean) => void = () => {},
): Promise<Uint8Array<ArrayBuffer>> {
	const cache = await openCache();
	const stored = await cache?.match(url);
	if (stored) {
		const bytes = new Uint8Array(await stored.arrayBuffer());
		if (expected === undefined || bytes.length === expected) {
			onBytes(bytes.length, true);
			return bytes;
		}
		await cache?.delete(url);
	}
	try {
		const bytes = await readBytes(await fetch(url), expected, (count) =>
			onBytes(count, false),
		);
		// A full disk only means downloading it again next time.
		await cache?.put(url, new Response(bytes)).catch(() => undefined);
		return bytes;
	} catch (error) {
		throw new ModelDownloadError(error);
	}
}

export interface LoadedModelFiles {
	encoder: Uint8Array<ArrayBuffer>;
	decoder: Uint8Array<ArrayBuffer>;
	config: WhisperConfig;
	generation: WhisperGenerationConfig;
	tokenizer: object;
	tokenizerConfig: object;
}

/** Gets a model from the cache, downloading and reporting what isn't there yet. */
export async function loadModelFiles(
	model: ListeningModel,
	build: ModelBuild,
	onProgress: (loaded: number, total: number) => void,
): Promise<LoadedModelFiles> {
	const { base, encoder, decoder } = modelFiles(model, build);
	const total = encoder.bytes + decoder.bytes;
	let loaded = 0;
	let reported = 0;
	const onBytes = (count: number, stored: boolean) => {
		loaded += count;
		// Reading a stored model is part of getting it ready, not a download.
		if (stored) return;
		if (loaded - reported < 1_000_000 && loaded < total) return;
		reported = loaded;
		onProgress(loaded, total);
	};
	const json = async <T>(name: string): Promise<T> =>
		JSON.parse(new TextDecoder().decode(await loadFile(base + name)));
	const [config, generation, tokenizer, tokenizerConfig] = await Promise.all([
		json<WhisperConfig>("config.json"),
		json<WhisperGenerationConfig>("generation_config.json"),
		json<object>("tokenizer.json"),
		json<object>("tokenizer_config.json"),
	]);
	const encoderBytes = await loadFile(
		base + encoder.name,
		encoder.bytes,
		onBytes,
	);
	const decoderBytes = await loadFile(
		base + decoder.name,
		decoder.bytes,
		onBytes,
	);
	return {
		encoder: encoderBytes,
		decoder: decoderBytes,
		config,
		generation,
		tokenizer,
		tokenizerConfig,
	};
}
