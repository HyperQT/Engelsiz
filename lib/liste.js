import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { DISCORD_DOMAINS, parseSiteList } from "./siteler.js";

/** The user's own list, next to Engelsiz's files. */
export const LIST_FILE = fileURLToPath(new URL("../siteler.txt", import.meta.url));

const LIST_TEMPLATE = [
  "# Engelsiz: Discord her zaman açık. Başka engelli siteleri buraya ekle,",
  "# her satıra bir site (örnek: roblox.com). # ile başlayan satırlar not.",
  "# Değiştirdikten sonra Engelsiz'i kapatıp yeniden aç.",
  "",
].join(String.fromCharCode(10));

/**
 * Discord plus the user's sites. The list file is created on first use.
 * @returns {{ domains: string[], extra: string[], rejected: string[] }}
 */
export function readSites() {
  let text;
  try {
    text = readFileSync(LIST_FILE, "utf8");
  } catch {
    try {
      writeFileSync(LIST_FILE, LIST_TEMPLATE, "utf8");
    } catch {
      // A read-only folder only means no list.
    }
    text = "";
  }
  const { domains: extra, rejected } = parseSiteList(text);
  const fresh = extra.filter((name) => !DISCORD_DOMAINS.includes(name));
  return { domains: [...DISCORD_DOMAINS, ...fresh], extra: fresh, rejected };
}
