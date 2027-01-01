/** Discord's own names: the app, the gateway, files and pictures, voice servers, invites. */
export const DISCORD_DOMAINS = Object.freeze([
  "discord.com",
  "discord.gg",
  "discord.gift",
  "discord.co",
  "discord.new",
  "discord.dev",
  "discord.media",
  "discordapp.com",
  "discordapp.net",
  "discordstatus.com",
  "dis.gd",
]);

const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z]{2,63}$/u;
const NL = String.fromCharCode(10);

/**
 * The name itself or any name under it: "cdn.discordapp.com" is under "discordapp.com".
 * @param {string} host
 * @param {readonly string[]} domains
 */
export function matchesDomain(host, domains) {
  const name = host.toLowerCase().replace(/[.]$/u, "");
  return domains.some((domain) => name === domain || name.endsWith(`.${domain}`));
}

/**
 * The user's own list: one site per line, "#" starts a comment. Pasted
 * addresses ("https://www.roblox.com/home") are reduced to the site name.
 * @param {string} text
 * @returns {{ domains: string[], rejected: string[] }}
 */
export function parseSiteList(text) {
  const domains = [];
  const rejected = [];
  for (const raw of text.split(NL)) {
    const line = (raw.split("#")[0] ?? "").trim().toLowerCase();
    if (line.length === 0) continue;
    const name = line
      .replace(/^[a-z]+:[/][/]/u, "")
      .replace(/^[*][.]/u, "")
      .replace(/^www[.]/u, "")
      .split("/")[0]
      ?.split(":")[0];
    if (name !== undefined && DOMAIN.test(name)) {
      if (!domains.includes(name)) domains.push(name);
    } else {
      rejected.push(raw.trim());
    }
  }
  return { domains, rejected };
}

/**
 * The proxy auto-config script Windows reads: every web address goes
 * through Engelsiz, which opens blocked sites and passes the rest through.
 * This computer, the home network and addresses with their own port stay
 * direct. If Engelsiz is closed, programs fall back to a direct connection.
 * @param {string} proxyAddress
 */
export function buildPac(proxyAddress) {
  return [
    "function FindProxyForURL(url, host) {",
    "  host = host.toLowerCase();",
    '  if (isPlainHostName(host) || host === "localhost" || host.indexOf(":") >= 0) return "DIRECT";',
    '  var local = ["*.local", "*.lan", "*.home", "*.internal", "*.localhost",',
    '    "127.*", "10.*", "192.168.*", "169.254.*"];',
    '  for (var i = 0; i < local.length; i++) if (shExpMatch(host, local[i])) return "DIRECT";',
    '  for (var n = 16; n <= 31; n++) if (shExpMatch(host, "172." + n + ".*")) return "DIRECT";',
    '  var scheme = url.substring(0, url.indexOf(":")).toLowerCase();',
    '  if (scheme !== "http" && scheme !== "https" && scheme !== "ws" && scheme !== "wss") return "DIRECT";',
    '  var authority = url.substring(url.indexOf("//") + 2).split("/")[0];',
    '  if (authority.indexOf(":") >= 0) return "DIRECT";',
    `  return "PROXY ${proxyAddress}; DIRECT";`,
    "}",
    "",
  ].join(NL);
}
