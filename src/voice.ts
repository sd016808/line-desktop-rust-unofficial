// Tells talking from the noise around it. In a group's call LINE only plays the people who are
// talking, and it relies on every app to say so for its own microphone.

/** How loud a piece of sound is in decibels: 0 is the loudest there is, -127 is nothing at all. */
export function loudness(samples: Float32Array): number {
  let power = 0;
  for (const sample of samples) power += sample * sample;
  return Math.max(-127, 10 * Math.log10(power / samples.length));
}

/** Quieter than this is no microphone at all, and says nothing about the noise. */
const NOTHING = -100;
/** Somebody is talking when it is louder than the noise by this much... */
const ABOVE_NOISE = 10;
/** ...but always when it is this loud, and never when it is this quiet. */
const LOUD = -35;
const FAINT = -55;
/** Talking goes on for this many pieces of 20 ms after the last loud one, so words keep their ends. */
const HOLD = 15;
/** The noise may get louder by this much per piece. It is slow, so that talking does not count. */
const RISE = 0.05;

export class VoiceDetector {
  #noise = 0;
  #hold = 0;

  /** Takes the loudness of the next 20 ms, and says whether somebody is talking. */
  hear(level: number): boolean {
    if (level > NOTHING) this.#noise = Math.min(level, this.#noise + RISE);
    const enough = Math.max(FAINT, Math.min(LOUD, this.#noise + ABOVE_NOISE));
    if (level > enough) this.#hold = HOLD;
    else if (this.#hold > 0) this.#hold--;
    return this.#hold > 0;
  }
}
