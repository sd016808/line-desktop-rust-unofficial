// deno.json puts this module in place of node:dgram inside linejs, which keeps the socket of a call
// to itself. Group calls need it, because LINE's server wants to be told what arrives (feedback.ts).

import dgram, { type Socket, type SocketOptions, type SocketType } from "node:dgram";

export * from "node:dgram";
export default dgram;

let latest: Socket | undefined;

/** The socket linejs opened last. */
export function latestSocket(): Socket | undefined {
  return latest;
}

export function createSocket(options: SocketOptions | SocketType): Socket {
  latest = dgram.createSocket(options as SocketOptions);
  return latest;
}
