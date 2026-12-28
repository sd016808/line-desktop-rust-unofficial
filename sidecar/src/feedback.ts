// Reports to and from LINE's group call server about which packets arrived, and when.
//
// The server adjusts what it sends to these reports, five a second. Once it has had one it counts
// on more, and holds its sound back when none come. linejs sends a single recorded report and then
// no more, so this module writes real ones. All numbers have their highest byte first:
//   8b cd, length in words - 1 (16 bits), receiver id (32), the same again, time (32), number of
//   the report (16), time since the last report (16), and then for each stream:
//   stream id (32), number of packets (16), number of the first one (16), one entry per packet,
//   zeros up to a multiple of 4 bytes.
// An entry is 01 for a lost packet; otherwise it holds the time since the packet before it, or for
// the first one since the last report. Times are in milliseconds. None of this is encrypted.

const HEADER = 20;
/** With more entries than this in one report, the older ones are left out. */
const MAX_ENTRIES = 250;
/** Packet numbers do not jump this far, unless the server starts over somewhere else. */
const JUMP = 1000;
/** Packets that repair lost ones have this payload type, and are counted separately. */
export const REPAIR_TYPE = 127;

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
/** How far `seq` is after `other`, when 16-bit numbers start over. */
const after = (seq: number, other: number) => ((seq - other) << 16) >> 16;

/** Whether a packet is a report of this kind. */
export function isFeedback(packet: Uint8Array): boolean {
  return packet.length >= HEADER && packet[0] === 0x8b && packet[1] === 0xcd;
}

/** Packets of one kind, which are numbered on their own. */
interface Stream {
  ssrc: number;
  accepts: (payloadType: number) => boolean;
  /** The packet that arrived last, and the last one reported. */
  newest?: number;
  last?: number;
  /** What has arrived since then: number and time. */
  arrived: Map<number, number>;
}

export interface Streams {
  /** The server's id for this side as a receiver. */
  receiver: number;
  audio: number;
  data: number;
}

/** Keeps track of what arrives from the server and writes the reports about it. */
export class Reception {
  #receiver: number;
  #streams: Stream[];
  #start: number;
  #previous: number;
  #reports = 0;
  #any = false;

  constructor({ receiver, audio, data }: Streams, now: number) {
    const stream = (ssrc: number, accepts: Stream["accepts"]): Stream => ({ ssrc, accepts, arrived: new Map() });
    this.#receiver = receiver;
    // The server matches them by their order.
    this.#streams = [
      stream(data, () => true),
      stream(audio, (type) => type !== REPAIR_TYPE),
      stream(audio, (type) => type === REPAIR_TYPE),
    ];
    this.#start = this.#previous = now;
  }

  /** Takes note of a packet; `now` is in whole milliseconds. */
  received(packet: Uint8Array, now: number): void {
    if (packet.length < 12 || packet[0] >> 6 !== 2) return;
    const seq = view(packet).getUint16(2);
    const ssrc = view(packet).getUint32(8);
    const stream = this.#streams.find((s) => s.ssrc === ssrc && s.accepts(packet[1] & 0x7f));
    if (!stream) return;
    if (stream.newest !== undefined && Math.abs(after(seq, stream.newest)) > JUMP) {
      stream.last = undefined;
      stream.arrived.clear();
    }
    stream.newest = seq;
    // One that was already reported as lost, or that comes twice, is left out.
    if ((stream.last !== undefined && after(seq, stream.last) <= 0) || stream.arrived.has(seq)) return;
    stream.arrived.set(seq, now);
    this.#any = true;
  }

  /** The next report, due every 200 ms; null as long as nothing has arrived. */
  report(now: number): Uint8Array | null {
    const previous = this.#previous;
    this.#previous = now;
    if (!this.#any) return null;
    const body = this.#streams.flatMap((stream) => reportOn(stream, previous));
    const packet = new Uint8Array(HEADER + body.length);
    const at = view(packet);
    packet.set([0x8b, 0xcd]);
    at.setUint16(2, packet.length / 4 - 1);
    at.setUint32(4, this.#receiver);
    at.setUint32(8, this.#receiver);
    at.setUint32(12, now - this.#start);
    at.setUint16(16, ++this.#reports);
    at.setUint16(18, Math.min(now - previous, 0xffff));
    packet.set(body, HEADER);
    return packet;
  }
}

function reportOn(stream: Stream, since: number): number[] {
  const { ssrc, arrived } = stream;
  const word = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
  if (!arrived.size) return [...word(ssrc), ...word(stream.last ?? 0)];
  const [some] = arrived.keys();
  const order = [...arrived.keys()].sort((a, b) => after(a, some) - after(b, some));
  const last = order.at(-1)!;
  const count = Math.min(after(last, order[0]) + 1, MAX_ENTRIES);
  const first = (last - count + 1) & 0xffff;
  const entries: number[] = [];
  let before = since;
  for (let i = 0; i < count; i++) {
    const time = arrived.get((first + i) & 0xffff);
    if (time === undefined) {
      entries.push(1);
      continue;
    }
    entries.push(...entryFor(time - before));
    before = time;
  }
  while (entries.length % 4) entries.push(0);
  stream.last = last;
  arrived.clear();
  return [...word(ssrc), ...word(((count << 16) | first) >>> 0), ...entries];
}

function entryFor(time: number): number[] {
  if (time >= 0 && time < 64) return [((time & 15) << 4) | ((time >> 1) & 8) | ((time >> 3) & 4)];
  const size = Math.min(Math.abs(time), 0xfff);
  return [((size >> 8) << 4) | (time < 0 ? 8 : 0) | 2, size & 255];
}

/** What the server says about one of our streams in a report. */
export interface Received {
  ssrc: number;
  arrived: number;
  lost: number;
}

/** Reads a report from the server. */
export function readFeedback(packet: Uint8Array): Received[] {
  const out: Received[] = [];
  const at = view(packet);
  let pos = HEADER;
  while (pos + 8 <= packet.length) {
    const entry = { ssrc: at.getUint32(pos), arrived: 0, lost: 0 };
    const count = at.getUint16(pos + 4);
    pos += 8;
    for (let i = 0; i < count && pos < packet.length; i++) {
      const first = packet[pos++];
      if (first === 1) {
        entry.lost++;
        continue;
      }
      entry.arrived++;
      if (first & 2) pos++;
    }
    pos = Math.ceil(pos / 4) * 4;
    out.push(entry);
  }
  return out;
}
