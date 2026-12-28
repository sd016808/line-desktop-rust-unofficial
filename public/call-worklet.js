// Runs on the audio thread during a call; src/call-audio.ts loads it. "call-recorder" cuts what
// the microphone picks up into pieces of 20 ms, "call-player" plays what the other side says.

/** Milliseconds in samples: everything here is mono at 48 kHz. */
const ms = (n) => n * 48;

/** How far playing starts behind the first sound. */
const START = ms(80);
/** How early sound should arrive at the least. */
const MARGIN = ms(10);
/** Earlier than that by this much is not worth correcting. */
const SLACK = ms(15);
/** Never more than this behind: after a break in the connection, what is older is left out. */
const LONGEST = ms(500);
/** The delay fits what happened in the last few seconds: this many periods of this length. */
const PERIODS = 4;
const PERIOD = ms(1000);
/** Missing sound is covered for this long, and going back to real sound takes this long. */
const FADE = ms(60);
const BLEND = ms(4);
/** The highest and lowest voice, as the length of one vibration. */
const SHORTEST_PERIOD = ms(2.5);
const LONGEST_PERIOD = ms(15);
const HISTORY = ms(30);
/** Nobody hears it when sound below this level is left out (about -46 dB). */
const QUIET = 0.005;

/**
 * Plays pieces of sound at an even pace although the network delivers them unevenly.
 *
 * Every piece says where it belongs on the other side's clock, and playing runs behind that clock
 * by a delay. A piece that arrives too late makes the delay longer. When everything has arrived
 * earlier than necessary for a while, the delay is shortened again, by leaving out silence and by
 * playing slightly faster than anyone can hear; that also evens out two sound cards that do not
 * run at exactly the same speed. Missing sound is covered by the last bit of voice, fading out.
 */
export class JitterBuffer {
  constructor() {
    /** Pieces waiting to be played, in order. */
    this.pieces = [];
    /** The position on the other side's clock to be played next; null until something arrives. */
    this.next = null;
    /** By how much the delay is longer than it needs to be. */
    this.spare = 0;
    /** The least time that any piece had left when it arrived: now, and in earlier periods. */
    this.least = Infinity;
    this.earlier = [];
    this.periodEnd = 0;
    /** What has been played, for covering a gap: a ring of HISTORY samples. */
    this.history = new Float32Array(HISTORY);
    this.written = 0;
    /** Samples covered so far in this gap (0: real sound is playing), and with what. */
    this.gap = FADE;
    this.cover = new Float32Array(1);
    /** How far going back to real sound has got. */
    this.blended = 0;
    // Playing slightly faster or slower means playing between two samples.
    this.from = 0;
    this.to = 0;
    this.between = 0;
  }

  /** Adds a piece that belongs at position `at`. Pieces have to be added in order. */
  push(at, samples) {
    const early = this.next === null ? -Infinity : at - this.next;
    if (early < 0 || early > LONGEST) {
      // Too late, or far too early. The other side's clock can also start over somewhere else.
      const slightlyLate = early < 0 && early > -LONGEST;
      this.jump(at - (slightlyLate ? MARGIN : START));
      this.periodEnd = at + PERIOD;
    }
    const last = this.pieces.at(-1);
    if (last && at < last.at + last.samples.length) {
      if (early > -LONGEST) return; // Twice the same.
      this.pieces = [];
    }
    this.pieces.push({ at, samples });

    this.least = Math.min(this.least, at - this.next);
    if (at >= this.periodEnd) {
      this.earlier = [...this.earlier, this.least].slice(-PERIODS);
      if (this.earlier.length === PERIODS) this.spare = Math.min(...this.earlier) - MARGIN;
      this.least = Infinity;
      this.periodEnd = at + PERIOD;
    }
  }

  /** Takes note that playing has caught up with the other side by so many samples. */
  shorten(samples) {
    this.spare -= samples;
    this.least -= samples;
    this.earlier = this.earlier.map((least) => least - samples);
  }

  /** Goes on playing from another position. */
  jump(position) {
    if (this.gap === 0) this.startCover();
    this.blended = 0;
    this.next = position;
    this.spare = 0;
    this.least = Infinity;
    this.earlier = [];
  }

  /** Fills `output` with what is to be played now. */
  pull(output) {
    let speed = 1;
    if (this.spare > SLACK) speed = this.spare > ms(200) ? 1.03 : 1.01;
    else if (this.spare < 0) speed = 0.995;
    if (speed !== 1) this.shorten((speed - 1) * output.length);
    for (let i = 0; i < output.length; i++) {
      output[i] = this.from + (this.to - this.from) * this.between;
      this.between += speed;
      while (this.between >= 1) {
        this.between -= 1;
        this.from = this.to;
        this.to = this.sample();
      }
    }
  }

  /** The sample at the next position. */
  sample() {
    if (this.next === null) return 0;
    let piece = this.pieces[0];
    while (piece) {
      const { length } = piece.samples;
      if (piece.at + length > this.next) {
        const skip = this.spare > length && piece.at === this.next && piece.samples.every((s) => Math.abs(s) < QUIET);
        if (!skip) break;
        this.next += length;
        this.shorten(length);
      }
      this.pieces.shift();
      piece = this.pieces[0];
    }

    let value;
    if (piece && piece.at <= this.next) {
      value = piece.samples[this.next - piece.at];
      if (this.gap > 0) {
        const share = ++this.blended / BLEND;
        value = value * share + this.covered() * (1 - share);
        if (share >= 1) this.gap = 0;
      }
    } else {
      if (this.gap === 0) this.startCover();
      this.blended = 0;
      value = this.covered();
    }
    this.next++;
    this.history[this.written++ % HISTORY] = value;
    return value;
  }

  covered() {
    const strength = 1 - this.gap / FADE;
    const value = strength > 0 ? this.cover[this.gap % this.cover.length] * strength : 0;
    this.gap++;
    return value;
  }

  /** Prepares to cover a gap with the last vibration of the voice, over and over. */
  startCover() {
    const start = this.written % HISTORY;
    const past = new Float32Array(HISTORY);
    past.set(this.history.subarray(start));
    past.set(this.history.subarray(0, start), HISTORY - start);
    // Compares the end of the sound with what came before: it matches best one vibration earlier.
    let period = LONGEST_PERIOD;
    let best = 0;
    for (let lag = SHORTEST_PERIOD; lag <= LONGEST_PERIOD; lag += 2) {
      let match = 0;
      let energy = 1e-9;
      for (let i = HISTORY - ms(10); i < HISTORY; i += 2) {
        match += past[i] * past[i - lag];
        energy += past[i - lag] ** 2;
      }
      const score = match / Math.sqrt(energy);
      if (score > best) [best, period] = [score, lag];
    }
    this.cover = past.subarray(HISTORY - period);
    this.gap = 0;
  }
}

class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.piece = new Float32Array(ms(20));
    this.filled = 0;
  }

  process([input], [output]) {
    // Without a microphone there is no input; silence then keeps the call going.
    const samples = input[0];
    for (let i = 0; i < output[0].length; i++) {
      this.piece[this.filled++] = samples ? samples[i] : 0;
      if (this.filled === this.piece.length) {
        this.port.postMessage(this.piece);
        this.filled = 0;
      }
    }
    return true;
  }
}

class Player extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new JitterBuffer();
    this.port.onmessage = ({ data }) => this.buffer.push(data.at, data.samples);
  }

  process(_inputs, [output]) {
    this.buffer.pull(output[0]);
    return true;
  }
}

registerProcessor("call-recorder", Recorder);
registerProcessor("call-player", Player);
