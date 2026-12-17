// The user's own MCP servers, offered to the side panel chat.
//
// Source of truth for WHAT exists is the user's claude.json (top-level
// `mcpServers`); this module only decides what the panel may offer and keeps the
// user's choice of which of those to turn on. Nothing here ever hands a url,
// header, env or command to the panel -- `list()` carries names and flags only.

import { readFileSync, writeFileSync, chmodSync, mkdirSync, existsSync, watch } from "node:fs";
import { dirname, basename } from "node:path";

// A server name becomes the tool prefix `mcp__<name>`, so it has to be a plain
// token. `chrome` is the key the panel's own config uses for this bridge.
// "__" is excluded as well: the CLI splits `mcp__<server>__<tool>` on it, so
// `my__srv` would be read as server `my`, tool `srv`.
const NAME_RE = /^(?!.*__)[A-Za-z0-9_-]+$/;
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

// A status string ends up in a system prompt and in a frame to the panel, and it
// can originate in a child process, so only a plain lowercase token is kept.
const STATUS_RE = /^[a-z][a-z-]{0,31}$/;
/** A status the rest of the system may carry: a plain token, else "unknown". */
export function normalizeMcpStatus(status) {
  return typeof status === "string" && STATUS_RE.test(status) ? status : "unknown";
}

/**
 * Read the `Status:` line of `claude mcp get <name>` (real sample, 2026-12-17:
 * `  Status: ✔ Connected` / `  Status: ! Needs authentication`).
 * null = nothing recognisable, which callers treat as "no new information".
 */
export function parseMcpGetStatus(stdout) {
  if (typeof stdout !== "string") return null;
  const line = /^\s*Status:\s*(.*)$/m.exec(stdout);
  if (!line) return null;
  const word = line[1].replace(/^[^A-Za-z]+/, "");
  if (/^Connected\b/i.test(word)) return "connected";
  if (/^Needs authentication\b/i.test(word)) return "needs-auth";
  if (/^Failed\b/i.test(word)) return "failed";
  return null;
}

const isSupported = (type) => type === "http" || type === "sse";

// Names, types and support only -- never `enabled`, so ticking a box is not a "change".
const signatureOf = (list) => JSON.stringify(list.map(({ name, type, supported }) => [name, type, supported]));

export class PanelMcpStore {
  constructor({ claudeJsonPath, enabledPath, bridgePort, log } = {}) {
    this.claudeJsonPath = claudeJsonPath;
    this.enabledPath = enabledPath;
    this.bridgePort = bridgePort;
    this.log = typeof log === "function" ? log : () => {};
    // name -> last known connection status. Memory only: it is a fact about the
    // moment (a login can expire or be completed in a terminal), not a choice.
    this.statuses = new Map();
    // name -> how many times setStatus ran for it. A slow probe records this when
    // it starts and drops its answer if it moved, so an older reading can never
    // overwrite a newer one (e.g. a turn's init that landed in between).
    this.statusVersions = new Map();
  }

  /** How many times setStatus has been called for `name` (0 = never). */
  statusVersion(name) {
    return this.statusVersions.get(name) ?? 0;
  }

  /** Last known status of `name`, or null. */
  statusOf(name) {
    return this.statuses.get(name) ?? null;
  }

  /** Record a status (null clears). Returns true when the stored value changed. */
  setStatus(name, status) {
    this.statusVersions.set(name, this.statusVersion(name) + 1);
    const next = status === null || status === undefined ? null : normalizeMcpStatus(status);
    const prev = this.statusOf(name);
    if (prev === next) return false;
    if (next === null) this.statuses.delete(name);
    else this.statuses.set(name, next);
    return true;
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

  /** [{ name, type, supported, enabled, status }] sorted by name. Prunes names that left claude.json. */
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
      return { name, type, supported, enabled: on.has(name) && supported, status: this.statusOf(name) };
    });
  }

  /** Keep only listed, supported names; persist; return the fresh list. null (and no write) when claude.json is unreadable. */
  setEnabled(names) {
    const listable = this.#listable();
    if (listable === null) return null; // nothing is known to be valid; do not overwrite the saved choice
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
    return signatureOf(this.list());
  }

  /**
   * Call `onChange(list)` when the set of listable servers changes, or when a check
   * had to prune the saved choice. Returns an idempotent close().
   *
   * The parent DIRECTORY is watched, not the file: the Claude CLI rewrites claude.json
   * by atomic rename, which orphans a watch on the old inode. The file also changes
   * constantly for unrelated reasons (history, counters), hence the signature compare.
   * An unreadable claude.json (mid-write, broken) is "no change": the previous signature
   * stays, nothing fires, and list() already refuses to prune on it.
   */
  watch(onChange, { debounceMs = 500 } = {}) {
    const dir = dirname(this.claudeJsonPath);
    const base = basename(this.claudeJsonPath);
    let lastSig = null;
    let timer = null;
    let closed = false;
    let watcher = null;

    const readable = () => readClaudeMcpServers(this.claudeJsonPath) !== null;
    const check = () => {
      timer = null;
      if (closed || !readable()) return;
      try {
        const before = this.#readEnabledRaw();
        const list = this.list();
        const pruned = this.#readEnabledRaw() !== before;
        const sig = signatureOf(list);
        if (sig === lastSig && !pruned) return;
        lastSig = sig;
        onChange(list);
      } catch (e) {
        this.log(`panel-mcp: watch check failed: ${e.message}`);
      }
    };

    try {
      if (readable()) lastSig = this.signature();
      watcher = watch(dir, { persistent: false }, (_event, filename) => {
        // Some platforms report no filename; recheck then, the signature compare is cheap.
        if (closed || (filename && String(filename) !== base)) return;
        clearTimeout(timer);
        timer = setTimeout(check, debounceMs);
        timer.unref();
      });
      watcher.on("error", (e) => this.log(`panel-mcp: watcher error: ${e.message}`));
      watcher.unref?.();
    } catch (e) {
      this.log(`panel-mcp: could not watch ${dir}: ${e.message}`);
      return () => {};
    }

    return () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      timer = null;
      watcher?.close();
    };
  }

  #readEnabledRaw() {
    try {
      return readFileSync(this.enabledPath, "utf8");
    } catch {
      return null;
    }
  }
}
