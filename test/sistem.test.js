import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";

import {
  DnsServer,
  answerAddresses,
  askServers,
  buildAnswer,
  buildQuery,
  parseQuestion,
} from "../lib/dns.js";
import { SniProxy, readServerName } from "../lib/sni.js";

const CRLF = String.fromCharCode(13, 10);
const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(check, timeoutMs = 3_000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await sleep(10);
  }
}

function records(data) {
  const found = [];
  let at = 0;
  while (at + 5 <= data.length) {
    const length = data.readUInt16BE(at + 3);
    if (at + 5 + length > data.length) break;
    found.push(data.subarray(at + 5, at + 5 + length));
    at += 5 + length;
  }
  return found;
}

/** Stands in for a real site: records what arrives, may answer. */
async function siteServer(answer) {
  const chunks = [];
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("data", (data) => {
      chunks.push(data);
      if (answer !== undefined) socket.write(answer);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { port: server.address().port, bytes: () => Buffer.concat(chunks) };
}

/** The greeting Node's own TLS sends for `servername`, as a site would receive it. */
async function realGreeting(servername) {
  const site = await siteServer();
  const socket = tls.connect({ host: "127.0.0.1", port: site.port, servername });
  socket.on("error", () => undefined);
  cleanups.push(() => socket.destroy());
  await until(() => records(site.bytes()).length >= 1);
  return site.bytes();
}

/** A DNS reply: `name` is a CNAME for the next name, which has `address`. */
function cnameReply(query, address) {
  const question = parseQuestion(query);
  const header = Buffer.from(query.subarray(0, 12));
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(2, 6);
  const target = Buffer.from([3, ...Buffer.from("cdn"), 3, ...Buffer.from("net"), 0]);
  const cname = Buffer.alloc(12);
  cname.writeUInt16BE(0xc00c, 0);
  cname.writeUInt16BE(5, 2);
  cname.writeUInt16BE(1, 4);
  cname.writeUInt32BE(60, 6);
  cname.writeUInt16BE(target.length, 10);
  const a = Buffer.alloc(14);
  a.writeUInt16BE(1, 0);
  a.writeUInt16BE(1, 2);
  a.writeUInt32BE(60, 4);
  a.writeUInt16BE(4, 8);
  address.split(".").forEach((part, index) => {
    a[10 + index] = Number(part);
  });
  return Buffer.concat([header, query.subarray(12, question.end), cname, target, target, a]);
}

describe("DNS messages", () => {
  it("reads a question and the addresses in an answer, CNAMEs included", () => {
    const query = buildQuery("www.Roblox.com", 7);
    const question = parseQuestion(query);
    assert.equal(question.name, "www.roblox.com");
    assert.equal(question.type, 1);
    assert.equal(question.id, 7);
    const reply = buildAnswer(query, question, ["1.2.3.4", "5.6.7.8"]);
    assert.deepEqual(answerAddresses(reply), ["1.2.3.4", "5.6.7.8"]);
    assert.deepEqual(answerAddresses(cnameReply(query, "9.9.9.9")), ["9.9.9.9"]);
    assert.equal(parseQuestion(Buffer.from([1, 2, 3])), undefined);
  });
});

describe("Engelsiz DNS", () => {
  const blockPage = "195.175.254.2";
  function server(answers, options = {}) {
    const asked = [];
    return {
      asked,
      dns: new DnsServer({
        upstream: [],
        redirect: "127.88.88.88",
        isBlockPage: (address) => address === blockPage,
        alwaysBlocked: (name) => name === "discord.com",
        ask: async (query) => {
          const question = parseQuestion(query);
          asked.push(`${question.name}/${String(question.type)}`);
          const address = answers[question.name];
          if (address === undefined) throw new Error("down");
          return question.type === 1
            ? buildAnswer(query, question, [address])
            : buildAnswer(query, question, []);
        },
        ...options,
      }),
    };
  }

  it("answers a blocked name with Engelsiz's address and passes the rest through", async () => {
    const { dns } = server({ "engelli.com": blockPage, "serbest.com": "93.184.215.14" });
    const blocked = buildQuery("engelli.com", 1);
    assert.deepEqual(answerAddresses(await dns.answer(blocked)), ["127.88.88.88"]);
    const free = buildQuery("serbest.com", 2);
    assert.deepEqual(answerAddresses(await dns.answer(free)), ["93.184.215.14"]);
    assert.equal((await dns.answer(free)).readUInt16BE(0), 2);
  });

  it("gives a blocked name no IPv6 address, so programs use the redirect", async () => {
    const { dns } = server({ "engelli.com": blockPage });
    const query = buildQuery("engelli.com", 3);
    query.writeUInt16BE(28, query.length - 4);
    const reply = await dns.answer(query);
    assert.equal(reply.readUInt16BE(6), 0);
    assert.equal(reply.readUInt16BE(2) & 0x0f, 0);
  });

  it("redirects a known blocked name without asking and fails politely when nobody answers", async () => {
    const { dns, asked } = server({});
    assert.deepEqual(answerAddresses(await dns.answer(buildQuery("discord.com", 4))), [
      "127.88.88.88",
    ]);
    assert.deepEqual(asked, []);
    const failed = await dns.answer(buildQuery("yok.com", 5));
    assert.equal(failed.readUInt16BE(2) & 0x0f, 2);
  });

  it("answers over UDP and TCP on its own address", async () => {
    const { dns } = server({ "engelli.com": blockPage }, { hosts: ["127.0.0.1"], port: 0 });
    await dns.start();
    cleanups.push(() => dns.stop());
    const udp = await askServers([`127.0.0.1#${String(dns.port)}`], buildQuery("engelli.com", 9));
    assert.deepEqual(answerAddresses(udp), ["127.88.88.88"]);

    const socket = net.connect({ host: "127.0.0.1", port: dns.port });
    cleanups.push(() => socket.destroy());
    await once(socket, "connect");
    const query = buildQuery("engelli.com", 10);
    const size = Buffer.alloc(2);
    size.writeUInt16BE(query.length);
    socket.write(Buffer.concat([size, query]));
    const [data] = await once(socket, "data");
    assert.deepEqual(answerAddresses(data.subarray(2)), ["127.88.88.88"]);
  });
});

describe("Engelsiz's landing address (SNI)", () => {
  it("reads the site name from a real TLS greeting", async () => {
    assert.equal(readServerName(await realGreeting("www.roblox.com")), "www.roblox.com");
    assert.equal(readServerName(Buffer.from(`GET / HTTP/1.1${CRLF}`)), undefined);
  });

  it("opens the named site with the greeting split and sends plain HTTP to HTTPS", async () => {
    const site = await siteServer("pong");
    const sni = new SniProxy({
      host: "127.0.0.1",
      httpsPort: 0,
      httpPort: 0,
      resolver: { lookup: async () => "127.0.0.1" },
      realPorts: { https: site.port },
    });
    await sni.start();
    cleanups.push(() => sni.stop());

    const secure = tls.connect({
      host: "127.0.0.1",
      port: sni.httpsPort,
      servername: "discord.com",
    });
    secure.on("error", () => undefined);
    cleanups.push(() => secure.destroy());
    await until(() => records(site.bytes()).length >= 2);
    const [first, second] = records(site.bytes());
    assert.equal(first.includes("discord.com"), false);
    assert.equal(Buffer.concat([first, second]).includes("discord.com"), true);

    const plain = net.connect({ host: "127.0.0.1", port: sni.httpPort });
    plain.on("error", () => undefined);
    cleanups.push(() => plain.destroy());
    const got = [];
    plain.on("data", (data) => got.push(data));
    await once(plain, "connect");
    plain.write(`GET /oyun?id=5 HTTP/1.1${CRLF}Host: www.example.com${CRLF}${CRLF}`);
    await until(() => Buffer.concat(got).includes(`${CRLF}${CRLF}`));
    const answer = Buffer.concat(got).toString();
    assert.match(answer, /^HTTP[/]1[.]1 301/u);
    assert.match(answer, /Location: https:[/][/]www[.]example[.]com[/]oyun[?]id=5/u);
  });

  it("still opens sites when a web server has the plain HTTP port", async () => {
    const site = await siteServer("pong");
    const taken = net.createServer();
    taken.listen(0, "127.0.0.1");
    await once(taken, "listening");
    cleanups.push(() => taken.close());

    const sni = new SniProxy({
      host: "127.0.0.1",
      httpsPort: 0,
      httpPort: taken.address().port,
      resolver: { lookup: async () => "127.0.0.1" },
      realPorts: { https: site.port },
    });
    await sni.start();
    cleanups.push(() => sni.stop());
    assert.equal(sni.httpOpen, false);

    const client = tls.connect({ host: "127.0.0.1", port: sni.httpsPort, servername: "www.example.com" });
    client.on("error", () => undefined);
    cleanups.push(() => client.destroy());
    await until(() => records(site.bytes()).length >= 2);
  });

  it("also listens on other HTTPS ports (Discord voice) and skips one that is taken", async () => {
    const site = await siteServer("pong");
    const taken = net.createServer();
    taken.listen(0, "127.0.0.1");
    await once(taken, "listening");
    cleanups.push(() => taken.close());
    const takenPort = taken.address().port;

    const sni = new SniProxy({
      host: "127.0.0.1",
      httpsPort: 0,
      httpPort: 0,
      otherHttpsPorts: [0, takenPort],
      resolver: { lookup: async () => "127.0.0.1" },
      realPorts: { https: site.port },
    });
    await sni.start();
    cleanups.push(() => sni.stop());
    assert.equal(sni.otherHttpsPorts.length, 1);
    assert.notEqual(sni.otherHttpsPorts[0], takenPort);

    const voice = tls.connect({
      host: "127.0.0.1",
      port: sni.otherHttpsPorts[0],
      servername: "c-otp02-bbf1278c.discord.media",
    });
    voice.on("error", () => undefined);
    cleanups.push(() => voice.destroy());
    await until(() => records(site.bytes()).length >= 2);
    const [first, second] = records(site.bytes());
    assert.equal(first.includes("discord.media"), false);
    assert.equal(Buffer.concat([first, second]).includes("discord.media"), true);
  });
});
