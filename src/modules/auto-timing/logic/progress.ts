import type { AutoTimingStage } from "../worker/protocol";

/** Where each stage sits on the one bar the dialog shows, by how long it takes. */
const SPANS: Record<
	Exclude<AutoTimingStage, "downloading">,
	[from: number, to: number]
> = {
	loading: [0, 0.05],
	listening: [0.05, 0.4],
	missed: [0.4, 0.6],
	closer: [0.6, 0.95],
	aligning: [0.95, 1],
};

/** The download has a bar of its own; after it, listening starts a new one. */
export function overallProgress(
	stage: AutoTimingStage,
	progress: number,
): number {
	const share = Math.min(1, Math.max(0, progress));
	if (stage === "downloading") return share;
	const [from, to] = SPANS[stage];
	return from + (to - from) * share;
}
