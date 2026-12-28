// The sound of a group call on the network. What comes in is read by call.ts, as in a call between
// two people. This module sends what is said here, and the reports that LINE's server wants.

import type { Socket } from "node:dgram";
import { errorMessage, log } from "./io.ts";
import { isFeedback, readFeedback, Reception, type Streams } from "./feedback.ts";
import { type Piece, Speech, type SpeechPacket } from "./speech.ts";

const REPORT_MS = 200;
/** Speech sends something every 420 ms at least, unless the microphone gives nothing. */
const SILENT_MS = 700;
const PIECE_MS = 20;

export interface GroupSoundOptions {
  /** The socket linejs has opened for the call. */
  socket: Socket;
  server: { host: string; port: number };
  /** What the server has assigned; without it there are no reports, and it does not count on any. */
  streams?: Streams;
  send: (packet: SpeechPacket) => void;
}

export class GroupSound {
  /** What the server says about the packets sent to it. */
  readonly delivered = { arrived: 0, lost: 0 };
  #options: GroupSoundOptions;
  #speech = new Speech();
  #reception?: Reception;
  #sentAt = Date.now();
  #timer: ReturnType<typeof setInterval>;
  /** Sends on the socket without going through linejs. */
  #transmit: (packet: Uint8Array) => void;

  constructor(options: GroupSoundOptions) {
    const { socket, server, streams } = options;
    this.#options = options;
    if (streams) this.#reception = new Reception(streams, Date.now());
    const send = socket.send.bind(socket) as (
      data: Uint8Array,
      port: number,
      host: string,
      done: (error: Error | null) => void,
    ) => void;
    // The report linejs has recorded would be wrong, and no second one would follow.
    socket.send = ((...[data, port, host, done]: Parameters<typeof send>) => {
      if (isFeedback(data)) done(null);
      else send(data, port, host, done);
    }) as typeof socket.send;
    this.#transmit = (packet) => send(packet, server.port, server.host, () => {});
    socket.on("message", (data) => {
      if (!isFeedback(data)) return this.#reception?.received(data, Date.now());
      for (const { arrived, lost } of readFeedback(data)) {
        this.delivered.arrived += arrived;
        this.delivered.lost += lost;
      }
    });
    this.#timer = setInterval(() => this.#tick(), REPORT_MS);
  }

  /** Takes the next piece from the microphone. */
  say(piece: Piece): void {
    for (const packet of this.#speech.add(piece)) this.#send(packet);
  }

  close(): void {
    clearInterval(this.#timer);
  }

  #send(packet: SpeechPacket): void {
    this.#sentAt = Date.now();
    this.#options.send(packet);
  }

  #tick(): void {
    const now = Date.now();
    const silent = now - this.#sentAt;
    if (silent > SILENT_MS) this.#send(this.#speech.silence(Math.round(silent / PIECE_MS)));
    const report = this.#reception?.report(now);
    if (!report) return;
    try {
      this.#transmit(report);
    } catch (error) {
      // The socket is closed; the call ends for the same reason.
      log("沒辦法回報收到的封包：", errorMessage(error));
      this.close();
    }
  }
}
