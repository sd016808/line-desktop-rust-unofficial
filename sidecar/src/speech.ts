// What is said in a group call, in the packets LINE's server expects.
//
// The server mixes the sound of a few people at a time: those who are talking, the loudest first.
// It does not listen to find out who that is, but goes by what the header of each packet says. A
// packet without that, or with a header that says "quiet", is not played to anybody. As in LINE's
// apps, a packet holds 40 ms, and while nobody is talking only a sign of life is sent now and then.

import { packSound } from "./opus.ts";

/** 20 ms at 48 kHz: one piece of sound. */
export const PIECE_SAMPLES = 960;
/** So many pieces without a voice end a stretch of talking. */
const QUIET_PIECES = 10;
/** Without anyone talking, every so many pieces one is sent. */
const SIGN_EVERY = 21;
/** The server plays nothing quieter than this when several people talk (in decibels). */
const LEAST_LOUD = -35;
const SILENCE = -127;
/** 20 ms of silence as an Opus packet. */
const SILENT_PACKET = Uint8Array.of(0xf8, 0xff, 0xfe);

export interface Piece {
  /** Counts the pieces recorded, so that a gap stays a gap for the listeners. */
  n: number;
  /** An Opus packet with one frame of 20 ms. */
  packet: Uint8Array;
  /** Whether somebody is talking. */
  voice: boolean;
  /** How loud it is in decibels: 0 is the loudest there is, -127 is nothing. */
  level: number;
}

export interface SpeechPacket {
  payload: Uint8Array;
  /** For the RTP header: whether a stretch of talking starts here, and the header extension. */
  marker: boolean;
  extension: Uint8Array;
  /** Samples from the start of the packet before this one to the start of this one. */
  step: number;
}

export class Speech {
  #waiting: Piece | null = null;
  #stretch = 0;
  #talking = false;
  /** The packet that is next begins a stretch. */
  #begins = false;
  /** Pieces in a row without a voice. */
  #quiet = 0;
  /** Pieces since the last sign of life; null while everything is sent. */
  #paused: number | null = null;
  /** Where the last packet starts, in pieces, and how far that count is ahead of the recording. */
  #position: number | undefined;
  #ahead = 0;

  /** Takes the next piece from the microphone and returns what is to be sent now. */
  add(piece: Piece): SpeechPacket[] {
    const out: SpeechPacket[] = [];
    const begins = piece.voice && !this.#talking;
    if (this.#waiting && (begins || piece.n !== this.#waiting.n + 1)) {
      out.push(this.#pack([this.#waiting], false));
      this.#waiting = null;
    }
    if (begins) {
      this.#talking = this.#begins = true;
      this.#stretch++;
      this.#paused = null;
    }
    this.#quiet = piece.voice ? 0 : this.#quiet + 1;

    if (this.#paused !== null) {
      if (++this.#paused === SIGN_EVERY) out.push(this.#pause([piece]));
      return out;
    }
    const pieces = this.#waiting ? [this.#waiting, piece] : [piece];
    if (this.#quiet >= QUIET_PIECES) out.push(this.#pause(pieces));
    else if (pieces.length === 2) out.push(this.#pack(pieces, false));
    this.#waiting = pieces.length === 1 && this.#paused === null ? piece : null;
    return out;
  }

  /** A sign of life for when the microphone gives nothing at all, so many pieces after the last packet. */
  silence(pieces: number): SpeechPacket {
    this.#waiting = null;
    const n = (this.#position ?? 0) + pieces - this.#ahead;
    return this.#pause([{ n, packet: SILENT_PACKET, voice: false, level: SILENCE }]);
  }

  /** Ends the stretch of talking with these pieces. */
  #pause(pieces: Piece[]): SpeechPacket {
    this.#talking = false;
    this.#paused = 0;
    return this.#pack(pieces, true);
  }

  #pack(pieces: Piece[], silence: boolean): SpeechPacket {
    const before = this.#position;
    let position = pieces[0].n + this.#ahead;
    if (before !== undefined && position <= before) {
      this.#ahead += before + 1 - position;
      position = before + 1;
    }
    this.#position = position;
    const marker = this.#begins;
    this.#begins = false;
    return {
      payload: packSound({ stretch: this.#stretch, silence, frames: pieces }),
      marker,
      extension: describe(pieces),
      step: (before === undefined ? 1 : position - before) * PIECE_SAMPLES,
    };
  }
}

/** The header extension that tells the server about one or two pieces: LINE calls it "VSD". */
function describe(pieces: Piece[]): Uint8Array {
  const states = pieces.map(({ voice }) => (voice ? 2 : 0));
  const level = Math.max(...pieces.map(({ voice, level }) => (voice ? Math.max(level, LEAST_LOUD) : level)));
  const loudness = Math.min(127, Math.max(0, Math.round(-level)));
  const frames = ((pieces.length - 1) << 6) | (states[0] << 4) | ((states[1] ?? 0) << 2);
  // Entry 1, two words long, which says something about frames (0x80) and about loudness (0x40).
  return Uint8Array.of(1, 2, 0xc0, frames, loudness, 0, 0, 0);
}
