import dgram from "node:dgram";
import { once } from "node:events";
import net from "node:net";

/**
 * A small DNS server for this computer. Every question goes to the usual
 * DNS servers (the internet provider's); when the answer for a name is the
 * provider's warning page, the name is blocked and the answer becomes
 * Engelsiz's own address instead, so the program connects to Engelsiz,
 * which opens the real site. Other answers pass through untouched.
 */

const TYPE_A = 1;
const TYPE_AAAA = 28;
const TYPE_HTTPS = 65;
const CLASS_IN = 1;
const BLOCKED_FOR_MS = 10 * 60_000;

/**
 * The single question of a DNS message.
 * @param {Buffer} message
 * @returns {{ id: number, flags: number, name: string, type: number, klass: number, end: number } | undefined}
 */
export function parseQuestion(message) {
  if (message.length < 12 || message.readUInt16BE(4) !== 1) return undefined;
  const labels = [];
  let offset = 12;
  for (;;) {
    const length = message[offset];
    if (length === undefined || (length & 0xc0) !== 0) return undefined;
    offset += 1;
    if (length === 0) break;
    if (offset + length > message.length) return undefined;
    labels.push(message.toString("latin1", offset, offset + length));
    offset += length;
  }
  if (offset + 4 > message.length) return undefined;
  return {
    id: message.readUInt16BE(0),
    flags: message.readUInt16BE(2),
    name: labels.join(".").toLowerCase(),
    type: message.readUInt16BE(offset),
    klass: message.readUInt16BE(offset + 2),
    end: offset + 4,
  };
}

/** Skips a (possibly compressed) name; returns the offset after it. */
function skipName(message, offset) {
  for (let guard = 0; guard < 128; guard += 1) {
    const length = message[offset];
    if (length === undefined) return -1;
    if ((length & 0xc0) === 0xc0) return offset + 2;
    if (length === 0) return offset + 1;
    offset += 1 + length;
  }
  return -1;
}

/**
 * The IPv4 addresses in a DNS answer (A records, whatever name they are for).
 * @param {Buffer} message
 * @returns {string[]}
 */
export function answerAddresses(message) {
  if (message.length < 12) return [];
  const questions = message.readUInt16BE(4);
  const answers = message.readUInt16BE(6);
  let offset = 12;
  for (let i = 0; i < questions; i += 1) {
    offset = skipName(message, offset);
    if (offset < 0) return [];
    offset += 4;
  }
  const found = [];
  for (let i = 0; i < answers; i += 1) {
    offset = skipName(message, offset);
    if (offset < 0 || offset + 10 > message.length) return found;
    const type = message.readUInt16BE(offset);
    const length = message.readUInt16BE(offset + 8);
    const data = offset + 10;
    if (data + length > message.length) return found;
    if (type === TYPE_A && length === 4) {
      found.push([...message.subarray(data, data + 4)].join("."));
    }
    offset = data + length;
  }
  return found;
}

/**
 * An answer to `query` with the given IPv4 addresses (none: "no such record").
 * @param {Buffer} query
 * @param {{ flags: number, end: number }} question
 * @param {string[]} addresses
 * @param {number} [ttl]
 * @param {number} [rcode]
 */
export function buildAnswer(query, question, addresses, ttl = 60, rcode = 0) {
  const header = Buffer.alloc(12);
  query.copy(header, 0, 0, 2);
  // Response, same opcode and "recursion desired", recursion available.
  header.writeUInt16BE(0x8000 | (question.flags & 0x7900) | 0x0080 | (rcode & 0x0f), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(addresses.length, 6);
  const records = addresses.map((address) => {
    const record = Buffer.alloc(16);
    record.writeUInt16BE(0xc00c, 0);
    record.writeUInt16BE(TYPE_A, 2);
    record.writeUInt16BE(CLASS_IN, 4);
    record.writeUInt32BE(ttl, 6);
    record.writeUInt16BE(4, 10);
    address.split(".").forEach((part, index) => {
      record[12 + index] = Number(part);
    });
    return record;
  });
  return Buffer.concat([header, query.subarray(12, question.end), ...records]);
}

/** A question for the A record of `name`. */
export function buildQuery(name, id) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const labels = name.split(".").filter((label) => label.length > 0);
  const parts = labels.map((label) =>
    Buffer.concat([Buffer.from([label.length]), Buffer.from(label, "latin1")]),
  );
  const tail = Buffer.alloc(5);
  tail.writeUInt16BE(TYPE_A, 1);
  tail.writeUInt16BE(CLASS_IN, 3);
  return Buffer.concat([header, ...parts, tail]);
}

/**
 * Sends `query` to each server in turn (port 53 over UDP) until one answers.
 * @param {string[]} servers
 * @param {Buffer} query
 * @param {number} timeoutMs
 * @returns {Promise<Buffer>}
 */
export async function askServers(servers, query, timeoutMs = 2_000) {
  for (const server of servers) {
    const [host, port = "53"] = server.split("#");
    try {
      return await askOne(host, Number(port), query, timeoutMs);
    } catch {
      // Next server.
    }
  }
  throw new Error("no DNS server answered");
}

function askOne(host, port, query, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
    const id = query.readUInt16BE(0);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("timed out"));
    }, timeoutMs);
    socket.on("error", (error) => {
      clearTimeout(timer);
      socket.close();
      reject(error);
    });
    socket.on("message", (message) => {
      if (message.length < 2 || message.readUInt16BE(0) !== id) return;
      clearTimeout(timer);
      socket.close();
      resolve(message);
    });
    socket.send(query, port, host);
  });
}

export class DnsServer {
  #options;
  #sockets = [];
  #tcp;
  #blocked = new Map();
  #nextId = 1;

  /**
   * @param {{
   *   upstream: string[],
   *   redirect: string,
   *   isBlockPage: (address: string) => boolean,
   *   alwaysBlocked?: (name: string) => boolean,
   *   hosts?: string[],
   *   port?: number,
   *   ask?: (query: Buffer) => Promise<Buffer>,
   *   now?: () => number,
   * }} options  `redirect`: Engelsiz's address given for blocked names; `hosts`: where it
   *   listens (127.0.0.1 and ::1); `ask` replaces the upstream servers in tests.
   */
  constructor(options) {
    this.#options = options;
  }

  get port() {
    return this.#tcp?.address()?.port ?? this.#options.port ?? 53;
  }

  async start() {
    const hosts = this.#options.hosts ?? ["127.0.0.1"];
    const port = this.#options.port ?? 53;
    for (const [index, host] of hosts.entries()) {
      const socket = dgram.createSocket(net.isIPv6(host) ? "udp6" : "udp4");
      socket.on("message", (message, from) => {
        void this.answer(message).then(
          (reply) => socket.send(reply, from.port, from.address),
          () => undefined,
        );
      });
      try {
        socket.bind(index === 0 ? port : this.port, host);
        await once(socket, "listening");
        this.#sockets.push(socket);
        if (index === 0 && this.#tcp === undefined)
          await this.#startTcp(host, socket.address().port);
      } catch (error) {
        socket.close();
        // The first address is required; ::1 is a bonus (IPv6 may be off).
        if (index === 0) throw error;
      }
    }
  }

  async #startTcp(host, port) {
    this.#tcp = net.createServer((socket) => {
      socket.on("error", () => socket.destroy());
      let pending = Buffer.alloc(0);
      socket.on("data", (data) => {
        pending = Buffer.concat([pending, data]);
        while (pending.length >= 2) {
          const length = pending.readUInt16BE(0);
          if (pending.length < 2 + length) break;
          const message = pending.subarray(2, 2 + length);
          pending = pending.subarray(2 + length);
          void this.answer(message).then(
            (reply) => {
              const size = Buffer.alloc(2);
              size.writeUInt16BE(reply.length);
              socket.write(Buffer.concat([size, reply]));
            },
            () => undefined,
          );
        }
      });
    });
    this.#tcp.listen(port, host);
    await once(this.#tcp, "listening");
  }

  async stop() {
    for (const socket of this.#sockets.splice(0)) socket.close();
    if (this.#tcp !== undefined) {
      this.#tcp.close();
      this.#tcp = undefined;
    }
  }

  /** True if `name` is known to be blocked right now. */
  isBlocked(name) {
    if (this.#options.alwaysBlocked?.(name) === true) return true;
    const until = this.#blocked.get(name);
    return until !== undefined && until > this.#now();
  }

  #now() {
    return (this.#options.now ?? Date.now)();
  }

  #ask(query) {
    return this.#options.ask !== undefined
      ? this.#options.ask(query)
      : askServers(this.#options.upstream, query);
  }

  /** Whether the usual DNS gives the warning page for `name` (asks with an A question). */
  async #checkName(name) {
    if (this.isBlocked(name)) return true;
    this.#nextId = (this.#nextId % 65_000) + 1;
    try {
      const reply = await this.#ask(buildQuery(name, this.#nextId));
      return this.#learn(name, answerAddresses(reply));
    } catch {
      return false;
    }
  }

  #learn(name, addresses) {
    if (!addresses.some((address) => this.#options.isBlockPage(address))) return false;
    this.#blocked.set(name, this.#now() + BLOCKED_FOR_MS);
    return true;
  }

  /**
   * The reply to one DNS message.
   * @param {Buffer} query
   * @returns {Promise<Buffer>}
   */
  async answer(query) {
    const question = parseQuestion(query);
    try {
      if (question === undefined || question.klass !== CLASS_IN) return await this.#ask(query);
      const { name, type } = question;
      if (type === TYPE_A) {
        if (this.isBlocked(name)) return buildAnswer(query, question, [this.#options.redirect]);
        const reply = await this.#ask(query);
        return this.#learn(name, answerAddresses(reply))
          ? buildAnswer(query, question, [this.#options.redirect])
          : reply;
      }
      if (type === TYPE_AAAA || type === TYPE_HTTPS) {
        // A blocked name gets no IPv6 or HTTPS record, so programs use the IPv4 redirect.
        const [reply, blocked] = await Promise.all([
          this.#ask(query).catch(() => undefined),
          this.#checkName(name),
        ]);
        if (blocked) return buildAnswer(query, question, []);
        if (reply === undefined) throw new Error("no answer");
        return reply;
      }
      return await this.#ask(query);
    } catch {
      return question === undefined ? Buffer.alloc(0) : buildAnswer(query, question, [], 0, 2); // SERVFAIL
    }
  }
}
