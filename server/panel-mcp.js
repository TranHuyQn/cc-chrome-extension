// The user's own MCP servers, offered to the side panel chat.
//
// Source of truth for WHAT exists is the user's claude.json (top-level
// `mcpServers`); this module only decides what the panel may offer and keeps the
// user's choice of which of those to turn on. Nothing here ever hands a url,
// header, env or command to the panel -- `list()` carries names and flags only.

import { readFileSync, writeFileSync, chmodSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";

// A server name becomes the tool prefix `mcp__<name>`, so it has to be a plain
// token. `chrome` is the key the panel's own config uses for this bridge.
const NAME_RE = /^[A-Za-z0-9_-]+$/;
// `__proto__`/`constructor`/`prototype` never name a real server and are hazardous as object keys.
const RESERVED = new Set(["chrome", "__proto__", "constructor", "prototype"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Read `mcpServers` from a claude.json. null = missing/unreadable/broken JSON; {} = readable but none. */
export function readClaudeMcpServers(path) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  // A root that is not a plain object (null, array, number...) is not a claude.json
  // we understand: report it as unreadable so nothing downstream prunes on it.
  if (!isPlainObject(parsed)) return null;
  return isPlainObject(parsed.mcpServers) ? parsed.mcpServers : {};
}

/** True when `url` points at this very bridge (loopback host + the bridge's port). */
export function isSelfUrl(url, bridgePort) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const port = u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
  return LOOPBACK_HOSTS.has(u.hostname) && port === String(bridgePort);
}

function serverType(entry) {
  if (typeof entry.type === "string" && entry.type) return entry.type;
  return entry.command ? "stdio" : "unknown";
}

const isSupported = (type) => type === "http" || type === "sse";

export class PanelMcpStore {
  constructor({ claudeJsonPath, enabledPath, bridgePort, log } = {}) {
    this.claudeJsonPath = claudeJsonPath;
    this.enabledPath = enabledPath;
    this.bridgePort = bridgePort;
    this.log = typeof log === "function" ? log : () => {};
  }

  // Servers the panel may show, keyed by name. null when claude.json is unreadable.
  #listable() {
    const all = readClaudeMcpServers(this.claudeJsonPath);
    if (all === null) return null;
    const out = new Map();
    for (const [name, entry] of Object.entries(all)) {
      if (!NAME_RE.test(name) || RESERVED.has(name)) continue;
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.url === "string" && isSelfUrl(entry.url, this.bridgePort)) continue;
      const type = serverType(entry);
      // Without a string url an http/sse entry would break the whole --mcp-config.
      const supported = isSupported(type) && typeof entry.url === "string";
      out.set(name, { entry, type, supported });
    }
    return out;
  }

  #readEnabled() {
    try {
      const parsed = JSON.parse(readFileSync(this.enabledPath, "utf8"));
      return Array.isArray(parsed?.enabled) ? parsed.enabled.filter((n) => typeof n === "string") : [];
    } catch {
      return [];
    }
  }

  #writeEnabled(names) {
    mkdirSync(dirname(this.enabledPath), { recursive: true });
    writeFileSync(this.enabledPath, JSON.stringify({ enabled: names }), { mode: 0o600 });
    // writeFileSync's `mode` only applies when it creates the file.
    if (process.platform !== "win32") chmodSync(this.enabledPath, 0o600);
  }

  /** [{ name, type, supported, enabled }] sorted by name. Prunes names that left claude.json. */
  list() {
    const listable = this.#listable();
    if (listable === null) return []; // unreadable claude.json says nothing about the saved choice
    const saved = this.#readEnabled();
    const kept = saved.filter((n) => listable.has(n));
    if (kept.length !== saved.length && existsSync(this.enabledPath)) {
      try {
        this.#writeEnabled(kept);
      } catch (e) {
        this.log(`panel-mcp: could not prune enabled list: ${e.message}`);
      }
    }
    const on = new Set(kept);
    return [...listable.keys()].sort().map((name) => {
      const { type, supported } = listable.get(name);
      return { name, type, supported, enabled: on.has(name) && supported };
    });
  }

  /** Keep only listed, supported names; persist; return the fresh list. */
  setEnabled(names) {
    const listable = this.#listable();
    if (listable === null) return []; // nothing is known to be valid; do not overwrite the saved choice
    const wanted = Array.isArray(names) ? names : [];
    const kept = [...new Set(wanted)].filter((n) => typeof n === "string" && listable.get(n)?.supported);
    this.#writeEnabled(kept);
    return this.list();
  }

  /** Raw entries of servers that are enabled AND supported, read from claude.json right now. */
  enabledConfigs() {
    const listable = this.#listable();
    if (listable === null) return {};
    const out = Object.create(null);
    for (const name of this.#readEnabled()) {
      const hit = listable.get(name);
      if (hit?.supported) out[name] = hit.entry;
    }
    return out;
  }

  /** Stable string over the listable set (names, types, support) -- not over `enabled`. Goes through list(), so it may prune. */
  signature() {
    return JSON.stringify(this.list().map(({ name, type, supported }) => [name, type, supported]));
  }
}
