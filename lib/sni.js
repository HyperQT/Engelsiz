import { once } from "node:events";
import net from "node:net";

import { bridge } from "./kopru.js";

const CRLF = String.fromCharCode(13, 10);
const MAX_HELLO_BYTES = 16 * 1024 + 5;
const WAIT_MS = 10_000;

/**
 * Other ports Cloudflare serves HTTPS on. Discord's voice servers use them
 * ("wss://c-otp02-….discord.media:2096/"); a redirected name connects to
 * Engelsiz on the same port, so Engelsiz has to be there too.
 */
export const OTHER_HTTPS_PORTS = Object.freeze([2053, 2083, 2087, 2096, 8443]);

/**
 * The site name a TLS greeting asks for (its "server name" extension).
 * @param {Buffer} data  the client's first bytes, from the record header on
 * @returns {string | undefined}
 */
export function readServerName(data) {
  if (data.length < 9 || data[0] !== 0x16 || data[5] !== 0x01) return undefined;
  const end = Math.min(data.length, 5 + data.readUInt16BE(3));
  let at = 9 + 2 + 32; // handshake header, client version, random
  if (at + 1 > end) return undefined;
  at += 1 + data[at]; // session id
  if (at + 2 > end) return undefined;
  at += 2 + data.readUInt16BE(at); // cipher suites
  if (at + 1 > end) return undefined;
  at += 1 + data[at]; // compression methods
  if (at + 2 > end) return undefined;
  const extensionsEnd = Math.min(end, at + 2 + data.readUInt16BE(at));
  at += 2;
  while (at + 4 <= extensionsEnd) {
    const type = data.readUInt16BE(at);
    const length = data.readUInt16BE(at + 2);
    at += 4;
    if (type === 0 && at + 5 <= extensionsEnd) {
      // server_name list: list length, name type (0 = host name), name length, name
      const nameLength = data.readUInt16BE(at + 3);
      if (data[at + 2] !== 0 || at + 5 + nameLength > extensionsEnd) return undefined;
      return data.toString("latin1", at + 5, at + 5 + nameLength).toLowerCase();
    }
    at += length;
  }
  return undefined;
}

/** True once `data` holds the whole first TLS record (or clearly is not TLS). */
function greetingComplete(data) {
  if (data.length < 5) return false;
  if (data[0] !== 0x16) return true;
  return data.length >= 5 + data.readUInt16BE(3) || data.length >= MAX_HELLO_BYTES;
}

/**
 * Where programs land when Engelsiz's DNS gave them its own address for a
 * blocked site: on port 443 it reads the site name from the TLS greeting and
 * connects to the real site the Engelsiz way; on port 80 it sends the
 * program to the HTTPS address.
 */
export class SniProxy {
  #options;
  #servers = [];
  #otherServers = [];
  #sockets = new Set();

  /**
   * @param {{
   *   host: string,
   *   httpsPort?: number,
   *   httpPort?: number,
   *   otherHttpsPorts?: readonly number[],
   *   resolver: { lookup(host: string): Promise<string> },
   *   realPorts?: { https: number },
   *   onTunnel?: (host: string) => void,
   *   onProblem?: (host: string, error: unknown) => void,
   *   onRetry?: (host: string) => void,
   *   method?: () => import("./kayit-bolucu.js").Method,
   * }} options  `otherHttpsPorts`: more HTTPS ports to listen on, each opening the site on
   *   the same port (skipped when taken); `realPorts`: the site port to connect to (tests
   *   point it elsewhere); `method`: the way to split greetings, asked for each connection.
   */
  constructor(options) {
    this.#options = options;
  }

  get httpsPort() {
    return this.#servers[0]?.address()?.port ?? this.#options.httpsPort ?? 443;
  }

  get httpPort() {
    return this.#servers[1]?.address()?.port ?? this.#options.httpPort ?? 80;
  }

  /** False when another program (a web server) has the plain HTTP port. */
  get httpOpen() {
    return this.#servers[1] !== undefined;
  }

  /** The other HTTPS ports it got (one taken by another program is left out). */
  get otherHttpsPorts() {
    return this.#otherServers.map((server) => server.address().port);
  }

  async start() {
    const https = net.createServer((client) => this.#https(client, 443));
    const http = net.createServer((client) => this.#http(client));
    await this.#listen(https, this.#options.httpsPort ?? 443);
    this.#servers.push(https);
    try {
      await this.#listen(http, this.#options.httpPort ?? 80);
      this.#servers.push(http);
    } catch {
      // Only old "http://" links need it; everything else goes to port 443.
      http.close();
    }
    for (const port of this.#options.otherHttpsPorts ?? []) {
      const server = net.createServer((client) => this.#https(client, port));
      try {
        await this.#listen(server, port);
        this.#otherServers.push(server);
      } catch {
        // Only a bonus: sites on port 443 still open.
        server.close();
      }
    }
  }

  async #listen(server, port) {
    server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
    server.listen(port, this.#options.host);
    await once(server, "listening");
  }

  async stop() {
    for (const socket of this.#sockets) socket.destroy();
    for (const server of [...this.#servers.splice(0), ...this.#otherServers.splice(0)])
      server.close();
  }

  /** Reads the client's first bytes until `done` says enough, then hands them over. */
  #collect(client, done, then) {
    let data = Buffer.alloc(0);
    const timer = setTimeout(() => client.destroy(), WAIT_MS);
    const onData = (chunk) => {
      data = Buffer.concat([data, chunk]);
      if (!done(data)) return;
      clearTimeout(timer);
      client.off("data", onData);
      client.pause();
      void then(data);
    };
    client.on("error", () => client.destroy());
    client.once("close", () => clearTimeout(timer));
    client.on("data", onData);
  }

  /** @param {number} port  the site port the program meant (where it reached Engelsiz) */
  #https(client, port) {
    client.setNoDelay(true);
    this.#collect(client, greetingComplete, async (data) => {
      const host = readServerName(data);
      if (host === undefined) {
        client.destroy();
        return;
      }
      await this.#connect(client, host, this.#options.realPorts?.https ?? port, data);
    });
  }

  /**
   * Plain HTTP to a blocked site cannot pass: the provider reads the Host line
   * in the clear. The program is sent to the same address over HTTPS instead,
   * which Engelsiz can open.
   */
  #http(client) {
    this.#collect(
      client,
      (data) => data.includes(`${CRLF}${CRLF}`) || data.length > 16 * 1024,
      async (data) => {
        const head = data.toString("latin1").split(`${CRLF}${CRLF}`)[0] ?? "";
        const [requestLine = "", ...lines] = head.split(CRLF);
        const line = lines.find((text) => text.toLowerCase().startsWith("host:"));
        const host = line?.slice(5).trim().split(":")[0]?.toLowerCase();
        const path = requestLine.split(" ")[1] ?? "/";
        if (host === undefined || host.length === 0 || !path.startsWith("/")) {
          client.destroy();
          return;
        }
        client.end(
          [
            "HTTP/1.1 301 Moved Permanently",
            `Location: https://${host}${path}`,
            "Content-Length: 0",
            "Connection: close",
            "",
            "",
          ].join(CRLF),
        );
      },
    );
  }

  async #connect(client, host, port, data) {
    let address;
    try {
      address = await this.#options.resolver.lookup(host);
    } catch (error) {
      this.#options.onProblem?.(host, error);
      client.destroy();
      return;
    }
    if (client.destroyed) return;
    bridge({
      client,
      host,
      port,
      address,
      initial: [data],
      onTunnel: this.#options.onTunnel,
      onProblem: this.#options.onProblem,
      onRetry: this.#options.onRetry,
      method: this.#options.method?.(),
    });
  }
}
