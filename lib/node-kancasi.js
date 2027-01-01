import { syncBuiltinESMExports } from "node:module";
import tls from "node:tls";

import { BypassStream } from "./tunel.js";

/**
 * Makes this Node process open TLS connections to the chosen sites the
 * Engelsiz way. Libraries such as discord.js (REST over undici, the gateway
 * and voice over `ws`) and Node's own fetch connect through `tls.connect`,
 * so swapping it in place covers them without touching the program.
 * Returns a function that puts it back.
 *
 * @param {{ resolver: { lookup(host: string): Promise<string> }, shouldBypass(host: string): boolean }} options
 * @returns {() => void}
 */
export function installTlsBypass(options) {
  const original = tls.connect;
  const bypassing = function connect(...args) {
    const [first, second] = args;
    if (typeof first === "object" && first !== null) {
      const host = first.servername ?? first.host;
      if (
        first.socket === undefined &&
        typeof host === "string" &&
        host.length > 0 &&
        options.shouldBypass(host)
      ) {
        const socket = new BypassStream({
          host,
          port: first.port ?? 443,
          resolver: options.resolver,
        });
        const callback = typeof second === "function" ? second : undefined;
        return original({ ...first, socket, servername: host }, callback);
      }
    }
    return Reflect.apply(original, tls, args);
  };
  tls.connect = bypassing;
  syncBuiltinESMExports();
  return () => {
    if (tls.connect !== bypassing) return;
    tls.connect = original;
    syncBuiltinESMExports();
  };
}
