/**
 * Engelsiz for Node programs that ignore Windows' proxy settings.
 * Load it before the program starts:
 *
 *   set NODE_OPTIONS=--import=file:///C:/Engelsiz/kanca.js
 *
 * From then on the program opens Discord (and the sites in siteler.txt) the
 * Engelsiz way by itself; the Engelsiz window does not have to be open.
 */
import { readSites } from "./lib/liste.js";
import { installTlsBypass } from "./lib/node-kancasi.js";
import { matchesDomain } from "./lib/siteler.js";
import { CleanResolver } from "./lib/temiz-dns.js";

const { domains } = readSites();
installTlsBypass({
  resolver: new CleanResolver(),
  shouldBypass: (host) => matchesDomain(host, domains),
});
