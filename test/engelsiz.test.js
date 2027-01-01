import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import vm from "node:vm";

import { FirstRecordSplitter, METHODS, splitClientHello } from "../lib/kayit-bolucu.js";
import { installTlsBypass } from "../lib/node-kancasi.js";
import { EngelsizProxy, parseTarget } from "../lib/proxy.js";
import { DISCORD_DOMAINS, buildPac, matchesDomain, parseSiteList } from "../lib/siteler.js";
import { CleanResolver, learnBlockPages, usableAddress } from "../lib/temiz-dns.js";
import { MethodChoice } from "../lib/yontem.js";

const CRLF = String.fromCharCode(13, 10);
const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A TLS greeting record shaped like the real thing, the site name inside. */
function greeting(host) {
  const body = Buffer.concat([
    Buffer.from([0x01, 0x00, 0x00, 0x60, 0x03, 0x03]),
    Buffer.alloc(32, 7),
    Buffer.from(`..${host}..`, "latin1"),
    Buffer.alloc(24, 1),
  ]);
  return Buffer.concat([
    Buffer.from([0x16, 0x03, 0x01, body.length >> 8, body.length & 0xff]),
    body,
  ]);
}

/** The TLS records in `data`, as far as they are complete. */
function records(data) {
  const found = [];
  let at = 0;
  while (at + 5 <= data.length) {
    const length = data.readUInt16BE(at + 3);
    if (at + 5 + length > data.length) break;
    found.push({ type: data[at], body: data.subarray(at + 5, at + 5 + length) });
    at += 5 + length;
  }
  return found;
}

function assertHiddenName(data, host) {
  const [first, second] = records(data);
  assert.equal(first?.type, 0x16);
  assert.equal(second?.type, 0x16);
  assert.equal(first.body.includes(host), false);
  assert.equal(Buffer.concat([first.body, second.body]).includes(host), true);
}

async function until(check, timeoutMs = 3_000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out");
    await sleep(10);
  }
}

/** Stands in for Discord: records what arrives, can answer. */
async function upstreamServer(answer) {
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
  return {
    port: server.address().port,
    bytes: () => Buffer.concat(chunks),
    chunks: () => [...chunks],
  };
}

/**
 * Stands in for a provider's filter in front of a site: it joins the records
 * in the first packet it sees and hangs up if the site name is in them;
 * otherwise the site answers "pong".
 */
async function filteredSite(host) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("data", (first) => {
      const seen = Buffer.concat(records(first).map((record) => record.body));
      if (seen.includes(host) || first.includes(host)) socket.resetAndDestroy();
      else socket.end("pong");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { port: server.address().port };
}

const toLocalhost = { lookup: async () => "127.0.0.1" };

/** Asks a proxy for a tunnel; `text` is everything that came back. */
async function openTunnel(proxyPort, target) {
  const client = net.connect({ host: "127.0.0.1", port: proxyPort });
  client.on("error", () => undefined);
  cleanups.push(() => client.destroy());
  const received = [];
  client.on("data", (data) => received.push(data));
  await once(client, "connect");
  client.write(`CONNECT ${target} HTTP/1.1${CRLF}Host: ${target}${CRLF}${CRLF}`);
  await until(() => Buffer.concat(received).includes(`${CRLF}${CRLF}`));
  return { client, text: () => Buffer.concat(received).toString("latin1") };
}

describe("splitting the TLS greeting", () => {
  it("sends one record as two with the site name cut in half", () => {
    const record = greeting("discord.com");
    const split = splitClientHello(record, "discord.com");
    assertHiddenName(split, "discord.com");
    const [first, second] = records(split);
    assert.deepEqual(Buffer.concat([first.body, second.body]), record.subarray(5));
    assert.deepEqual([split[1], split[2]], [0x03, 0x01]);
  });

  it("waits for a greeting that arrives in pieces, then lets the rest through", () => {
    const record = greeting("gateway.discord.gg");
    const splitter = new FirstRecordSplitter("gateway.discord.gg");
    assert.deepEqual(splitter.push(record.subarray(0, 3)), []);
    assert.deepEqual(splitter.push(record.subarray(3, 40)), []);
    const after = Buffer.from([0x17, 0x03, 0x03, 0x00, 0x01, 0xaa]);
    const out = splitter.push(Buffer.concat([record.subarray(40), after]));
    assert.equal(out.length, 2);
    assertHiddenName(out[0], "gateway.discord.gg");
    assert.deepEqual(out[1], after);
    assert.deepEqual(splitter.push(after), [after]);
  });

  it("leaves anything that is not a TLS greeting alone", () => {
    const http = Buffer.from(`GET / HTTP/1.1${CRLF}`);
    assert.deepEqual(new FirstRecordSplitter("x.com").push(http), [http]);
    const held = new FirstRecordSplitter("x.com");
    assert.deepEqual(held.push(greeting("x.com").subarray(0, 10)), []);
    assert.equal(held.flush().length, 1);
  });
});

describe("ways past the filter", () => {
  it("each way sends the same greeting, with the name never whole in one record", () => {
    const record = greeting("discord.com");
    for (const method of METHODS) {
      const packets = method.packets(record, "discord.com");
      const sent = Buffer.concat(packets);
      if (method.name === "tcp-bol") {
        assert.deepEqual(sent, record);
        assert.equal(packets.length, 2);
        assert.equal(packets.some((packet) => packet.includes("discord.com")), false);
        continue;
      }
      const found = records(sent);
      assert.deepEqual(Buffer.concat(found.map((one) => one.body)), record.subarray(5), method.name);
      assert.equal(found.some((one) => one.body.includes("discord.com")), false, method.name);
    }
    assert.equal(METHODS[0].packets(record, "discord.com").length, 1);
    assert.equal(METHODS[1].packets(record, "discord.com").length, 2);
    assert.equal(METHODS[2].packets(record, "discord.com").length, 5);
  });

  it("sends the packets of a greeting apart, the first without the name", async () => {
    const upstream = await upstreamServer("pong");
    const proxy = new EngelsizProxy({
      port: 0,
      resolver: toLocalhost,
      allowedPorts: [upstream.port],
      method: () => METHODS[2],
    });
    await proxy.start();
    cleanups.push(() => proxy.stop());
    const client = net.connect({ host: "127.0.0.1", port: proxy.port });
    client.on("error", () => undefined);
    cleanups.push(() => client.destroy());
    await once(client, "connect");
    const target = `discord.com:${String(upstream.port)}`;
    client.write(`CONNECT ${target} HTTP/1.1${CRLF}Host: ${target}${CRLF}${CRLF}`);
    await once(client, "data");
    client.write(greeting("discord.com"));
    await until(() => records(upstream.bytes()).length >= 5);
    assert.equal(upstream.chunks().length >= 5, true);
    assert.equal(upstream.chunks()[0].includes("discord"), false);
  });

  it("moves to the next way when the filter starts cutting the one in use, and keeps it", async () => {
    const folder = mkdtempSync(join(tmpdir(), "engelsiz-"));
    cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
    const file = join(folder, "yontem.txt");
    const site = await filteredSite("discord.com");
    const changes = [];
    const choice = new MethodChoice({
      file,
      onChange: (before, now) => changes.push(`${before.name}>${now.name}`),
    });
    assert.equal(choice.current.name, "iki-kayit");

    const opens = async (method) => {
      const proxy = new EngelsizProxy({
        port: 0,
        resolver: toLocalhost,
        allowedPorts: [site.port],
        method: () => method,
      });
      await proxy.start();
      cleanups.push(() => proxy.stop());
      const tunnel = await openTunnel(proxy.port, `discord.com:${String(site.port)}`);
      tunnel.client.write(greeting("discord.com"));
      await Promise.race([once(tunnel.client, "close"), sleep(2_000)]);
      return tunnel.text().endsWith("pong");
    };

    const tried = [];
    const working = await choice.findWorking(async (method) => {
      tried.push(method.name);
      return await opens(method);
    });
    assert.equal(working?.name, "ayri-paket");
    assert.deepEqual(tried, ["iki-kayit", "ayri-paket"]);
    assert.deepEqual(changes, ["iki-kayit>ayri-paket"]);
    assert.equal(readFileSync(file, "utf8").trim(), "ayri-paket");
    // After a restart it starts with the way that worked.
    assert.equal(new MethodChoice({ file }).current.name, "ayri-paket");

    // Nothing works (no internet): it stays as it is.
    assert.equal(await choice.findWorking(async () => false), undefined);
    assert.equal(choice.current.name, "ayri-paket");
    assert.equal(changes.length, 1);
  });
});

describe("site list", () => {
  it("knows Discord's names and nothing that only looks like them", () => {
    assert.equal(matchesDomain("cdn.discordapp.com", DISCORD_DOMAINS), true);
    assert.equal(matchesDomain("DISCORD.COM.", DISCORD_DOMAINS), true);
    assert.equal(matchesDomain("eu-west123.discord.media", DISCORD_DOMAINS), true);
    assert.equal(matchesDomain("notdiscord.com", DISCORD_DOMAINS), false);
    assert.equal(matchesDomain("discord.com.evil.net", DISCORD_DOMAINS), false);
  });

  it("reads the user's list, pasted addresses included", () => {
    const { domains, rejected } = parseSiteList(
      [
        "# not",
        "roblox.com",
        "https://www.Wattpad.com/home",
        "*.rbxcdn.com",
        "",
        "olmaz bu",
        "roblox.com",
      ].join(String.fromCharCode(10)),
    );
    assert.deepEqual(domains, ["roblox.com", "wattpad.com", "rbxcdn.com"]);
    assert.deepEqual(rejected, ["olmaz bu"]);
  });

  it("writes an auto-config script that sends every web address through, local ones not", () => {
    const pac = buildPac("127.0.0.1:8899");
    const find = vm.runInNewContext(`${pac}; FindProxyForURL`, {
      isPlainHostName: (host) => !host.includes("."),
      shExpMatch: (text, pattern) =>
        new RegExp(`^${pattern.split(".").join("[.]").split("*").join(".*")}$`, "u").test(text),
    });
    const via = "PROXY 127.0.0.1:8899; DIRECT";
    assert.equal(find("https://discord.com/", "discord.com"), via);
    assert.equal(find("https://www.roblox.com/", "www.roblox.com"), via);
    assert.equal(find("http://example.com/x", "example.com"), via);
    assert.equal(find("wss://gateway.discord.gg/", "gateway.discord.gg"), via);
    assert.equal(find("https://localhost/", "localhost"), "DIRECT");
    assert.equal(find("http://192.168.1.1/", "192.168.1.1"), "DIRECT");
    assert.equal(find("http://172.20.0.5/", "172.20.0.5"), "DIRECT");
    assert.equal(find("http://yazici.local/", "yazici.local"), "DIRECT");
    assert.equal(find("http://router/", "router"), "DIRECT");
    assert.equal(find("https://example.com:8443/", "example.com"), "DIRECT");
    assert.equal(find("ftp://example.com/", "example.com"), "DIRECT");
  });
});

describe("clean DNS", () => {
  it("never accepts the provider's warning page or a private address", () => {
    assert.equal(usableAddress("195.175.254.2"), false);
    assert.equal(usableAddress("10.0.0.1"), false);
    assert.equal(usableAddress("127.0.0.1"), false);
    assert.equal(usableAddress("162.159.135.232"), true);
  });

  it("falls back to the next source, remembers answers and asks once at a time", async () => {
    let nowMs = 0;
    const asked = [];
    const poisoned = async (host) => {
      asked.push(`a:${host}`);
      return [{ address: "195.175.254.2", ttl: 300 }];
    };
    const clean = async (host) => {
      asked.push(`b:${host}`);
      await sleep(5);
      return [{ address: "162.159.135.232", ttl: 120 }];
    };
    const resolver = new CleanResolver({ sources: [poisoned, clean], now: () => nowMs });
    const both = await Promise.all([
      resolver.lookup("Discord.com"),
      resolver.lookup("discord.com"),
    ]);
    assert.deepEqual(both, ["162.159.135.232", "162.159.135.232"]);
    assert.deepEqual(asked, ["a:discord.com", "b:discord.com"]);
    await resolver.lookup("discord.com");
    assert.equal(asked.length, 2);
    nowMs += 121_000;
    await resolver.lookup("discord.com");
    assert.equal(asked.length, 4);
    assert.equal(await resolver.lookup("1.2.3.4"), "1.2.3.4");
  });

  it("knows which sites the computer's own DNS could not answer", async () => {
    const resolver = new CleanResolver({
      sources: [
        async (host) => {
          if (host === "yavas.com") throw new Error("timed out");
          return [
            { address: host === "engelli.com" ? "195.175.254.2" : "93.184.215.14", ttl: 60 },
          ];
        },
        async () => [{ address: "104.16.1.1", ttl: 60 }],
      ],
    });
    assert.equal(await resolver.lookup("engelli.com"), "104.16.1.1");
    assert.equal(await resolver.lookup("serbest.com"), "93.184.215.14");
    assert.equal(await resolver.lookup("yavas.com"), "104.16.1.1");
    assert.equal(resolver.wasBlocked("engelli.com"), true);
    assert.equal(resolver.wasBlocked("serbest.com"), false);
    assert.equal(resolver.wasBlocked("yavas.com"), false);
  });

  it("learns another provider's warning page from a site known to be blocked", async () => {
    const learned = await learnBlockPages({
      hosts: ["discord.com"],
      system: async () => [{ address: "213.74.9.9", ttl: 60 }],
      clean: async () => [
        { address: "162.159.135.232", ttl: 60 },
        { address: "162.159.136.232", ttl: 60 },
      ],
    });
    assert.deepEqual(learned, ["213.74.9.9"]);
    assert.equal(usableAddress("213.74.9.9"), false);
    const nothing = await learnBlockPages({
      hosts: ["discord.com"],
      system: async () => [{ address: "162.159.128.233", ttl: 60 }],
      clean: async () => [{ address: "162.159.135.232", ttl: 60 }],
    });
    assert.deepEqual(nothing, []);
  });

  it("gives up when no source has a clean answer", async () => {
    const resolver = new CleanResolver({
      sources: [
        async () => {
          throw new Error("down");
        },
        async () => [],
      ],
    });
    await assert.rejects(resolver.lookup("discord.com"));
  });
});

describe("Engelsiz proxy", () => {
  async function startProxy(allowedPorts, resolver) {
    const proxy = new EngelsizProxy({ port: 0, resolver, allowedPorts });
    await proxy.start();
    cleanups.push(() => proxy.stop());
    return proxy;
  }

  it("tunnels to the real address and hides the name from the filter", async () => {
    const upstream = await upstreamServer("pong");
    const proxy = await startProxy([upstream.port], toLocalhost);
    const tunnel = await openTunnel(proxy.port, `discord.com:${String(upstream.port)}`);
    assert.match(tunnel.text(), /^HTTP[/]1[.]1 200/u);
    const record = greeting("discord.com");
    tunnel.client.write(record.subarray(0, 20));
    await sleep(20);
    tunnel.client.write(record.subarray(20));
    await until(() => records(upstream.bytes()).length >= 2);
    assertHiddenName(upstream.bytes(), "discord.com");
    await until(() => tunnel.text().endsWith("pong"));
  });

  it("sends the greeting again in one piece to a site that refuses the split one", async () => {
    const seen = [];
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      let bytes = Buffer.alloc(0);
      socket.on("data", (data) => {
        bytes = Buffer.concat([bytes, data]);
        const found = records(bytes);
        if (found.length === 0) return;
        const whole = found[0].body.length === bytes.length - 5;
        seen.push(whole ? "tek" : "bolunmus");
        // Like a strict server: a split greeting gets a TLS alert, a whole one an answer.
        socket.end(whole ? "merhaba" : Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    const retried = [];
    const proxy = new EngelsizProxy({
      port: 0,
      resolver: toLocalhost,
      allowedPorts: [server.address().port],
      onRetry: (host) => retried.push(host),
    });
    await proxy.start();
    cleanups.push(() => proxy.stop());
    const tunnel = await openTunnel(proxy.port, `kati.example:${String(server.address().port)}`);
    tunnel.client.write(greeting("kati.example"));
    await until(() => tunnel.text().endsWith("merhaba"));
    assert.deepEqual(seen, ["bolunmus", "tek"]);
    assert.deepEqual(retried, ["kati.example"]);
  });

  it("refuses other ports and says so when the site cannot be found", async () => {
    const proxy = await startProxy([443], {
      lookup: async () => {
        throw new Error("no address");
      },
    });
    assert.match((await openTunnel(proxy.port, "discord.com:25")).text(), /^HTTP[/]1[.]1 403/u);
    assert.match((await openTunnel(proxy.port, "discord.com:443")).text(), /^HTTP[/]1[.]1 502/u);
  });

  it("serves the auto-config script", async () => {
    const proxy = await startProxy([443], toLocalhost);
    const response = await fetch(proxy.pacUrl);
    assert.equal(response.headers.get("content-type"), "application/x-ns-proxy-autoconfig");
    assert.match(
      await response.text(),
      new RegExp(`PROXY 127[.]0[.]0[.]1:${String(proxy.port)}`, "u"),
    );
  });

  it("answers the window's questions only with its key", async () => {
    const proxy = new EngelsizProxy({
      port: 0,
      resolver: toLocalhost,
      apiKey: "anahtar",
      api: async (path, params) =>
        path === "/api/dene" ? { site: params.get("site") } : undefined,
    });
    await proxy.start();
    cleanups.push(() => proxy.stop());
    const base = `http://127.0.0.1:${String(proxy.port)}`;
    assert.equal((await fetch(`${base}/api/dene?site=x.com`)).status, 403);
    const asked = await fetch(`${base}/api/dene?site=x.com`, {
      headers: { "x-engelsiz": "anahtar" },
    });
    assert.deepEqual(await asked.json(), { site: "x.com" });
    const unknown = await fetch(`${base}/api/yok`, { headers: { "x-engelsiz": "anahtar" } });
    assert.equal(unknown.status, 404);
  });

  it("reads CONNECT targets", () => {
    assert.deepEqual(parseTarget("Discord.com:443"), { host: "discord.com", port: 443 });
    assert.deepEqual(parseTarget("[2001:db8::1]:443"), { host: "2001:db8::1", port: 443 });
    assert.equal(parseTarget("discord.com"), undefined);
    assert.equal(parseTarget("discord.com:99999"), undefined);
  });
});

describe("Node programs (kanca)", () => {
  it("sends Discord's real TLS greeting the split way and leaves other sites alone", async () => {
    const upstream = await upstreamServer();
    const uninstall = installTlsBypass({
      resolver: toLocalhost,
      shouldBypass: (host) => matchesDomain(host, DISCORD_DOMAINS),
    });
    cleanups.push(uninstall);
    const socket = tls.connect({
      host: "discord.com",
      port: upstream.port,
      servername: "discord.com",
    });
    socket.on("error", () => undefined);
    cleanups.push(() => socket.destroy());
    await until(() => records(upstream.bytes()).length >= 2);
    assertHiddenName(upstream.bytes(), "discord.com");

    const other = await upstreamServer();
    const plain = tls.connect({ host: "127.0.0.1", port: other.port, servername: "example.com" });
    plain.on("error", () => undefined);
    cleanups.push(() => plain.destroy());
    await until(() => records(other.bytes()).length >= 1);
    assert.equal(records(other.bytes())[0].body.includes("example.com"), true);
  });

  it("puts tls.connect back when turned off", () => {
    const before = tls.connect;
    const uninstall = installTlsBypass({ resolver: toLocalhost, shouldBypass: () => true });
    assert.notEqual(tls.connect, before);
    uninstall();
    assert.equal(tls.connect, before);
  });
});
