import { afterEach, describe, expect, it, vi } from "vitest";
import {
	isModelDownloaded,
	loadModelFiles,
	MODEL_CACHE,
	ModelDownloadError,
	modelBytes,
	modelFiles,
	pickModelBuild,
} from "./models";

afterEach(() => vi.unstubAllGlobals());

/** Every file as many zero bytes as the catalog says, or `{}` for the JSON ones. */
function stubNetwork(sizeOf: (url: string) => number) {
	const stored = new Map<string, Uint8Array<ArrayBuffer>>();
	const cache = {
		match: async (url: string) => {
			const bytes = stored.get(url);
			return bytes && new Response(bytes);
		},
		put: async (url: string, response: Response) => {
			stored.set(url, new Uint8Array(await response.arrayBuffer()));
		},
		delete: async (url: string) => stored.delete(url),
	};
	const open = vi.fn(async () => cache);
	vi.stubGlobal("caches", { open });
	const fetch = vi.fn(async (url: string) =>
		url.endsWith(".json")
			? new Response("{}")
			: new Response(new Uint8Array(sizeOf(url))),
	);
	vi.stubGlobal("fetch", fetch);
	return { stored, open, fetch };
}

const files = modelFiles("fast", "cpu");
const sizeOf = (url: string) =>
	url.endsWith(files.encoder.name) ? files.encoder.bytes : files.decoder.bytes;

describe("listening models", () => {
	it("picks the graphics card when it can be used", async () => {
		const withAdapter = (adapter: unknown) =>
			vi.stubGlobal("navigator", {
				gpu: { requestAdapter: async () => adapter },
			});
		withAdapter({ features: new Set(["shader-f16"]) });
		expect(await pickModelBuild()).toBe("gpu16");
		withAdapter({ features: new Set() });
		expect(await pickModelBuild()).toBe("gpu");
		withAdapter(null);
		expect(await pickModelBuild()).toBe("cpu");
		vi.stubGlobal("navigator", {});
		expect(await pickModelBuild()).toBe("cpu");
	});

	it("downloads once and reports it, then reads the stored copy", async () => {
		const { open, fetch } = stubNetwork(sizeOf);
		expect(await isModelDownloaded("fast", "cpu")).toBe(false);
		const onProgress = vi.fn();
		await loadModelFiles("fast", "cpu", onProgress);
		const total = modelBytes("fast", "cpu");
		expect(onProgress).toHaveBeenLastCalledWith(total, total);
		expect(open).toHaveBeenCalledWith(MODEL_CACHE);
		expect(await isModelDownloaded("fast", "cpu")).toBe(true);

		fetch.mockClear();
		onProgress.mockClear();
		await loadModelFiles("fast", "cpu", onProgress);
		expect(fetch).not.toHaveBeenCalled();
		expect(onProgress).not.toHaveBeenCalled();
	});

	it("doesn't keep a download that stopped early", async () => {
		const { stored } = stubNetwork((url) => sizeOf(url) - 1);
		await expect(
			loadModelFiles("fast", "cpu", () => {}),
		).rejects.toBeInstanceOf(ModelDownloadError);
		expect([...stored.keys()].some((url) => url.endsWith(".onnx"))).toBe(false);
	});
});
