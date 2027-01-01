import net from "node:net";

import { FirstRecordSplitter, PacedWriter } from "./kayit-bolucu.js";

const MAX_EARLY_BYTES = 64 * 1024;

/**
 * Connects a client to a site at `address` and carries the bytes both ways.
 * The client's TLS greeting goes out split in two records (so the
 * provider's filter cannot read the site name); a site that refuses the
 * split greeting (a TLS alert, or hanging up before answering) gets the same
 * greeting once more in one piece.
 *
 * @param {{
 *   client: net.Socket,
 *   host: string,
 *   port: number,
 *   address: string,
 *   initial?: Buffer[],
 *   onEstablished?: () => void,
 *   onConnectFailed?: () => void,
 *   onTunnel?: (host: string) => void,
 *   onProblem?: (host: string, error: unknown) => void,
 *   onRetry?: (host: string) => void,
 *   method?: import("./kayit-bolucu.js").Method,
 * }} options  `initial`: bytes the client already sent; `onEstablished` runs once the
 *   site connection is up (the proxy answers "200" there); `method`: how to split the
 *   greeting (the first of METHODS by default).
 */
export function bridge(options) {
  const { client, host, port, address } = options;
  // What the client sent before the site's first answer (its TLS greeting),
  // kept so the greeting can be sent again unsplit.
  const early = [];
  let earlyBytes = 0;
  let answered = false;
  let retried = false;
  let established = false;
  let clientEnded = false;
  /** @type {{ socket: net.Socket, send: (chunk: Buffer) => void, finish: () => void } | undefined} */
  let current;

  const remember = (chunk) => {
    if (answered || earlyBytes >= MAX_EARLY_BYTES) return false;
    early.push(chunk);
    earlyBytes += chunk.length;
    return true;
  };

  const open = (split) => {
    const socket = net.connect({ host: address, port });
    socket.setNoDelay(true);
    const splitter = split ? new FirstRecordSplitter(host, options.method) : undefined;
    const writer = new PacedWriter(socket);
    const written = (flushed) => {
      if (!flushed) client.pause();
    };
    const link = {
      socket,
      send: (chunk) => {
        writer.send(splitter === undefined ? [chunk] : splitter.push(chunk), written);
      },
      finish: () => {
        writer.send(splitter?.flush() ?? [], written);
        writer.end();
      },
    };
    current = link;
    const mine = () => current === link;
    const refused = () => mine() && split && !answered && established && !retried;
    socket.on("drain", () => client.resume());
    socket.once("connect", () => {
      if (!mine()) return;
      if (!established) {
        established = true;
        options.onEstablished?.();
      }
      for (const chunk of early) link.send(chunk);
      if (clientEnded) link.finish();
    });
    socket.on("data", (data) => {
      if (!mine()) return;
      if (!answered) {
        if (data[0] === 0x15 && refused()) {
          retry();
          return;
        }
        answered = true;
        early.length = 0;
        options.onTunnel?.(host);
      }
      if (!client.write(data)) socket.pause();
    });
    socket.on("error", (error) => {
      if (!mine()) return;
      if (refused()) {
        retry();
        return;
      }
      options.onProblem?.(host, error);
      if (established) client.destroy();
      else if (options.onConnectFailed !== undefined) options.onConnectFailed();
      else client.destroy();
    });
    socket.on("close", () => {
      if (!mine()) return;
      if (refused()) {
        retry();
        return;
      }
      client.end();
    });
  };

  const retry = () => {
    retried = true;
    const old = current?.socket;
    options.onRetry?.(host);
    open(false);
    old?.destroy();
  };

  for (const chunk of options.initial ?? []) remember(chunk);
  client.on("error", () => client.destroy());
  client.on("data", (chunk) => {
    const kept = remember(chunk);
    // A connection still opening sends what was kept once it is up.
    if (current !== undefined && (!current.socket.connecting || !kept)) current.send(chunk);
  });
  client.on("drain", () => current?.socket.resume());
  client.once("end", () => {
    clientEnded = true;
    current?.finish();
  });
  client.once("close", () => current?.socket.destroy());
  open(true);
  client.resume();
}
