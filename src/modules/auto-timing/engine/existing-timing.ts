import { matchExact } from "./match";
import { median } from "./text";
import type { HeardWord, TimedLine, TimingLevel } from "./types";

type ExistingLevel = Exclude<TimingLevel, "plain">;

/** One lyric word found in the audio: when the lyrics have it, and how much later it's sung. */
interface Delay {
	time: number;
	delay: number;
}

const byTime = (a: Delay, b: Delay) => a.time - b.time || a.delay - b.delay;

/** Line-timed lyrics only know when the first word of a line starts. */
function findDelays(
	lines: readonly TimedLine[],
	heard: readonly HeardWord[],
	level: ExistingLevel,
): Delay[] {
	const items = lines.flatMap((line) =>
		line.words.map((word, index) => ({
			text: word.text,
			start:
				level === "word" ? word.start : index === 0 ? line.start : undefined,
		})),
	);
	const delays: Delay[] = [];
	for (const [i, j] of matchExact(
		items.map((item) => item.text),
		heard,
	)) {
		const { start } = items[i];
		if (start !== undefined)
			delays.push({ time: start, delay: heard[j].start - start });
	}
	return delays.sort(byTime);
}

export interface OffsetMeasurement {
	/** Seconds the audio is behind the lyrics. */
	offset: number;
	/** How much single words disagree with it, or null with too few words to tell. */
	spread: number | null;
	/** The best straight line, for a version that is evenly faster or slower. */
	drift: { slope: number; base: number; spread: number };
}

export function measureOffset(
	lines: readonly TimedLine[],
	heard: readonly HeardWord[],
	level: ExistingLevel,
): OffsetMeasurement {
	const delays = findDelays(lines, heard, level);
	if (delays.length < 5)
		return {
			offset: 0,
			spread: null,
			drift: { slope: 0, base: 0, spread: 0 },
		};
	const offset = median(delays.map(({ delay }) => delay));
	const spread = median(delays.map(({ delay }) => Math.abs(delay - offset)));

	// The median slope between words that are far apart.
	const far = Math.floor(delays.length / 3);
	const covered = delays[delays.length - 1].time - delays[0].time;
	const slope =
		delays.length >= 20 && covered > 40
			? median(
					delays
						.slice(far)
						.map(
							(later, i) =>
								(later.delay - delays[i].delay) /
								Math.max(later.time - delays[i].time, 1),
						),
				)
			: 0;
	const base = median(delays.map(({ time, delay }) => delay - slope * time));
	return {
		offset,
		spread,
		drift: {
			slope,
			base,
			spread: median(
				delays.map(({ time, delay }) => Math.abs(delay - slope * time - base)),
			),
		},
	};
}

/** Moves lines by some seconds, after stretching them by `slope`. */
export function shiftLines(lines: readonly TimedLine[], by: number, slope = 0) {
	const move = (time: number) => Math.max(0, time * (1 + slope) + by);
	for (const line of lines) {
		line.start = move(line.start);
		line.end = move(line.end);
		for (const word of line.words) {
			word.start = move(word.start);
			word.end = move(word.end);
		}
	}
}

/**
 * An intro, verse or pause that was cut or added shifts everything after it.
 * Moves each part by what is heard around it; returns how many lines moved.
 */
export function fitSections(
	lines: readonly TimedLine[],
	heard: readonly HeardWord[],
	level: ExistingLevel,
): number {
	const delays = findDelays(lines, heard, level);
	const size = level === "word" ? 15 : 5;
	if (delays.length < 2 * size) return 0;

	const moves = lines.map((line) => {
		let split = delays.findIndex(({ time }) => time >= line.start);
		if (split === -1) split = delays.length;
		// Next to a cut, what is heard before and after the line differs, and the
		// line's own words tell which side it belongs to.
		const sides = [
			delays.slice(Math.max(0, split - size), split),
			delays.slice(split, split + size),
		]
			.filter((side) => side.length >= Math.floor(size / 2))
			.map((side) => {
				const values = side.map(({ delay }) => delay);
				const middle = median(values);
				return {
					middle,
					steady: median(values.map((value) => Math.abs(value - middle))) < 0.3,
				};
			});
		if (sides.length === 0) return 0;
		const own = delays.filter(
			({ time }) =>
				time >= line.start - 0.01 && time <= (line.end || line.start) + 0.01,
		);
		let best = sides[sides.length - 1];
		if (own.length >= (level === "word" ? 2 : 1)) {
			const near = median(own.map(({ delay }) => delay));
			best = sides.reduce((a, b) =>
				Math.abs(b.middle - near) < Math.abs(a.middle - near) ? b : a,
			);
		}
		return Math.abs(best.middle) > 0.5 && best.steady ? best.middle : 0;
	});

	// Neighbours moved alike belong to one part and share one move.
	let i = 0;
	while (i < moves.length) {
		let j = i + 1;
		while (
			j < moves.length &&
			Math.abs(moves[j] - moves[i]) < 0.4 &&
			(moves[j] !== 0) === (moves[i] !== 0)
		)
			j++;
		const shared = median(moves.slice(i, j));
		if (shared !== 0) shiftLines(lines.slice(i, j), shared);
		moves.fill(shared, i, j);
		i = j;
	}
	return moves.filter((move) => move !== 0).length;
}
