/** Attention of one decoder layer: heads x tokens x frames, row by row. */
export interface Attention {
	data: Float32Array;
	heads: number;
	tokens: number;
	frames: number;
}

const MEDIAN_WIDTH = 7;

/**
 * The frame each token starts at, from what the alignment heads looked at while
 * reading it: every head is smoothed and levelled, then dynamic time warping
 * finds the path through their average.
 */
export function alignTokens(
	picked: readonly { attention: Attention; head: number }[],
	firstToken: number,
	tokenCount: number,
	frameCount: number,
): number[] {
	const cost = new Float32Array(tokenCount * frameCount);
	const smooth = new Float32Array(cost.length);
	const near = new Float32Array(MEDIAN_WIDTH);
	const reach = MEDIAN_WIDTH >> 1;
	for (const { attention, head } of picked) {
		const { data, tokens, frames } = attention;
		for (let token = 0; token < tokenCount; token++) {
			const row = (head * tokens + firstToken + token) * frames;
			for (let frame = 0; frame < frameCount; frame++) {
				for (let k = 0; k < MEDIAN_WIDTH; k++) {
					// Mirrored at the edges.
					let at = Math.abs(frame + k - reach);
					if (at >= frameCount) at = Math.max(0, 2 * frameCount - 2 - at);
					near[k] = data[row + Math.min(at, frameCount - 1)];
				}
				near.sort();
				smooth[token * frameCount + frame] = near[reach];
			}
		}
		for (let frame = 0; frame < frameCount; frame++) {
			let sum = 0;
			let squares = 0;
			for (let token = 0; token < tokenCount; token++) {
				const value = smooth[token * frameCount + frame];
				sum += value;
				squares += value * value;
			}
			const mean = sum / tokenCount;
			const deviation =
				Math.sqrt(Math.max(0, squares / tokenCount - mean * mean)) || 1;
			for (let token = 0; token < tokenCount; token++) {
				const at = token * frameCount + frame;
				cost[at] -= (smooth[at] - mean) / deviation / picked.length;
			}
		}
	}
	return warp(cost, tokenCount, frameCount);
}

/** The cheapest path from the first token and frame to the last ones. */
export function warp(
	cost: Float32Array,
	tokens: number,
	frames: number,
): number[] {
	const width = frames + 1;
	const total = new Float64Array((tokens + 1) * width).fill(
		Number.POSITIVE_INFINITY,
	);
	const step = new Uint8Array(total.length);
	total[0] = 0;
	for (let i = 1; i <= tokens; i++) {
		for (let j = 1; j <= frames; j++) {
			const at = i * width + j;
			const both = total[at - width - 1];
			const token = total[at - width];
			const frame = total[at - 1];
			let least = frame;
			step[at] = 2;
			if (both < token && both < frame) {
				least = both;
				step[at] = 0;
			} else if (token < both && token < frame) {
				least = token;
				step[at] = 1;
			}
			total[at] = cost[(i - 1) * frames + j - 1] + least;
		}
	}
	const starts = new Array<number>(tokens).fill(0);
	let i = tokens;
	let j = frames;
	while (i > 0 && j > 0) {
		starts[i - 1] = j - 1;
		const move = step[i * width + j];
		if (move !== 2) i--;
		if (move !== 1) j--;
	}
	return starts;
}
