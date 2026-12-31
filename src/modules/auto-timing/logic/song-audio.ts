import type { AudioTrackId, LoadedAudioTrack } from "$/modules/audio/states";
import { SAMPLE_RATE } from "../engine/mel";

type Tracks = Partial<Record<AudioTrackId, LoadedAudioTrack>>;

/**
 * The vocals on their own are easier to understand than the whole song, when
 * they're loaded and line up with it.
 */
export function pickTrackToHear(tracks: Tracks): AudioTrackId | undefined {
	if (tracks.vocals && !tracks.vocals.offBy) return "vocals";
	return tracks.song ? "song" : undefined;
}

/** Mixed down to what Whisper hears: one channel at 16 kHz. */
export async function toListeningAudio(
	buffer: AudioBuffer,
): Promise<Float32Array> {
	const context = new OfflineAudioContext(
		1,
		Math.max(1, Math.ceil(buffer.duration * SAMPLE_RATE)),
		SAMPLE_RATE,
	);
	const source = context.createBufferSource();
	source.buffer = buffer;
	source.connect(context.destination);
	source.start();
	const rendered = await context.startRendering();
	return rendered.getChannelData(0).slice();
}
