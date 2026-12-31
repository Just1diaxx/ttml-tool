/** Whisper's log-mel spectrogram: 16 kHz sound in, 100 frames a second out. */

export const SAMPLE_RATE = 16000;
const WINDOW = 400;
const HOP = 160;
const BINS = WINDOW / 2 + 1;

export interface Mel {
	/** `bands` rows of `frames` values. */
	data: Float32Array;
	bands: number;
	frames: number;
}

const melToHertz = (mel: number) =>
	mel >= 15
		? 1000 * Math.exp((Math.log(6.4) / 27) * (mel - 15))
		: (200 / 3) * mel;
const hertzToMel = (hertz: number) =>
	hertz >= 1000
		? 15 + (Math.log(hertz / 1000) * 27) / Math.log(6.4)
		: (3 * hertz) / 200;

interface Band {
	from: number;
	weights: Float64Array;
}

/** Triangular filters of equal area, evenly spaced on the mel scale. */
function melBands(bands: number): Band[] {
	const top = hertzToMel(SAMPLE_RATE / 2);
	const edges = Array.from({ length: bands + 2 }, (_, i) =>
		melToHertz((top * i) / (bands + 1)),
	);
	return Array.from({ length: bands }, (_, band) => {
		const [low, middle, high] = edges.slice(band, band + 3);
		const weights = Array.from({ length: BINS }, (_, bin) => {
			const hertz = (bin * SAMPLE_RATE) / WINDOW;
			const height = Math.min(
				(hertz - low) / (middle - low),
				(high - hertz) / (high - middle),
			);
			return Math.max(0, height) * (2 / (high - low));
		});
		const from = Math.max(
			0,
			weights.findIndex((weight) => weight > 0),
		);
		let to = weights.length;
		while (to > from && weights[to - 1] === 0) to--;
		return { from, weights: Float64Array.from(weights.slice(from, to)) };
	});
}

const COS = Float64Array.from({ length: WINDOW }, (_, i) =>
	Math.cos((2 * Math.PI * i) / WINDOW),
);
const SIN = Float64Array.from({ length: WINDOW }, (_, i) =>
	Math.sin((2 * Math.PI * i) / WINDOW),
);
const HANN = COS.map((value) => 0.5 - 0.5 * value);

/** A mixed-radix Fourier transform for 400 points: halved down to 25, then summed. */
function transform(
	re: Float64Array,
	im: Float64Array,
	offset: number,
	stride: number,
	size: number,
	outRe: Float64Array,
	outIm: Float64Array,
	out: number,
) {
	const turn = WINDOW / size;
	if (size % 2 === 1) {
		for (let k = 0; k < size; k++) {
			let sumRe = 0;
			let sumIm = 0;
			for (let n = 0; n < size; n++) {
				const angle = ((k * n) % size) * turn;
				const at = offset + n * stride;
				sumRe += re[at] * COS[angle] + im[at] * SIN[angle];
				sumIm += im[at] * COS[angle] - re[at] * SIN[angle];
			}
			outRe[out + k] = sumRe;
			outIm[out + k] = sumIm;
		}
		return;
	}
	const half = size / 2;
	transform(re, im, offset, stride * 2, half, outRe, outIm, out);
	transform(
		re,
		im,
		offset + stride,
		stride * 2,
		half,
		outRe,
		outIm,
		out + half,
	);
	for (let k = 0; k < half; k++) {
		const a = out + k;
		const b = a + half;
		const cos = COS[k * turn];
		const sin = SIN[k * turn];
		const oddRe = outRe[b] * cos + outIm[b] * sin;
		const oddIm = outIm[b] * cos - outRe[b] * sin;
		outRe[b] = outRe[a] - oddRe;
		outIm[b] = outIm[a] - oddIm;
		outRe[a] += oddRe;
		outIm[a] += oddIm;
	}
}

const bandCache = new Map<number, Band[]>();

export function computeMel(audio: Float32Array, bandCount: number): Mel {
	let bands = bandCache.get(bandCount);
	if (!bands) {
		bands = melBands(bandCount);
		bandCache.set(bandCount, bands);
	}
	const frames = Math.floor(audio.length / HOP);
	const data = new Float32Array(bandCount * frames);
	// The sound is mirrored at both ends, so the first frame has a full window.
	const sample = (at: number) => {
		if (at < 0) return audio[-at] ?? 0;
		if (at < audio.length) return audio[at];
		return audio[2 * audio.length - 2 - at] ?? 0;
	};
	const re = new Float64Array(WINDOW);
	const im = new Float64Array(WINDOW);
	const outRe = new Float64Array(WINDOW);
	const outIm = new Float64Array(WINDOW);
	const power = [new Float64Array(BINS), new Float64Array(BINS)];
	let loudest = -10;
	// Two frames at a time: one as the real part, the next as the imaginary part.
	for (let frame = 0; frame < frames; frame += 2) {
		const start = frame * HOP - WINDOW / 2;
		for (let n = 0; n < WINDOW; n++) {
			re[n] = sample(start + n) * HANN[n];
			im[n] = sample(start + HOP + n) * HANN[n];
		}
		transform(re, im, 0, 1, WINDOW, outRe, outIm, 0);
		for (let bin = 0; bin < BINS; bin++) {
			const mirror = (WINDOW - bin) % WINDOW;
			const firstRe = (outRe[bin] + outRe[mirror]) / 2;
			const firstIm = (outIm[bin] - outIm[mirror]) / 2;
			const secondRe = (outIm[bin] + outIm[mirror]) / 2;
			const secondIm = (outRe[mirror] - outRe[bin]) / 2;
			power[0][bin] = firstRe * firstRe + firstIm * firstIm;
			power[1][bin] = secondRe * secondRe + secondIm * secondIm;
		}
		for (let k = 0; k < 2 && frame + k < frames; k++) {
			for (let band = 0; band < bandCount; band++) {
				const { from, weights } = bands[band];
				let sum = 0;
				for (let w = 0; w < weights.length; w++)
					sum += weights[w] * power[k][from + w];
				const value = Math.log10(Math.max(sum, 1e-10));
				if (value > loudest) loudest = value;
				data[band * frames + frame + k] = value;
			}
		}
	}
	for (let i = 0; i < data.length; i++)
		data[i] = (Math.max(data[i], loudest - 8) + 4) / 4;
	return { data, bands: bandCount, frames };
}

/** Some frames of a spectrogram, with silence after its end. */
export function sliceMel(mel: Mel, start: number, length: number): Mel {
	const data = new Float32Array(mel.bands * length);
	const end = Math.min(mel.frames, start + length);
	for (let band = 0; band < mel.bands; band++)
		data.set(
			mel.data.subarray(band * mel.frames + start, band * mel.frames + end),
			band * length,
		);
	return { data, bands: mel.bands, frames: length };
}
