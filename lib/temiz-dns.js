import { Resolver, lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Turkish providers answer DNS questions for blocked sites with their warning
 * page. Engelsiz asks the computer's own DNS first; when the answer is a
 * warning page it asks Yandex's public resolver on port 1253, which those
 * providers leave alone, and then Cloudflare's DNS over HTTPS.
 */
export const CLEAN_DNS_SERVERS = ["77.88.8.8:1253", "77.88.8.1:1253"];
const DOH_URL = "https://1.1.1.1/dns-query";
/** Warning pages seen so far; Türk Telekom's is known, others are learned at start. */
const blockPages = new Set(["195.175.254.2"]);
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 10 * 60_000;

/**
 * @typedef {{ address: string, ttl: number }} AddressAnswer  ttl in seconds
 * @typedef {(host: string) => Promise<readonly AddressAnswer[]>} AddressSource
 */

/** @param {string} address */
export function rememberBlockPage(address) {
  blockPages.add(address);
}

/** True for a provider's warning page. @param {string} address */
export function isBlockPage(address) {
  return blockPages.has(address);
}

/**
 * Asks the given DNS servers directly (the provider's, saved before Engelsiz
 * became the computer's DNS), not the computer's DNS setting.
 * @param {string[]} servers
 * @returns {AddressSource}
 */
export function serverSource(servers) {
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  resolver.setServers(servers);
  return async (host) => await resolver.resolve4(host, { ttl: true });
}

/**
 * A real public IPv4 address: not a warning page, not private, not loopback.
 * @param {string} address
 */
export function usableAddress(address) {
  if (isIP(address) !== 4 || blockPages.has(address)) return false;
  const [a = 0, b = 0] = address.split(".").map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/** The computer's own DNS (the internet provider's, unless changed). @returns {AddressSource} */
export function systemSource() {
  return async (host) =>
    (await lookup(host, { all: true, family: 4 })).map((answer) => ({
      address: answer.address,
      ttl: 60,
    }));
}

/** @returns {AddressSource} */
export function yandexSource() {
  const resolver = new Resolver({ timeout: 2_000, tries: 2 });
  resolver.setServers(CLEAN_DNS_SERVERS);
  return async (host) => await resolver.resolve4(host, { ttl: true });
}

/** @returns {AddressSource} */
export function dohSource(fetchImpl = fetch) {
  return async (host) => {
    const response = await fetchImpl(`${DOH_URL}?name=${encodeURIComponent(host)}&type=A`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) throw new Error(`DNS over HTTPS answered ${String(response.status)}`);
    const body = await response.json();
    if (!Array.isArray(body?.Answer)) return [];
    return body.Answer.flatMap((record) =>
      record?.type === 1 && typeof record.data === "string"
        ? [{ address: record.data, ttl: typeof record.TTL === "number" ? record.TTL : 300 }]
        : [],
    );
  };
}

const prefix16 = (address) => address.split(".").slice(0, 2).join(".");

/**
 * Asks the computer's DNS and the clean DNS about sites known to be blocked.
 * A computer answer far from every clean answer (another /16) is the
 * provider's warning page; it is remembered so other blocked sites are
 * recognised too. Returns the addresses learned.
 * @param {{ hosts?: string[], system?: AddressSource, clean?: AddressSource }} [options]
 */
export async function learnBlockPages(options = {}) {
  const hosts = options.hosts ?? ["discord.com", "www.roblox.com"];
  const system = options.system ?? systemSource();
  const clean = options.clean ?? yandexSource();
  const learned = [];
  for (const host of hosts) {
    let mine;
    let real;
    try {
      [mine, real] = await Promise.all([system(host), clean(host)]);
    } catch {
      continue;
    }
    const realBlocks = new Set(real.map((answer) => prefix16(answer.address)));
    if (realBlocks.size === 0) continue;
    for (const { address } of mine) {
      if (isIP(address) === 4 && !realBlocks.has(prefix16(address)) && !blockPages.has(address)) {
        blockPages.add(address);
        learned.push(address);
      }
    }
  }
  return learned;
}

/** Finds a site's real IPv4 address, around the provider's DNS block when there is one. */
export class CleanResolver {
  #sources;
  #now;
  #cache = new Map();
  #inFlight = new Map();
  #blocked = new Set();
  #turn = 0;

  /** @param {{ sources?: AddressSource[], now?: () => number }} [options] */
  constructor(options = {}) {
    this.#sources = options.sources ?? [systemSource(), yandexSource(), dohSource()];
    this.#now = options.now ?? Date.now;
  }

  /**
   * True when the first source (the computer's DNS) had no real answer for
   * this name: the site is blocked and Engelsiz found it another way.
   * @param {string} host
   */
  wasBlocked(host) {
    return this.#blocked.has(host.toLowerCase());
  }

  /**
   * @param {string} host
   * @returns {Promise<string>}
   */
  async lookup(host) {
    if (isIP(host) !== 0) return host;
    const name = host.toLowerCase();
    const cached = this.#cache.get(name);
    const addresses =
      cached !== undefined && cached.expiresAtMs > this.#now()
        ? cached.addresses
        : await this.#ask(name);
    this.#turn += 1;
    return addresses[this.#turn % addresses.length] ?? addresses[0] ?? host;
  }

  #ask(name) {
    const running = this.#inFlight.get(name);
    if (running !== undefined) return running;
    const asking = this.#askSources(name).finally(() => this.#inFlight.delete(name));
    this.#inFlight.set(name, asking);
    return asking;
  }

  async #askSources(name) {
    // Only an answer without a real address (the warning page) means blocked; a computer
    // DNS that did not answer in time says nothing (google.com showed up as "blocked").
    let refused = false;
    for (const [index, source] of this.#sources.entries()) {
      let answers;
      try {
        answers = await source(name);
      } catch {
        continue;
      }
      const usable = answers.filter((answer) => usableAddress(answer.address));
      if (usable.length === 0) {
        if (index === 0) refused = true;
        continue;
      }
      if (refused) this.#blocked.add(name);
      const ttlMs = Math.min(...usable.map((answer) => answer.ttl * 1_000));
      const addresses = [...new Set(usable.map((answer) => answer.address))];
      this.#cache.set(name, {
        addresses,
        expiresAtMs: this.#now() + Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlMs)),
      });
      return addresses;
    }
    throw new Error(`no clean address for ${name}`);
  }
}
