import {
  ADTS, CustomSource, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource, FLAC, Input, MATROSKA, MP3,
  MP4, Mp3OutputFormat, Mp4OutputFormat, OGG, Output, QTFF, StreamTarget, WAVE, WEBM, WebMOutputFormat,
  type EncodedPacket, type InputAudioTrack, type InputVideoTrack, type OutputFormat,
} from 'mediabunny';
import { VaultError } from '../core/errors.ts';
import type { Source } from '../core/source.ts';

/**
 * Plays a video or a sound without ever giving the browser a complete decrypted file.
 *
 * Browsers cache media files on the disk when they are given an address. Here the file is decrypted piece
 * by piece, repackaged on the fly (no re-encoding) and handed over through MediaSource, which stays in memory.
 */

const AHEAD = 30; // seconds prepared in advance
const BEHIND = 15; // seconds kept after they were played

export class UnsupportedMedia extends Error {}

type MediaSourceClass = typeof MediaSource;
// iPhones only have the "managed" variant.
const Mse = (globalThis.MediaSource ?? (globalThis as any).ManagedMediaSource) as MediaSourceClass | undefined;

interface Plan {
  mime: string;
  format: () => OutputFormat;
  video: InputVideoTrack | null;
  audio: InputAudioTrack | null;
  /** The format carries no timestamps: the browser has to be told where each run starts. */
  untimed?: boolean;
}

/** What the browser says it can play, the best first. */
async function choosePlans(video: InputVideoTrack | null, audio: InputAudioTrack | null): Promise<Plan[]> {
  if (!Mse) return [];
  const plans: Plan[] = [];
  const videoCodec = await video?.getCodecParameterString();
  const audioCodec = await audio?.getCodecParameterString();
  const combos: [InputVideoTrack | null, InputAudioTrack | null, string[]][] = [];
  if (video && videoCodec) {
    if (audio && audioCodec) combos.push([video, audio, [videoCodec, audioCodec]]);
    combos.push([video, null, [videoCodec]]); // a silent video is better than nothing
  } else if (audio && audioCodec) {
    combos.push([null, audio, [audioCodec]]);
  }
  for (const [v, a, codecs] of combos) {
    const type = v ? 'video' : 'audio';
    const list = codecs.join(',');
    const mp4 = `${type}/mp4; codecs="${list}"`;
    if (Mse.isTypeSupported(mp4)) {
      plans.push({ mime: mp4, video: v, audio: a, format: () => new Mp4OutputFormat({ fastStart: 'fragmented', minimumFragmentDuration: 0.5 }) });
    }
    const webm = `${type}/webm; codecs="${list}"`;
    // WebM only takes the codecs meant for it, whatever the browser claims.
    const fits = [v?.codec, a?.codec].every((codec) => !codec || new WebMOutputFormat().getSupportedCodecs().includes(codec));
    if (fits && Mse.isTypeSupported(webm)) {
      plans.push({ mime: webm, video: v, audio: a, format: () => new WebMOutputFormat({ appendOnly: true, minimumClusterDuration: 0.5 }) });
    }
    if (!v && a?.codec === 'mp3' && Mse.isTypeSupported('audio/mpeg')) {
      plans.push({ mime: 'audio/mpeg', video: null, audio: a, untimed: true, format: () => new Mp3OutputFormat({ xingHeader: false }) });
    }
  }
  return plans;
}

export interface Playback {
  /** The sound could not be decoded, only the picture is played. */
  silent: boolean;
  stop(): void;
}

export async function play(source: Source, element: HTMLMediaElement, onError: (error: unknown) => void): Promise<Playback> {
  const input = new Input({
    source: new CustomSource({ getSize: () => source.size, read: (start, end) => source.read(start, end) }),
    formats: [MP4, QTFF, MATROSKA, WEBM, MP3, WAVE, OGG, ADTS, FLAC],
  });
  try {
    if (!(await input.canRead())) throw new UnsupportedMedia();
    const videoTrack = await input.getPrimaryVideoTrack();
    const audioTrack = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    for (const plan of await choosePlans(videoTrack, audioTrack)) {
      const feeder = new Feeder(plan, element, onError);
      await feeder.start(duration);
      // Some web engines announce formats that they then swallow without a word.
      if (!(await feeder.accepted())) {
        await feeder.stop();
        if (feeder.error instanceof VaultError) throw feeder.error; // the file itself is damaged
        continue;
      }
      return {
        silent: audioTrack !== null && plan.audio === null,
        stop() {
          void feeder.stop();
          input.dispose();
        },
      };
    }
    throw new UnsupportedMedia();
  } catch (error) {
    input.dispose();
    throw error;
  }
}

class Feeder {
  readonly #plan: Plan;
  readonly #element: HTMLMediaElement;
  readonly #onError: (error: unknown) => void;
  readonly #media = new Mse!();
  #buffer!: SourceBuffer;
  #url = '';
  error: unknown = null;
  #sent = false;
  /** Past the first data, a failure is an error to show; before, a reason to try something else. */
  #started = false;
  /** Identifies the current run; an older one stops as soon as it notices. */
  #run = 0;
  #running: Promise<void> = Promise.resolve();
  /** Time up to which the current run has sent data. */
  #head = 0;

  constructor(plan: Plan, element: HTMLMediaElement, onError: (error: unknown) => void) {
    this.#plan = plan;
    this.#element = element;
    this.#onError = onError;
  }

  async start(duration: number): Promise<void> {
    const opened = new Promise((resolve) => this.#media.addEventListener('sourceopen', resolve, { once: true }));
    this.#url = URL.createObjectURL(this.#media);
    this.#element.disableRemotePlayback = true; // required by ManagedMediaSource, and nothing must leave the device
    this.#element.src = this.#url;
    await opened;
    URL.revokeObjectURL(this.#url);
    this.#buffer = this.#media.addSourceBuffer(this.#plan.mime);
    this.#media.duration = duration;
    this.#element.addEventListener('seeking', this.#onSeeking);
    this.#restart(0);
  }

  /** Whether the browser made something of the first data. */
  async accepted(): Promise<boolean> {
    // The disk can be slow: only the browser is timed.
    for (let waited = 0; waited < 3000 && !this.error; waited += this.#sent ? 50 : 0) {
      if (this.#buffer.buffered.length > 0) {
        this.#started = true;
        return true;
      }
      await sleep(50);
    }
    return false;
  }

  stop(): Promise<void> {
    this.#run++;
    this.#element.removeEventListener('seeking', this.#onSeeking);
    return this.#release();
  }

  async #release(): Promise<void> {
    const element = this.#element;
    // GStreamer (Linux) can crash, and the page with it, when a player is taken away while it starts: it finishes
    // first, unseen and unheard.
    if (this.#started && element.currentTime === 0 && !element.error) {
      element.muted = true;
      element.hidden = true;
      document.body.append(element);
      for (let waited = 0; waited < 2000 && element.currentTime === 0 && !element.error; waited += 50) await sleep(50);
      element.remove();
    }
    element.pause();
    element.removeAttribute('src');
    element.load();
  }

  #onSeeking = () => {
    const time = this.#element.currentTime;
    // Nothing to do when the data keeps coming right after the new position.
    const end = this.#bufferedEnd(time);
    if (end === null || end < this.#head - 1) this.#restart(time);
  };

  /** End of the buffered range that contains `time`. */
  #bufferedEnd(time: number): number | null {
    const { buffered } = this.#buffer;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) <= time + 0.05 && time < buffered.end(i)) return buffered.end(i);
    }
    return null;
  }

  #restart(time: number): void {
    const run = ++this.#run;
    this.#running = this.#running
      .then(async () => {
        if (run !== this.#run) return;
        if (this.#media.readyState === 'ended') this.#buffer.timestampOffset = 0; // reopens it
        await this.#idle();
        this.#buffer.abort();
        await this.#feed(run, time);
      })
      .catch((error) => {
        if (run !== this.#run) return;
        this.error = error;
        if (this.#started) this.#onError(error);
      });
  }

  async #idle(): Promise<void> {
    if (this.#buffer.updating) {
      await new Promise((resolve) => this.#buffer.addEventListener('updateend', resolve, { once: true }));
    }
  }

  async #append(run: number, data: Uint8Array<ArrayBuffer>): Promise<void> {
    while (run === this.#run) {
      await this.#idle();
      const old = this.#element.currentTime - BEHIND;
      if (this.#buffer.buffered.length > 0 && this.#buffer.buffered.start(0) < old) {
        this.#buffer.remove(0, old);
        await this.#idle();
      }
      try {
        this.#buffer.appendBuffer(data);
        await this.#idle();
        this.#sent = true;
        return;
      } catch (error) {
        if ((error as Error).name !== 'QuotaExceededError') throw error;
        await sleep(500); // full: wait until some of it is played
      }
    }
  }

  async #feed(run: number, time: number): Promise<void> {
    const { video, audio, format } = this.#plan;
    const output = new Output({
      format: format(),
      target: new StreamTarget(new WritableStream({ write: (chunk) => this.#append(run, chunk.data) })),
    });

    const videoSink = video && new EncodedPacketSink(video);
    const audioSink = audio && new EncodedPacketSink(audio);
    const firstVideo = videoSink && ((await videoSink.getKeyPacket(time)) ?? (await videoSink.getFirstKeyPacket()));
    const from = firstVideo ? Math.min(firstVideo.timestamp, time) : time;
    let firstAudio = audioSink && ((await audioSink.getPacket(from)) ?? (await audioSink.getFirstPacket()));
    // Timestamps before zero are encoder warm-up. Browsers throw everything away when a run starts there.
    while (firstAudio && firstAudio.timestamp < 0) firstAudio = await audioSink!.getNextPacket(firstAudio);

    if (this.#plan.untimed) this.#buffer.timestampOffset = firstAudio?.timestamp ?? 0;

    const lanes: Lane[] = [];
    if (video && firstVideo) {
      const track = new EncodedVideoPacketSource(video.codec!);
      output.addVideoTrack(track, { rotation: await video.getRotation() });
      const decoderConfig = (await video.getDecoderConfig()) ?? undefined;
      lanes.push(new Lane(videoSink!.packets(firstVideo), (p) => track.add(p, { decoderConfig }), () => track.close()));
    }
    if (audio && firstAudio) {
      const track = new EncodedAudioPacketSource(audio.codec!);
      output.addAudioTrack(track);
      const decoderConfig = (await audio.getDecoderConfig()) ?? undefined;
      lanes.push(new Lane(audioSink!.packets(firstAudio), (p) => track.add(p, { decoderConfig }), () => track.close()));
    }

    try {
      await output.start();
      for (const lane of lanes) await lane.advance();
      while (run === this.#run) {
        const lane = lanes.filter((l) => l.packet).sort((a, b) => a.packet!.timestamp - b.packet!.timestamp)[0];
        if (!lane) break;
        const { timestamp, duration } = lane.packet!;
        if (timestamp >= 0) await lane.send(lane.packet!);
        this.#head = timestamp + duration;
        await lane.advance();
        while (run === this.#run && this.#head > this.#element.currentTime + AHEAD) await sleep(200);
      }
      if (run !== this.#run) return;
      await output.finalize();
      await this.#idle();
      if (run === this.#run && this.#media.readyState === 'open') this.#media.endOfStream();
    } finally {
      for (const lane of lanes) await lane.end();
      if (output.state !== 'finalized') await output.cancel().catch(() => {});
    }
  }
}

/** One track being copied. */
class Lane {
  packet: EncodedPacket | null = null;
  readonly send: (packet: EncodedPacket) => Promise<void>;
  readonly #packets: AsyncGenerator<EncodedPacket, void, unknown>;
  readonly #close: () => void;

  constructor(packets: AsyncGenerator<EncodedPacket, void, unknown>, send: (packet: EncodedPacket) => Promise<void>, close: () => void) {
    this.#packets = packets;
    this.send = send;
    this.#close = close;
  }

  async advance(): Promise<void> {
    const { value, done } = await this.#packets.next();
    this.packet = done ? null : (value ?? null);
    if (done) this.#close();
  }

  async end(): Promise<void> {
    await this.#packets.return();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
