/**
 * "Engelsiz": opens blocked sites on this computer without a VPN.
 *
 * - Proxy (always): programs that follow Windows' proxy settings can send
 *   their web traffic through 127.0.0.1:8899 (/proxy.pac).
 * - System mode (`--sistem`, what the Engelsiz service runs): a DNS server
 *   on 127.0.0.1:53 that the service makes the computer's DNS. A blocked
 *   name is answered with 127.0.0.1 (ports 443 and 80), where Engelsiz reads which site is
 *   wanted and opens it; every program on the computer is covered.
 *
 *   node engelsiz.js            (console, proxy only)
 *   node engelsiz.js --sistem   (the service; needs ports 53, 80 and 443 free)
 */
import { getServers } from "node:dns";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";

import { DnsServer } from "./lib/dns.js";
import { EngelsizProxy } from "./lib/proxy.js";
import { DISCORD_DOMAINS, matchesDomain, parseSiteList } from "./lib/siteler.js";
import { OTHER_HTTPS_PORTS, SniProxy } from "./lib/sni.js";
import {
  CleanResolver,
  dohSource,
  isBlockPage,
  learnBlockPages,
  serverSource,
  systemSource,
  yandexSource,
} from "./lib/temiz-dns.js";
import { probe } from "./lib/tunel.js";
import { MethodChoice } from "./lib/yontem.js";

const NL = String.fromCharCode(10);
const clock = () => new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
const say = (message) => console.info(`[${clock()}] ${message}`);

/** Set by Engelsiz.exe: the window talks to /api/… with it. */
const apiKey = process.env.ENGELSIZ_ANAHTAR;
const port = Number(process.env.ENGELSIZ_PORT ?? 8899);
const systemMode = process.argv.includes("--sistem") || process.env.ENGELSIZ_SISTEM === "1";
/** Where blocked names point in system mode. Other loopback addresses than 127.0.0.1 can be
 * fenced off on port 443 by security software. */
const redirect = process.env.ENGELSIZ_ADRES ?? "127.0.0.1";
/**
 * The DNS servers to ask (the provider's, saved by the service before it made
 * Engelsiz the computer's DNS). Without them: whatever the computer uses, minus
 * Engelsiz itself.
 */
const upstream = (process.env.ENGELSIZ_DNS ?? getServers().join(","))
  .split(",")
  .map((server) => server.trim())
  .filter(
    (server) =>
      isIP(server.split("#")[0] ?? "") !== 0 && !server.startsWith("127.") && server !== "::1",
  );
if (upstream.length === 0) upstream.push("1.1.1.1", "8.8.8.8");

/**
 * Blocked in Turkey whatever the DNS says (helps when the computer uses a public DNS).
 * Not discord.media: Discord's voice servers open directly, and
 * voice is quickest that way. If the provider's DNS starts blocking them, the DNS check
 * still sends them through Engelsiz.
 */
const KNOWN_BLOCKED = [
  ...DISCORD_DOMAINS.filter((domain) => domain !== "discord.media"),
  "roblox.com",
  "wattpad.com",
  "pastebin.com",
];

/** How often Engelsiz checks that Discord still opens (and finds another way if not). */
const CHECK_EVERY_MS = 10 * 60_000;
/** This many blocked sites failing within a minute calls for a check right away. */
const FAILURES_FOR_CHECK = 3;

const choice = new MethodChoice({
  file: fileURLToPath(new URL("./engelsiz-yontem.txt", import.meta.url)),
  onChange: (before, now) =>
    say(`🔁 İnternet şirketi "${before.label}" yolunu kesti; artık "${now.label}" kullanılıyor.`),
});

const resolver = new CleanResolver({
  sources: [systemMode ? serverSource(upstream) : systemSource(), yandexSource(), dohSource()],
});
const state = {
  deneme: "bekliyor",
  /** Sites that were blocked and opened, newest last: { site, saat }. */
  acilan: [],
  sorunlar: [],
  /** Every site that went through the proxy, to count them (cleared now and then). */
  gecen: new Set(),
  yenidenDenenen: new Set(),
  sistem: { acik: systemMode, dns: false, vekil: false, hata: undefined },
  /** When blocked sites last failed, to notice the filter changing. */
  hatalar: [],
};

function opened(host) {
  if (state.acilan.some((entry) => entry.site === host)) return;
  state.acilan.push({ site: host, saat: clock() });
  if (state.acilan.length > 100) state.acilan.shift();
  say(`🔓 ${host} engelliydi, açıldı`);
}

function problem(host, error, blocked) {
  // Everyday failures of ordinary sites are not news; a blocked one that would not open is.
  if (!blocked) return;
  const code = error?.code;
  const message = `${host} engelli ve açılamadı${typeof code === "string" ? ` (${code})` : ""}`;
  state.sorunlar.push(message);
  if (state.sorunlar.length > 100) state.sorunlar.shift();
  say(`⚠️ ${message}`);
  const now = Date.now();
  state.hatalar = [...state.hatalar.filter((time) => now - time < 60_000), now];
  if (state.hatalar.length >= FAILURES_FOR_CHECK && now - lastCheck > 60_000) {
    state.hatalar = [];
    void checkDiscord();
  }
}

let lastCheck = 0;
/** @type {Promise<void> | undefined} */
let checking;

/**
 * Opens Discord with the way in use; when that fails, tries the others and
 * keeps the first that works. Says so only when something changed.
 */
function checkDiscord() {
  checking ??= (async () => {
    const before = state.deneme;
    const working = await choice.findWorking(async (method) => {
      // Any answer from Discord means the filter let the greeting through.
      const status = await probe("discord.com", "/api/v10/gateway", resolver, 8_000, method);
      return status > 0;
    });
    state.deneme = working === undefined ? "hata" : "tamam";
    if (state.deneme === before) return;
    say(
      working === undefined
        ? "⚠️ Deneme: Discord'a hiçbir yolla ulaşılamadı. İnternet yoksa gelince kendiliğinden düzelir; varsa VPN'i kullan."
        : `✅ Deneme: Discord'a VPN'siz ulaşılıyor (${working.label}).`,
    );
  })().finally(() => {
    lastCheck = Date.now();
    checking = undefined;
  });
  return checking;
}

function retried(host) {
  if (state.yenidenDenenen.has(host)) return;
  state.yenidenDenenen.add(host);
  say(`${host} bölünmüş selamı kabul etmedi, normal yoldan açıldı`);
}

async function tryReach(site) {
  const name = parseSiteList(site).domains[0];
  if (name === undefined) return { site, hata: "geçersiz site" };
  try {
    const durum = await probe(name, "/", resolver, 8_000, choice.current);
    return { site: name, durum, engelli: resolver.wasBlocked(name) };
  } catch (error) {
    return { site: name, hata: typeof error?.code === "string" ? error.code : "bağlanamadı" };
  }
}

const proxy = new EngelsizProxy({
  port,
  resolver,
  apiKey,
  api: async (path, params) => {
    if (path === "/api/durum") {
      return {
        kapi: proxy.port,
        pac: proxy.pacUrl,
        deneme: state.deneme,
        acilan: state.acilan.slice(-30),
        siteSayisi: state.gecen.size,
        sorunlar: state.sorunlar.slice(-20),
        sistem: state.sistem,
        dnsSunuculari: upstream,
        yontem: choice.current.label,
      };
    }
    if (path === "/api/dene") return await tryReach(params.get("site") ?? "");
    return undefined;
  },
  onTunnel: (host) => {
    if (state.gecen.size > 5_000) state.gecen.clear();
    state.gecen.add(host);
    if (resolver.wasBlocked(host)) opened(host);
  },
  onRetry: retried,
  onProblem: (host, error) => problem(host, error, resolver.wasBlocked(host)),
  method: () => choice.current,
});

try {
  await proxy.start();
} catch (error) {
  const busy = error?.code === "EADDRINUSE";
  if (!systemMode) {
    console.error(
      busy
        ? `Engelsiz zaten açık olabilir: ${String(port)} numaralı kapı kullanımda.`
        : "Engelsiz başlatılamadı.",
    );
    process.exit(1);
  }
  // The service still covers every program through DNS; only the browser setting waits.
  say(
    `⚠️ Tarayıcı kapısı (${String(port)}) açılamadı${busy ? ": başka bir Engelsiz kullanıyor" : ""}.`,
  );
}

if (systemMode) {
  const sni = new SniProxy({
    host: redirect,
    httpsPort: Number(process.env.ENGELSIZ_HTTPS_PORT ?? 443),
    httpPort: Number(process.env.ENGELSIZ_HTTP_PORT ?? 80),
    otherHttpsPorts: OTHER_HTTPS_PORTS,
    resolver,
    onTunnel: opened,
    onRetry: retried,
    onProblem: (host, error) => problem(host, error, true),
    method: () => choice.current,
  });
  const dns = new DnsServer({
    upstream,
    redirect,
    isBlockPage,
    alwaysBlocked: (name) => matchesDomain(name, KNOWN_BLOCKED),
    hosts: ["127.0.0.1", "::1"],
    port: Number(process.env.ENGELSIZ_DNS_PORT ?? 53),
  });
  try {
    await sni.start();
    state.sistem.vekil = true;
    if (!sni.httpOpen) {
      say("80 numaralı kapı başka bir programda; engelli siteler https:// ile açılır, http:// ile açılmaz.");
    }
    await dns.start();
    state.sistem.dns = true;
    say(
      `Bütün programlar için hazır: DNS 127.0.0.1:${String(dns.port)}, sorulan DNS: ${upstream.join(", ")}`,
    );
  } catch (error) {
    state.sistem.hata = typeof error?.code === "string" ? error.code : "başlatılamadı";
    say(
      `⚠️ Bütün programlar modu açılamadı (${state.sistem.hata}): 53 ya da 443 numaralı kapı başka bir programda olabilir.`,
    );
  }
}

if (apiKey === undefined) {
  console.info(
    [
      "",
      "  Engelsiz çalışıyor ✅  (bu pencere açık kaldıkça)",
      "",
      `  Otomatik ayar adresi: ${proxy.pacUrl}`,
      "",
      "  İlk kullanımda bir kez: Windows Ayarlar → Ağ ve İnternet → Ara sunucu (Proxy)",
      '  → "Kurulum betiği kullan" → Ayarla → aç → yukarıdaki adresi yapıştır → Kaydet.',
      "  Sonra tarayıcıyı ve uygulamaları kapatıp yeniden aç.",
      "",
      "  Bütün programlar için: Engelsiz.exe → Kur.",
      "",
    ].join(NL),
  );
} else {
  say(
    systemMode
      ? "Engelsiz çalışıyor (hizmet)."
      : "Engelsiz çalışıyor. Bütün siteler Engelsiz'den geçiyor; engelli olanlar açılıyor.",
  );
}

try {
  const learned = await learnBlockPages(systemMode ? { system: serverSource(upstream) } : {});
  for (const address of learned) say(`İnternet şirketinin engel sayfası öğrenildi: ${address}`);
} catch {
  // Only a help; the known warning page is already there.
}

await checkDiscord();
// Every few minutes; every minute while Discord does not open, so it is back soon after the internet.
setInterval(() => {
  if (state.deneme === "hata" || Date.now() - lastCheck >= CHECK_EVERY_MS) void checkDiscord();
}, 60_000);

const shutdown = () => {
  void proxy.stop().finally(() => process.exit(0));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
