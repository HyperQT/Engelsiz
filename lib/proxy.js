import { once } from "node:events";
import http from "node:http";
import { bridge } from "./kopru.js";
import { buildPac } from "./siteler.js";

const CRLF = String.fromCharCode(13, 10);
const reply = (status) => `HTTP/1.1 ${status}${CRLF}${CRLF}`;

/**
 * A small proxy on this computer. Programs that follow Windows' proxy
 * settings ask it to connect them to a site ("CONNECT discord.com:443"); it
 * finds the real address with clean DNS and splits the TLS greeting, so the
 * provider's filter lets the connection through. It also serves the
 * auto-config script at /proxy.pac.
 */
export class EngelsizProxy {
  #options;
  #server;
  #sockets = new Set();

  /**
   * @param {{
   *   host?: string,
   *   port: number,
   *   resolver: { lookup(host: string): Promise<string> },
   *   allowedPorts?: readonly number[],
   *   onTunnel?: (host: string) => void,
   *   onProblem?: (host: string, error: unknown) => void,
   *   onRetry?: (host: string) => void,
   *   method?: () => import("./kayit-bolucu.js").Method,
   *   api?: (path: string, params: URLSearchParams) => Promise<unknown>,
   *   apiKey?: string,
   * }} options  host defaults to 127.0.0.1 (only this computer); allowedPorts to web ports 443 and 80.
   *   `api` answers /api/… for the Engelsiz window, only to callers sending `apiKey` in the
   *   x-engelsiz header (a web page cannot add that header, so sites cannot drive it).
   *   `method`: the way to split greetings, asked for each connection.
   */
  constructor(options) {
    this.#options = options;
    this.#server = http.createServer((request, response) => this.#request(request, response));
    this.#server.on("connect", (request, socket, head) => {
      void this.#tunnel(request, socket, head);
    });
    this.#server.on("connection", (socket) => {
      this.#sockets.add(socket);
      socket.once("close", () => this.#sockets.delete(socket));
    });
  }

  get host() {
    return this.#options.host ?? "127.0.0.1";
  }

  /** The port it listens on (useful when started on port 0). */
  get port() {
    const address = this.#server.address();
    return typeof address === "object" && address !== null ? address.port : this.#options.port;
  }

  get pacUrl() {
    return `http://${this.host}:${String(this.port)}/proxy.pac`;
  }

  async start() {
    this.#server.listen(this.#options.port, this.host);
    await once(this.#server, "listening");
  }

  async stop() {
    for (const socket of this.#sockets) socket.destroy();
    this.#server.close();
    await once(this.#server, "close");
  }

  #request(request, response) {
    const url = request.url ?? "/";
    if (!url.startsWith("/")) {
      this.#forward(request, response, url);
      return;
    }
    const path = url.split("?")[0];
    if (path.startsWith("/api/")) {
      void this.#answerApi(request, response, path, url);
      return;
    }
    if (path === "/proxy.pac") {
      response.writeHead(200, {
        "content-type": "application/x-ns-proxy-autoconfig",
        "cache-control": "no-store",
      });
      response.end(buildPac(`${this.host}:${String(this.port)}`));
      return;
    }
    if (path === "/") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end(`Engelsiz çalışıyor. Otomatik ayar adresi: ${this.pacUrl}${CRLF}`);
      return;
    }
    response.writeHead(404).end();
  }

  async #answerApi(request, response, path, url) {
    const { api, apiKey } = this.#options;
    if (api === undefined || apiKey === undefined || request.headers["x-engelsiz"] !== apiKey) {
      response.writeHead(403).end();
      return;
    }
    let body;
    try {
      body = await api(path, new URL(url, "http://127.0.0.1").searchParams);
    } catch {
      body = undefined;
    }
    if (body === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    response.end(JSON.stringify(body));
  }

  /** A plain-HTTP request sent to the proxy ("GET http://site/path"). */
  #forward(request, response, url) {
    let target;
    try {
      target = new URL(url);
    } catch {
      response.writeHead(400).end();
      return;
    }
    const port = Number(target.port || 80);
    if (target.protocol !== "http:" || !this.#allowed(port)) {
      response.writeHead(403).end();
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = http.request(
      {
        host: target.hostname,
        port,
        path: `${target.pathname}${target.search}`,
        method: request.method,
        headers: { ...headers, connection: "close" },
        agent: false,
        lookup: (hostname, options, callback) => {
          this.#options.resolver.lookup(hostname).then(
            (address) =>
              options.all === true
                ? callback(null, [{ address, family: 4 }])
                : callback(null, address, 4),
            (error) => callback(error, "", 4),
          );
        },
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", (error) => {
      this.#options.onProblem?.(target.hostname, error);
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.once("error", () => upstream.destroy());
    request.pipe(upstream);
  }

  async #tunnel(request, client, head) {
    client.on("error", () => client.destroy());
    const target = parseTarget(request.url ?? "");
    if (target === undefined || !this.#allowed(target.port)) {
      client.end(reply("403 Forbidden"));
      return;
    }
    let address;
    try {
      address = await this.#options.resolver.lookup(target.host);
    } catch (error) {
      this.#options.onProblem?.(target.host, error);
      client.end(reply("502 Bad Gateway"));
      return;
    }
    if (client.destroyed) return;
    client.setNoDelay(true);
    bridge({
      client,
      host: target.host,
      port: target.port,
      address,
      initial: head.length > 0 ? [head] : [],
      onEstablished: () => client.write(reply("200 Connection Established")),
      onConnectFailed: () => client.end(reply("502 Bad Gateway")),
      onTunnel: this.#options.onTunnel,
      onProblem: this.#options.onProblem,
      onRetry: this.#options.onRetry,
      method: this.#options.method?.(),
    });
  }

  #allowed(port) {
    return (this.#options.allowedPorts ?? [443, 80]).includes(port);
  }
}

/**
 * "discord.com:443" or "[2001:db8::1]:443".
 * @param {string} value
 * @returns {{ host: string, port: number } | undefined}
 */
export function parseTarget(value) {
  const colon = value.lastIndexOf(":");
  if (colon <= 0) return undefined;
  const host = value.slice(0, colon).replace(/^[[]/u, "").replace(/[\]]$/u, "");
  const port = Number(value.slice(colon + 1));
  if (host.length === 0 || !Number.isInteger(port) || port < 1 || port > 65_535) return undefined;
  return { host: host.toLowerCase(), port };
}
