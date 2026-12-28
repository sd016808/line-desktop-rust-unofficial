// The sound of a call: the microphone, the speaker, and the tones a telephone makes.
//
// public/call-worklet.js cuts the microphone's sound into pieces of 20 ms, and plays the other
// side's pieces at an even pace. The browser's Opus codec packs and unpacks them in between.
import { loudness, VoiceDetector } from "./voice";

const RATE = 48_000;
/** 20 ms, one piece of sound: in samples, and in microseconds as the codec counts. */
const PIECE = 960;
const PIECE_US = 20_000;
/** Below half a step of a 16-bit microphone: then nothing comes in at all, not even noise. */
const NOTHING = 1 / 65_536;
/** Louder than this is somebody talking, rather than noise. */
const TALKING = 0.02;

/** TypeScript does not know these yet. */
type Context = AudioContext & { readonly sinkId: string; setSinkId(id: string): Promise<void> };
const OPUS = { application: "voip", signal: "voice", frameDuration: PIECE_US };

// ---------- Devices ----------

export interface Device {
  id: string;
  name: string;
}

/** Stands for whichever device Windows uses at the moment. */
const DEFAULT = "default";

const chosen = {
  microphone: localStorage.getItem("call.microphone") ?? DEFAULT,
  speaker: localStorage.getItem("call.speaker") ?? DEFAULT,
};

export function choose(kind: keyof typeof chosen, id: string): void {
  chosen[kind] = id;
  localStorage.setItem(`call.${kind}`, id);
}

/** The microphones and speakers there are, and which ones calls use. */
export async function listDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const ofKind = (kind: MediaDeviceKind): Device[] =>
    devices
      // "communications" is a second name for one of the others.
      .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "communications")
      .map((d) => ({ id: d.deviceId, name: d.label }));
  const microphones = ofKind("audioinput");
  const speakers = ofKind("audiooutput");
  const pick = (from: Device[], id: string) => from.find((d) => d.id === id) ?? from.find((d) => d.id === DEFAULT) ?? from[0];
  return {
    microphones,
    speakers,
    microphone: pick(microphones, chosen.microphone),
    speaker: pick(speakers, chosen.speaker),
    // Without permission to use the microphone the lists above are empty, but this is known.
    silent: !devices.some((d) => d.kind === "audiooutput"),
  };
}

function explainMicrophone(error: unknown): string {
  const { name, message } = error as DOMException;
  switch (name) {
    case "NotFoundError":
      return "找不到麥克風。";
    case "NotAllowedError":
      return "Windows 不讓這個程式用麥克風。請到 Windows 的「設定 → 隱私權與安全性 → 麥克風」全部打開。";
    case "NotReadableError":
      return "麥克風打不開，可能正被別的程式占用，或是在 Windows 的「設定 → 隱私權與安全性 → 麥克風」裡被關掉了。";
    default:
      return `麥克風打不開：${message}`;
  }
}

// ---------- Tones ----------

interface Tone {
  seconds: number;
  /** Played over and over. */
  loop: boolean;
  volume: number;
  notes: { at: number; length: number; pitches: number[]; bell?: boolean }[];
}

const MELODY = [784, 1046.5, 1318.5, 1568, 1318.5, 1046.5, 784, 1046.5, 1318.5, 1568].map((pitch, i) => ({
  at: i * 0.15,
  length: 0.9,
  pitches: [pitch, pitch * 2],
  bell: true,
}));

const TONES = {
  /** Ringing here. */
  ringtone: { seconds: 3.2, loop: true, volume: 0.3, notes: MELODY },
  /** For trying out the speaker. */
  test: { seconds: 2.4, loop: false, volume: 0.3, notes: MELODY },
  /** Ringing at the other end: the tone telephones in Taiwan use. */
  ringback: { seconds: 3, loop: true, volume: 0.12, notes: [{ at: 0, length: 1, pitches: [440, 480] }] },
  /** The call is over. */
  over: {
    seconds: 0.5,
    loop: false,
    volume: 0.12,
    notes: [0, 0.25].map((at) => ({ at, length: 0.15, pitches: [480, 620] })),
  },
} satisfies Record<string, Tone>;

function toneSamples({ seconds, volume, notes }: Tone): Float32Array<ArrayBuffer> {
  const samples = new Float32Array(Math.round(seconds * RATE));
  for (const { at, length, pitches, bell } of notes) {
    const first = Math.round(at * RATE);
    const count = Math.min(Math.round(length * RATE), samples.length - first);
    for (let i = 0; i < count; i++) {
      const t = i / RATE;
      // Soft edges: a wave that starts or stops at once makes a click.
      const edge = Math.min(1, t / 0.005, (length - t) / 0.02);
      const strength = (volume * edge * (bell ? Math.exp(-5 * t) : 1)) / pitches.length;
      for (const pitch of pitches) samples[first + i] += strength * Math.sin(2 * Math.PI * pitch * t);
    }
  }
  return samples;
}

// ---------- The call's sound ----------

const peak = (samples: Float32Array) => samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);

/** 20 ms from the microphone. */
export interface RecordedPiece {
  /** Counts the pieces; one that is missing leaves a gap. */
  n: number;
  /** An Opus packet in base64. */
  data: string;
  /** Whether somebody is talking, and how loud it is in decibels (see voice.ts). */
  voice: boolean;
  level: number;
}

export class CallAudio {
  /** How loud the microphone is right now, from 0 to 1. */
  level = 0;
  /** When the microphone last gave any sound, even noise. */
  heardAt = Date.now();
  /** When sound from the other side last arrived, and when it was last loud enough for talking. */
  receivedAt = Date.now();
  talkedAt = 0;
  /** Whether what the microphone picks up is passed on. */
  sending = false;
  /** What does not work, in words for the user. */
  trouble = { microphone: "", speaker: "" };

  #recorded: (piece: RecordedPiece) => void;
  #context = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" }) as Context;
  /** The microphone's sound goes through here; 靜音 turns it down. */
  #input = new GainNode(this.#context);
  #player: AudioWorkletNode | null = null;
  #ready: Promise<void>;
  #microphone: { track: MediaStreamTrack; source: MediaStreamAudioSourceNode } | null = null;
  /** Counts attempts to open a microphone: only the last one matters. */
  #attempt = 0;
  #tone: AudioBufferSourceNode | null = null;
  #pieces = 0;
  #detector = new VoiceDetector();
  /** What is known about the pieces being encoded, by their number. */
  #heard = new Map<number, Pick<RecordedPiece, "voice" | "level">>();
  #encoder: AudioEncoder | null = null;
  #decoder: AudioDecoder | null = null;
  /** Where the pieces being decoded belong on the other side's clock, by their number. */
  #positions = new Map<number, number>();
  #packets = 0;
  #lastAt = -Infinity;
  #muted = false;
  #closed = false;
  #followDevices = () => void this.useDevices().catch((e) => console.warn("devicechange failed", e));

  /** `recorded` gets each piece from the microphone. */
  constructor(recorded: (piece: RecordedPiece) => void) {
    this.#recorded = recorded;
    this.#ready = this.#build();
    this.#ready.catch((e) => {
      if (this.#closed) return;
      console.error("call audio failed", e);
      this.trouble.speaker = "聲音播不出來。";
    });
    this.#context.addEventListener("error", () => (this.trouble.speaker = "喇叭或耳機沒辦法播放聲音。"));
    navigator.mediaDevices.addEventListener("devicechange", this.#followDevices);
    this.#useSpeaker().catch((e) => console.warn("choosing the speaker failed", e));
  }

  async #build(): Promise<void> {
    const context = this.#context;
    await context.audioWorklet.addModule("/call-worklet.js");
    const recorder = new AudioWorkletNode(context, "call-recorder", {
      channelCount: 1,
      channelCountMode: "explicit",
      outputChannelCount: [1],
    });
    recorder.port.onmessage = ({ data }) => this.#record(data);
    // Nothing comes out of the recorder, but only what is connected keeps running.
    this.#input.connect(recorder).connect(context.destination);
    this.#player = new AudioWorkletNode(context, "call-player", { numberOfInputs: 0, outputChannelCount: [1] });
    this.#player.connect(context.destination);
  }

  /**
   * Opens the microphone. When that fails, the error says why in words for the user. Closing
   * everything in the meantime is no failure.
   */
  async openMicrophone(): Promise<void> {
    const attempt = ++this.#attempt;
    let stream: MediaStream;
    try {
      await this.#ready;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: chosen.microphone,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      if (this.#closed) return;
      console.warn("getUserMedia failed", error);
      this.trouble.microphone = explainMicrophone(error);
      throw new Error(this.trouble.microphone);
    }
    const [track] = stream.getAudioTracks();
    if (this.#closed || attempt !== this.#attempt) {
      track.stop();
      return;
    }
    this.#releaseMicrophone();
    const source = new MediaStreamAudioSourceNode(this.#context, { mediaStream: stream });
    source.connect(this.#input);
    this.#microphone = { track, source };
    this.trouble.microphone = "";
    this.heardAt = Date.now();
    // Unplugged: go on with another one.
    track.addEventListener("ended", () => {
      if (!this.#closed) this.openMicrophone().catch(() => {});
    });
  }

  #releaseMicrophone(): void {
    this.#microphone?.source.disconnect();
    this.#microphone?.track.stop();
    this.#microphone = null;
  }

  /** Changes to the chosen devices, or to the ones Windows uses now if it is left to Windows. */
  async useDevices(): Promise<void> {
    await this.#useSpeaker();
    const { microphone } = await listDevices();
    // The microphone stays closed until openMicrophone() has been called.
    if (this.#closed || !this.#attempt || !microphone) return;
    const track = this.#microphone?.track;
    const same = track?.label === microphone.name && track.getSettings().deviceId === microphone.id;
    if (!same) await this.openMicrophone().catch(() => {});
  }

  async #useSpeaker(): Promise<void> {
    const { speaker, silent } = await listDevices();
    if (this.#closed) return;
    this.trouble.speaker = silent ? "找不到喇叭或耳機。" : "";
    const sink = !speaker || speaker.id === DEFAULT ? "" : speaker.id;
    if (sink !== this.#context.sinkId) await this.#context.setSinkId(sink);
  }

  get muted(): boolean {
    return this.#muted;
  }

  set muted(value: boolean) {
    this.#muted = value;
    // Within a few milliseconds instead of at once, which would click.
    this.#input.gain.setTargetAtTime(value ? 0 : 1, this.#context.currentTime, 0.005);
    this.heardAt = Date.now();
  }

  /** Plays one of the telephone's tones, or stops it. */
  tone(name: keyof typeof TONES | null): void {
    this.#tone?.stop();
    this.#tone = null;
    if (!name) return;
    const samples = toneSamples(TONES[name]);
    const buffer = new AudioBuffer({ length: samples.length, sampleRate: RATE });
    buffer.copyToChannel(samples, 0);
    this.#tone = new AudioBufferSourceNode(this.#context, { buffer, loop: TONES[name].loop });
    this.#tone.connect(this.#context.destination);
    this.#tone.start();
  }

  #record(samples: Float32Array<ArrayBuffer>): void {
    this.level = peak(samples);
    if (this.level > NOTHING) this.heardAt = Date.now();
    const n = this.#pieces++;
    const level = loudness(samples);
    const voice = this.#detector.hear(level);
    if (!this.sending || this.#closed) return;
    this.#encoder ??= this.#startEncoder();
    this.#heard.set(n, { voice, level });
    const data = new AudioData({
      format: "f32-planar",
      sampleRate: RATE,
      numberOfChannels: 1,
      numberOfFrames: samples.length,
      timestamp: n * PIECE_US,
      data: samples,
    });
    this.#encoder.encode(data);
    data.close();
  }

  #startEncoder(): AudioEncoder {
    this.#heard.clear();
    const encoder = new AudioEncoder({
      output: (chunk) => {
        const packet = new Uint8Array(chunk.byteLength);
        chunk.copyTo(packet);
        const n = Math.round(chunk.timestamp / PIECE_US);
        const { voice, level } = this.#heard.get(n) ?? { voice: true, level: -30 };
        this.#heard.delete(n);
        this.#recorded({ n, data: btoa(String.fromCharCode(...packet)), voice, level: Math.round(level) });
      },
      error: (e) => {
        console.warn("encoding failed", e);
        this.#encoder = null;
      },
    });
    encoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 1, bitrate: 32_000, opus: OPUS });
    return encoder;
  }

  /** Plays what the other side said: Opus packets in base64, starting at `at` on their clock. */
  play(at: number, packets: string[]): void {
    this.receivedAt = Date.now();
    for (const [i, packet] of packets.entries()) this.#decode(at + i * PIECE, packet);
  }

  #decode(at: number, packet: string): void {
    // One that was overtaken on the way comes too late. (Much further back means that the other
    // side's clock has started over.)
    const behind = this.#lastAt - at;
    if (this.#closed || (behind >= 0 && behind < RATE / 2)) return;
    this.#lastAt = at;
    this.#decoder ??= this.#startDecoder();
    // The decoder counts on without gaps, so its timestamps only number the pieces.
    const n = this.#packets++;
    this.#positions.set(n, at);
    const data = Uint8Array.from(atob(packet), (c) => c.charCodeAt(0));
    this.#decoder.decode(new EncodedAudioChunk({ type: "key", timestamp: n * PIECE_US, data }));
  }

  #startDecoder(): AudioDecoder {
    this.#positions.clear();
    const decoder = new AudioDecoder({
      output: (data) => {
        const n = Math.round(data.timestamp / PIECE_US);
        const at = this.#positions.get(n);
        this.#positions.delete(n);
        const samples = new Float32Array(data.numberOfFrames);
        data.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
        data.close();
        if (at === undefined) return;
        if (peak(samples) > TALKING) this.talkedAt = Date.now();
        this.#player?.port.postMessage({ at, samples }, [samples.buffer]);
      },
      error: (e) => {
        console.warn("decoding failed", e);
        this.#decoder = null;
      },
    });
    decoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 1 });
    return decoder;
  }

  /** Lets go of the microphone and the speaker, after a last tone if there is one. */
  async close(last?: keyof typeof TONES): Promise<void> {
    this.#closed = true;
    this.level = 0;
    navigator.mediaDevices.removeEventListener("devicechange", this.#followDevices);
    this.#releaseMicrophone();
    this.tone(last ?? null);
    if (last) await new Promise((resolve) => setTimeout(resolve, TONES[last].seconds * 1000));
    await this.#context.close();
  }
}
