import type { TimingResult } from "../engine/types";
import AutoTimingWorker from "./auto-timing.worker.ts?worker";
import type {
	AutoTimingFailure,
	AutoTimingProgress,
	AutoTimingRequest,
	AutoTimingResponse,
} from "./protocol";

const RUNTIME_PATH = `${import.meta.env.BASE_URL}onnx-runtime/runtime.wasm.gz`;

export class AutoTimingError extends Error {
	constructor(
		readonly reason: AutoTimingFailure,
		message: string,
	) {
		super(message);
		this.name = "AutoTimingError";
	}
}

/**
 * Times lyrics in a worker of their own, which ends with them: that frees the
 * model's memory, and stops it at once when `signal` aborts.
 */
export function runAutoTiming(
	request: Omit<AutoTimingRequest, "runtimeUrl">,
	onProgress: (progress: AutoTimingProgress) => void,
	signal: AbortSignal,
): Promise<TimingResult> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		const worker = new AutoTimingWorker();
		const finish = (settle: () => void) => {
			signal.removeEventListener("abort", onAbort);
			worker.terminate();
			settle();
		};
		const onAbort = () => finish(() => reject(signal.reason));
		signal.addEventListener("abort", onAbort);
		worker.onmessage = ({ data }: MessageEvent<AutoTimingResponse>) => {
			if (data.type === "progress") onProgress(data);
			else if (data.type === "done") finish(() => resolve(data.result));
			else finish(() => reject(new AutoTimingError(data.reason, data.message)));
		};
		worker.onerror = (event) =>
			finish(() =>
				reject(new AutoTimingError("other", event.message || "Worker failed")),
			);
		const runtimeUrl = new URL(RUNTIME_PATH, document.baseURI).href;
		worker.postMessage({ ...request, runtimeUrl }, [request.audio.buffer]);
	});
}
