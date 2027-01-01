import https from "node:https";
import net from "node:net";
import { Duplex } from "node:stream";
import tls from "node:tls";

import { FirstRecordSplitter, PacedWriter } from "./kayit-bolucu.js";

/**
 * The raw connection a TLS socket runs over when a site is blocked: it finds
 * the site's real address itself and splits the TLS greeting on the way out.
 * Hand it to `tls.connect({ socket })`.
 */
export class BypassStream extends Duplex {
  #splitter;
  /** @type {net.Socket | undefined} */
  #raw;
  /** @type {PacedWriter | undefined} */
  #writer;
  #queue = [];
  #endRequested = false;
  #ended = false;

  /**
   * @param {{
   *   host: string,
   *   port: number,
   *   resolver: { lookup(host: string): Promise<string> },
   *   method?: import("./kayit-bolucu.js").Method,
   * }} options
   */
  constructor(options) {
    super();
    this.#splitter = new FirstRecordSplitter(options.host, options.method);
    options.resolver.lookup(options.host).then(
      (address) => this.#open(address, options.port),
      (error) => this.destroy(error instanceof Error ? error : new Error(String(error))),
    );
  }

  #open(address, port) {
    if (this.destroyed) return;
    const raw = net.connect({ host: address, port });
    raw.setNoDelay(true);
    raw.on("data", (data) => {
      if (!this.push(data)) raw.pause();
    });
    raw.once("end", () => this.#endReadable());
    raw.once("close", () => this.#endReadable());
    raw.once("error", (error) => this.destroy(error));
    this.#raw = raw;
    this.#writer = new PacedWriter(raw);
    for (const [chunk, callback] of this.#queue.splice(0)) this.#send(chunk, callback);
    if (this.#endRequested) this.#finish();
  }

  #endReadable() {
    if (this.#ended) return;
    this.#ended = true;
    this.push(null);
  }

  #send(chunk, callback) {
    this.#writer?.send(this.#splitter.push(chunk), () => callback());
  }

  #finish() {
    this.#writer?.send(this.#splitter.flush());
    this.#writer?.end();
  }

  _write(chunk, _encoding, callback) {
    if (this.#raw === undefined) this.#queue.push([chunk, callback]);
    else this.#send(chunk, callback);
  }

  _read() {
    this.#raw?.resume();
  }

  _final(callback) {
    if (this.#raw === undefined) this.#endRequested = true;
    else this.#finish();
    callback();
  }

  _destroy(error, callback) {
    this.#queue = [];
    this.#raw?.destroy();
    callback(error);
  }
}

/**
 * Opens `https://host/path` through a BypassStream and returns the HTTP
 * status: a quick "can we reach it?" check, with the given way of splitting.
 * @returns {Promise<number>}
 */
export function probe(host, path, resolver, timeoutMs = 8_000, method = undefined) {
  return new Promise((resolve, reject) => {
    const request = https.get(
      {
        host,
        path,
        // Without an agent Node would assume port 80 and send "Host: discord.com:80".
        defaultPort: 443,
        timeout: timeoutMs,
        // No agent: an agent would ignore createConnection and dial the blocked address itself.
        createConnection: () =>
          tls.connect({
            socket: new BypassStream({ host, port: 443, resolver, method }),
            servername: host,
          }),
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.once("timeout", () => request.destroy(new Error("timed out")));
    request.once("error", reject);
  });
}
