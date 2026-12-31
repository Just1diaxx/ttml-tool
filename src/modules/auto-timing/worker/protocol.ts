import type { TimingStage } from "../engine/time-song";
import type { TimedLine, TimingLevel, TimingResult } from "../engine/types";
import type { ListeningModel, ModelBuild } from "../logic/models";

export interface AutoTimingRequest {
	model: ListeningModel;
	build: ModelBuild;
	/** Where the packed ONNX runtime is served from. */
	runtimeUrl: string;
	/** Mono, 16 kHz. */
	audio: Float32Array;
	/** Whether that is the vocals without the music. */
	vocalsOnly: boolean;
	/** Null detects it from the song. */
	language: string | null;
	level: TimingLevel;
	lines: TimedLine[];
}

export type AutoTimingStage = "downloading" | "loading" | TimingStage;

export interface AutoTimingProgress {
	stage: AutoTimingStage;
	/** How far the stage is, 0 to 1. */
	progress: number;
	/** Bytes, while downloading. */
	loaded?: number;
	total?: number;
}

/** `gpu`: the graphics card failed, and the CPU build may still work. */
export type AutoTimingFailure = "not-heard" | "download" | "gpu" | "other";

export type AutoTimingResponse =
	| ({ type: "progress" } & AutoTimingProgress)
	| { type: "done"; result: TimingResult }
	| { type: "failed"; reason: AutoTimingFailure; message: string };
