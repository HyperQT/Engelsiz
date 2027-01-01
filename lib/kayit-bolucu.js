import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Some internet providers cut a connection as soon as its TLS greeting
 * (the ClientHello) names a blocked site. Their filter reads only the
 * greeting's first TLS record, so the greeting is sent as two records with
 * the cut inside the site name. TLS lets a handshake message span records,
 * so the real server accepts it unchanged.
 */

const HANDSHAKE_RECORD = 0x16;
const CLIENT_HELLO = 0x01;
const RECORD_HEADER_BYTES = 5;
/** TLS records carry at most 2^14 bytes; anything claiming more is not a greeting. */
const MAX_RECORD_BYTES = 16_384 + 2_048;
/** Time between the packets of one greeting, so each leaves as a packet of its own. */
export const GAP_MS = 20;

/**
 * Where to cut the greeting's body: at these fractions of the site name, or
 * after its first byte when the name is not in sight (a one-byte first record
 * still hides it).
 * @param {Buffer} body
 * @param {string | undefined} host
 * @param {number[]} fractions
 */
function nameCuts(body, host, fractions) {
  const name = host?.toLowerCase() ?? "";
  const at = name.length === 0 ? -1 : body.indexOf(name, 0, "latin1");
  if (at < 0) return [1];
  const cuts = fractions.map((fraction) => at + Math.max(1, Math.floor(name.length * fraction)));
  return [...new Set(cuts)].filter((cut) => cut > 0 && cut < body.length).sort((a, b) => a - b);
}

/**
 * One greeting record as several, cut at `cuts` (offsets into its body).
 * @param {Buffer} record
 * @param {number[]} cuts
 * @returns {Buffer[]}
 */
function cutRecord(record, cuts) {
  const body = record.subarray(RECORD_HEADER_BYTES);
  const pieces = [];
  let from = 0;
  for (const to of [...cuts, body.length]) {
    const header = Buffer.alloc(RECORD_HEADER_BYTES);
    header[0] = HANDSHAKE_RECORD;
    header[1] = record[1] ?? 0x03;
    header[2] = record[2] ?? 0x01;
    header.writeUInt16BE(to - from, 3);
    pieces.push(Buffer.concat([header, body.subarray(from, to)]));
    from = to;
  }
  return pieces;
}

/**
 * Sends one greeting record as two, the first ending in the middle of `host`.
 * @param {Buffer} record
 * @param {string | undefined} host
 * @returns {Buffer}
 */
export function splitClientHello(record, host) {
  const body = record.subarray(RECORD_HEADER_BYTES);
  if (body.length < 2) return record;
  return Buffer.concat(cutRecord(record, nameCuts(body, host, [1 / 2])));
}

/**
 * @typedef {{ name: string, label: string, packets: (record: Buffer, host: string | undefined) => Buffer[] }} Method
 *   `packets`: the greeting as the TCP packets to send, in order.
 */

/**
 * The ways Engelsiz gets a greeting past the filter, in the order it tries
 * them when the one in use stops working. GoodbyeDPI's way ("tcp-bol", the
 * name cut between two packets of one record) is the one filters catch most
 * often, so it stays last.
 * @type {readonly Method[]}
 */
export const METHODS = Object.freeze([
  {
    // The filter reads only the first record.
    name: "iki-kayit",
    label: "iki TLS kaydı",
    packets: (record, host) => [splitClientHello(record, host)],
  },
  {
    // The filter reads the whole first packet, every record in it.
    name: "ayri-paket",
    label: "iki kayıt, ayrı paketlerde",
    packets: (record, host) => cutRecord(record, nameCuts(record.subarray(5), host, [1 / 2])),
  },
  {
    // The filter joins a few records or packets.
    name: "cok-parca",
    label: "beş kayıt, ayrı paketlerde",
    packets: (record, host) =>
      cutRecord(record, nameCuts(record.subarray(5), host, [1 / 5, 2 / 5, 3 / 5, 4 / 5])),
  },
  {
    // The filter reads records but not across packets.
    name: "tcp-bol",
    label: "tek kayıt, iki pakette",
    packets: (record, host) => {
      const [cut = 1] = nameCuts(record.subarray(5), host, [1 / 2]);
      return [record.subarray(0, 5 + cut), record.subarray(5 + cut)];
    },
  },
]);

/**
 * Watches the bytes a client sends and splits its first record if it is a
 * TLS greeting; everything after it, and anything that is not TLS, passes
 * through untouched. The greeting may arrive in pieces, so it is held back
 * until whole.
 */
export class FirstRecordSplitter {
  #host;
  #method;
  /** Bytes held while the greeting is incomplete; undefined once it has gone. */
  #pending = Buffer.alloc(0);

  /**
   * @param {string | undefined} host
   * @param {Method} [method]
   */
  constructor(host, method = METHODS[0]) {
    this.#host = host;
    this.#method = method;
  }

  /**
   * What may be sent now, in order, one TCP packet each.
   * @param {Buffer} chunk
   * @returns {Buffer[]}
   */
  push(chunk) {
    const pending = this.#pending;
    if (pending === undefined) return [chunk];
    const data = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    if (data.length === 0) return [];
    if (data[0] !== HANDSHAKE_RECORD) return this.#passThrough(data);
    if (data.length <= RECORD_HEADER_BYTES) {
      this.#pending = data;
      return [];
    }
    const length = data.readUInt16BE(3);
    if (data[RECORD_HEADER_BYTES] !== CLIENT_HELLO || length > MAX_RECORD_BYTES) {
      return this.#passThrough(data);
    }
    const end = RECORD_HEADER_BYTES + length;
    if (data.length < end) {
      this.#pending = data;
      return [];
    }
    this.#pending = undefined;
    const greeting = this.#method.packets(data.subarray(0, end), this.#host);
    return end < data.length ? [...greeting, data.subarray(end)] : greeting;
  }

  /**
   * Bytes still held when the client stops sending; they go out as they are.
   * @returns {Buffer[]}
   */
  flush() {
    const pending = this.#pending;
    this.#pending = undefined;
    return pending === undefined || pending.length === 0 ? [] : [pending];
  }

  #passThrough(data) {
    this.#pending = undefined;
    return [data];
  }
}

/**
 * Writes to a socket in order. The packets of one `send` go out GAP_MS
 * apart, so the network sends each on its own; a single packet goes at once.
 */
export class PacedWriter {
  #socket;
  #gapMs;
  #queue = Promise.resolve();
  #waiting = 0;

  /**
   * @param {import("node:net").Socket} socket
   * @param {number} [gapMs]
   */
  constructor(socket, gapMs = GAP_MS) {
    this.#socket = socket;
    this.#gapMs = gapMs;
  }

  /**
   * @param {Buffer[]} packets
   * @param {(flushed: boolean) => void} [written]  called once they are handed to the
   *   socket, with false when its buffer is full (the sender should wait for "drain")
   */
  send(packets, written) {
    if (this.#waiting === 0 && packets.length <= 1) {
      let flushed = true;
      for (const packet of packets) flushed = this.#socket.write(packet);
      written?.(flushed);
      return;
    }
    this.#waiting += 1;
    this.#queue = this.#queue.then(async () => {
      // Written before the connection is up, the packets would leave together.
      if (this.#socket.connecting) await once(this.#socket, "connect").catch(() => undefined);
      let flushed = true;
      for (const [index, packet] of packets.entries()) {
        if (index > 0) await sleep(this.#gapMs);
        if (this.#socket.destroyed) break;
        flushed = this.#socket.write(packet);
      }
      this.#waiting -= 1;
      written?.(flushed);
    });
  }

  /** Ends the socket after everything sent before. */
  end() {
    if (this.#waiting === 0) this.#socket.end();
    else this.#queue = this.#queue.then(() => this.#socket.end());
  }
}
