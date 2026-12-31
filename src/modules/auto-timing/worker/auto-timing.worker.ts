import { Tokenizer } from "@huggingface/tokenizers";
import runtimeUrl from "onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url";
import * as ort from "onnxruntime-web/webgpu";
import { timeSong } from "../engine/time-song";
import { LyricsNotHeardError } from "../engine/types";
import { Whisper } from "../engine/whisper";
import { WhisperListener } from "../engine/whisper-listener";
import { loadModelFiles, ModelDownloadError } from "../logic/models";
import type {
	AutoTimingFailure,
	AutoTimingRequest,
	AutoTimingResponse,
} from "./protocol";
import ThreadCheckWorker from "./thread-check.worker.ts?worker";

const post = (message: AutoTimingResponse) => self.postMessage(message);

/**
 * The runtime ships with the app, packed: unpacked it is larger than the
 * website's host accepts for one file.
 */
async function unpackRuntime(url: string): Promise<ArrayBuffer> {
	const response = await fetch(url);
	if (!response.ok || !response.body)
		throw new Error(`${response.status} ${url}`);
	return new Response(
		response.body.pipeThrough(new DecompressionStream("gzip")),
	).arrayBuffer();
}

/**
 * Whether this worker can start others. The runtime waits forever for threads
 * that fail to start, as they do in some embedded browsers.
 */
function canStartThreads(): Promise<boolean> {
	if (!self.crossOriginIsolated) return Promise.resolve(false);
	return new Promise((resolve) => {
		const worker = new ThreadCheckWorker();
		const finish = (started: boolean) => {
			clearTimeout(timeout);
			worker.terminate();
			resolve(started);
		};
		const timeout = setTimeout(() => finish(false), 10_000);
		worker.onmessage = () => finish(true);
		worker.onerror = () => finish(false);
	});
}

async function createWhisper(request: AutoTimingRequest): Promise<Whisper> {
	const files = await loadModelFiles(
		request.model,
		request.build,
		(loaded, total) =>
			post({
				type: "progress",
				stage: "downloading",
				progress: loaded / total,
				loaded,
				total,
			}),
	);
	post({ type: "progress", stage: "loading", progress: 0 });
	ort.env.wasm.wasmPaths = {
		mjs: new URL(runtimeUrl, self.location.href).href,
	};
	ort.env.wasm.wasmBinary = await unpackRuntime(request.runtimeUrl);
	// Leaves a core or two for the page.
	ort.env.wasm.numThreads = (await canStartThreads())
		? Math.min(8, Math.max(1, navigator.hardwareConcurrency - 2))
		: 1;
	ort.env.logLevel = "error";
	const gpu = request.build !== "cpu";
	const executionProviders = [gpu ? "webgpu" : "wasm"];
	const encoder = await ort.InferenceSession.create(files.encoder, {
		executionProviders,
	});
	const decoder = await ort.InferenceSession.create(files.decoder, {
		executionProviders,
		// What the decoder remembers stays on the graphics card between words.
		preferredOutputLocation: gpu
			? Object.fromEntries(
					Array.from({ length: files.config.decoder_layers }, (_, layer) =>
						["decoder", "encoder"].flatMap((part) =>
							["key", "value"].map((kind) => [
								`present.${layer}.${part}.${kind}`,
								"gpu-buffer" as const,
							]),
						),
					).flat(),
				)
			: undefined,
	});
	return new Whisper(
		ort.Tensor,
		encoder,
		decoder,
		new Tokenizer(files.tokenizer, files.tokenizerConfig),
		files.config,
		files.generation,
	);
}

async function run(request: AutoTimingRequest) {
	let listening = false;
	try {
		const whisper = await createWhisper(request);
		post({ type: "progress", stage: "listening", progress: 0 });
		const listener = new WhisperListener(
			whisper,
			request.audio,
			request.language,
			(progress) => {
				listening = true;
				post({ type: "progress", stage: "listening", progress });
			},
			request.vocalsOnly,
		);
		const result = await timeSong(
			request.level,
			request.lines,
			listener,
			(stage, progress) => post({ type: "progress", stage, progress }),
		);
		post({ type: "done", result });
	} catch (error) {
		console.error("[Auto-timing]", error);
		let reason: AutoTimingFailure = "other";
		if (error instanceof LyricsNotHeardError) reason = "not-heard";
		else if (error instanceof ModelDownloadError) reason = "download";
		else if (request.build !== "cpu" && !listening) reason = "gpu";
		post({
			type: "failed",
			reason,
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

self.onmessage = (event: MessageEvent<AutoTimingRequest>) => {
	void run(event.data);
};
