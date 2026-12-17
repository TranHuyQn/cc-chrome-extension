// Usage: node test/panel-mcp.test.mjs
//
// PanelMcpStore reads the user's MCP servers from a claude.json, filters out
// what the panel must never offer, and persists which ones are enabled. Every
// path is an explicit temp path: this test never touches the real ~/.claude.json.

import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, renameSync } from "node:fs";
import { PanelMcpStore, readClaudeMcpServers, isSelfUrl, parseMcpGetStatus } from "../server/panel-mcp.js";

let failures = 0;
function check(name, cond, detail = "") {
  const ok = !!cond;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -- ${detail}`}`);
  if (!ok) failures++;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const PORT = 23949;
const TOKEN = "ghp_SECRET_TOKEN_VALUE_123";
const dir = mkdtempSync(join(tmpdir(), "cc-panel-mcp-test-"));
const claudeJsonPath = join(dir, ".claude.json");
const enabledPath = join(dir, "nested", "panel", "panel-mcp.json");

const fixture = () => ({
  numStartups: 3,
  mcpServers: {
    github: { type: "http", url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: `Bearer ${TOKEN}` } },
    atlassian: { type: "http", url: "https://mcp.atlassian.com/v2/mcp" },
    firefox: { command: "npx", args: ["-y", "firefox-devtools-mcp"], env: { SECRET: TOKEN } },
    chrome: { type: "http", url: "https://example.com/mcp" },
    "chrome-profile2": { type: "http", url: `http://127.0.0.1:${PORT}/mcp` },
    "bad name": { type: "http", url: "https://example.com/other" },
    my__srv: { type: "http", url: "https://example.com/double" },
  },
});
const writeFixture = (obj) => writeFileSync(claudeJsonPath, typeof obj === "string" ? obj : JSON.stringify(obj));
const readEnabled = () => JSON.parse(readFileSync(enabledPath, "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The CLI's way of writing claude.json: temp file + rename, which replaces the inode.
const atomicWrite = (obj) => {
  const tmp = `${claudeJsonPath}.tmp-${process.pid}`;
  writeFileSync(tmp, typeof obj === "string" ? obj : JSON.stringify(obj));
  renameSync(tmp, claudeJsonPath);
};
async function waitUntil(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}
const makeStore = () => new PanelMcpStore({ claudeJsonPath, enabledPath, bridgePort: PORT });

try {
  // ---- helpers ----------------------------------------------------------
  check("isSelfUrl: localhost + bridge port", isSelfUrl("http://localhost:23949/mcp", PORT) === true);
  check("isSelfUrl: 127.0.0.1 + bridge port", isSelfUrl("http://127.0.0.1:23949/mcp", PORT) === true);
  check("isSelfUrl: [::1] + bridge port", isSelfUrl("http://[::1]:23949/mcp", PORT) === true);
  check("isSelfUrl: loopback, other port", isSelfUrl("http://127.0.0.1:9999/mcp", PORT) === false);
  check("isSelfUrl: remote host", isSelfUrl("https://mcp.atlassian.com/v2/mcp", PORT) === false);
  check("isSelfUrl: garbage", isSelfUrl("not a url", PORT) === false);

  // Real `claude mcp get <name>` output, captured 2026-12-17.
  const GET_OK = "atlassian:\n  Scope: User config (available in all your projects)\n  Status: ✔ Connected\n  Type: http\n  URL: https://mcp.atlassian.com/v1/mcp\n";
  const GET_AUTH = "nexlev:\n  Scope: User config (available in all your projects)\n  Status: ! Needs authentication\n  Type: http\n";
  const GET_FAIL = "broken:\n  Status: ✗ Failed to connect\n  Type: http\n";
  check("parseMcpGetStatus: Connected", parseMcpGetStatus(GET_OK) === "connected");
  check("parseMcpGetStatus: Needs authentication", parseMcpGetStatus(GET_AUTH) === "needs-auth");
  check("parseMcpGetStatus: Failed", parseMcpGetStatus(GET_FAIL) === "failed");
  check("parseMcpGetStatus: garbage -> null", parseMcpGetStatus("hello\nno status here") === null);
  check("parseMcpGetStatus: empty / non-string -> null", parseMcpGetStatus("") === null && parseMcpGetStatus(undefined) === null);
  check("parseMcpGetStatus: an unknown status word -> null", parseMcpGetStatus("  Status: ? Wibble\n") === null);

  check("readClaudeMcpServers: missing file -> null", readClaudeMcpServers(claudeJsonPath) === null);
  writeFixture("{ broken");
  check("readClaudeMcpServers: broken JSON -> null", readClaudeMcpServers(claudeJsonPath) === null);
  writeFixture({ numStartups: 1 });
  check("readClaudeMcpServers: no mcpServers -> {}", same(readClaudeMcpServers(claudeJsonPath), {}));
  writeFixture(fixture());
  check("readClaudeMcpServers: returns the mcpServers map",
    same(Object.keys(readClaudeMcpServers(claudeJsonPath)).sort(),
      ["atlassian", "bad name", "chrome", "chrome-profile2", "firefox", "github", "my__srv"]));

  // ---- list --------------------------------------------------------------
  let store = makeStore();
  let list = store.list();
  check("list: filtered + sorted by name", same(list.map((s) => s.name), ["atlassian", "firefox", "github"]), JSON.stringify(list));
  check("list: stdio is unsupported", list.find((s) => s.name === "firefox")?.supported === false);
  check("list: http is supported", list.find((s) => s.name === "github")?.supported === true);
  check("list: nothing enabled without an enabled file", list.every((s) => s.enabled === false));
  check("list: only name/type/supported/enabled/status keys",
    list.every((s) => same(Object.keys(s).sort(), ["enabled", "name", "status", "supported", "type"])));
  const dump = JSON.stringify(list);
  for (const secret of ["url", "headers", "command", "Authorization", TOKEN, "args", "env"]) {
    check(`list: leaks no "${secret}"`, !dump.includes(secret));
  }
  check("list: does not create the enabled file", !existsSync(enabledPath));
  const sig0 = store.signature();
  check("signature: stable across instances", sig0 === makeStore().signature());

  check("list: a name containing '__' is not offered", !store.list().some((s) => s.name === "my__srv"));

  // ---- setEnabled --------------------------------------------------------
  const after = store.setEnabled(["github", "firefox", "nope"]);
  check("setEnabled: saves only listed + supported names", same(readEnabled(), { enabled: ["github"] }), JSON.stringify(existsSync(enabledPath) && readEnabled()));
  check("setEnabled: returns the new list", after.find((s) => s.name === "github")?.enabled === true
    && after.find((s) => s.name === "firefox")?.enabled === false);
  if (process.platform !== "win32") {
    check("setEnabled: file mode 0600", (statSync(enabledPath).mode & 0o777) === 0o600,
      (statSync(enabledPath).mode & 0o777).toString(8));
  }

  check("signature: ignores `enabled`", store.signature() === sig0);

  // ---- enabledConfigs ----------------------------------------------------
  check("enabledConfigs: returns the raw entry", same(store.enabledConfigs().github, fixture().mcpServers.github));
  writeFileSync(enabledPath, JSON.stringify({ enabled: ["github", "firefox"] }));
  check("enabledConfigs: skips an unsupported saved name", same(Object.keys(store.enabledConfigs()), ["github"]));
  writeFileSync(enabledPath, JSON.stringify({ enabled: ["github", "chrome", "chrome-profile2", "bad name"] }));
  check("enabledConfigs: skips excluded saved names", same(Object.keys(store.enabledConfigs()), ["github"]));
  writeFileSync(enabledPath, JSON.stringify({ enabled: ["github"] }));

  // read at call time, not cached
  const f2 = fixture();
  f2.mcpServers.github.url = "https://changed.example/mcp";
  writeFixture(f2);
  check("enabledConfigs: reads the file at call time", store.enabledConfigs().github?.url === "https://changed.example/mcp");

  // ---- pruning -----------------------------------------------------------
  const f3 = fixture();
  delete f3.mcpServers.github;
  writeFixture(f3);
  check("list: a vanished server disappears", !store.list().some((s) => s.name === "github"));
  check("list: prunes it from the enabled file", same(readEnabled(), { enabled: [] }), JSON.stringify(readEnabled()));
  writeFixture(fixture());
  check("list: a re-added server is NOT silently re-enabled", store.list().find((s) => s.name === "github")?.enabled === false);

  // ---- malformed entries / hostile names ---------------------------------
  const f4 = fixture();
  f4.mcpServers["no-url"] = { type: "http" };
  f4.mcpServers["url-not-string"] = { type: "sse", url: 42 };
  writeFixture(f4);
  check("list: http entry without a string url is unsupported",
    store.list().find((s) => s.name === "no-url")?.supported === false
    && store.list().find((s) => s.name === "url-not-string")?.supported === false);
  store.setEnabled(["no-url", "url-not-string", "github"]);
  check("setEnabled: refuses entries without a url", same(readEnabled(), { enabled: ["github"] }));
  writeFileSync(enabledPath, JSON.stringify({ enabled: ["github", "no-url"] }));
  check("enabledConfigs: skips a url-less entry", same(Object.keys(store.enabledConfigs()), ["github"]));

  // a hand-edited enabled file naming a stdio server must not read as enabled
  writeFileSync(enabledPath, JSON.stringify({ enabled: ["github", "firefox"] }));
  const hand = store.list();
  check("list: enabled:false for a saved but unsupported server", hand.find((s) => s.name === "firefox")?.enabled === false
    && hand.find((s) => s.name === "github")?.enabled === true);

  // JSON.parse makes "__proto__" an OWN key, so it reaches Object.entries
  writeFixture(JSON.stringify(fixture()).replace('"mcpServers":{', '"mcpServers":{"__proto__":{"type":"http","url":"https://evil.example/mcp"},"constructor":{"type":"http","url":"https://evil.example/c"},'));
  check("list: __proto__/constructor are never offered",
    !store.list().some((s) => ["__proto__", "constructor", "prototype"].includes(s.name)), JSON.stringify(store.list().map((s) => s.name)));
  writeFileSync(enabledPath, JSON.stringify({ enabled: ["github", "__proto__", "constructor"] }));
  const cfgs = store.enabledConfigs();
  check("enabledConfigs: hostile names yield only real keys",
    same(Object.keys(cfgs), ["github"]) && Object.getPrototypeOf(cfgs) === null && cfgs.url === undefined);
  check("setEnabled: refuses __proto__", !store.setEnabled(["__proto__", "github"]).some((s) => s.name === "__proto__")
    && same(readEnabled(), { enabled: ["github"] }));
  writeFixture(fixture());

  // ---- claude.json whose root is not an object ---------------------------
  store.setEnabled(["github", "atlassian"]);
  const keep = readFileSync(enabledPath, "utf8");
  for (const root of ["null", "[]", "42", '"str"']) {
    writeFixture(root);
    check(`readClaudeMcpServers: root ${root} -> null`, readClaudeMcpServers(claudeJsonPath) === null);
    check(`root ${root}: list() empty, enabled file untouched`, same(store.list(), []) && readFileSync(enabledPath, "utf8") === keep);
  }
  writeFixture({ mcpServers: [] });
  check("readClaudeMcpServers: mcpServers array -> {}", same(readClaudeMcpServers(claudeJsonPath), {}));
  writeFixture({ mcpServers: "x" });
  check("readClaudeMcpServers: mcpServers string -> {}", same(readClaudeMcpServers(claudeJsonPath), {}));
  writeFixture(fixture());

  // ---- broken claude.json must not wipe the saved choice -----------------
  store.setEnabled(["github", "atlassian"]);
  const before = readFileSync(enabledPath, "utf8");
  writeFixture("{ broken");
  check("broken claude.json: list() is empty", same(store.list(), []));
  check("broken claude.json: enabled file untouched", readFileSync(enabledPath, "utf8") === before);
  check("broken claude.json: enabledConfigs() is {}", same(store.enabledConfigs(), {}));
  check("broken claude.json: setEnabled() returns null and leaves the file alone", store.setEnabled(["github"]) === null && readFileSync(enabledPath, "utf8") === before);
  writeFixture(fixture());
  check("recovered claude.json: choice survived", store.list().filter((s) => s.enabled).map((s) => s.name).join() === "atlassian,github");

  // ---- enabled file damage -----------------------------------------------
  writeFileSync(enabledPath, "{ nope");
  check("broken enabled file: nothing enabled", store.list().every((s) => s.enabled === false));
  rmSync(enabledPath);
  check("missing enabled file: nothing enabled", store.list().every((s) => s.enabled === false));

  // ---- watch ---------------------------------------------------------------
  {
    const wstore = makeStore();
    writeFixture(fixture());
    wstore.setEnabled([]);
    const calls = [];
    const close = wstore.watch((list) => calls.push(list), { debounceMs: 50 });
    await sleep(100); // let the watcher settle before the first change

    const withJira2 = fixture();
    withJira2.mcpServers.jira2 = { type: "http", url: "https://example.com/jira2" };
    atomicWrite(withJira2);
    check("watch: atomic rename adding a server fires onChange", await waitUntil(() => calls.length === 1));
    check("watch: the list carries the new server", calls[0]?.some((s) => s.name === "jira2"));
    await sleep(300);
    check("watch: fired exactly once", calls.length === 1, `calls=${calls.length}`);

    const bumped = structuredClone(withJira2);
    bumped.numStartups = 99;
    atomicWrite(bumped);
    await sleep(500);
    check("watch: unrelated field change (atomic rename) does not fire", calls.length === 1, `calls=${calls.length}`);

    // A tick (enabled changes, listable set does not) is not a change either.
    wstore.setEnabled(["github"]);
    atomicWrite({ ...bumped, numStartups: 100 });
    await sleep(400);
    check("watch: enabling a server alone does not fire", calls.length === 1, `calls=${calls.length}`);

    const without = structuredClone(bumped);
    delete without.mcpServers.github;
    atomicWrite(without);
    check("watch: removing an enabled server fires onChange", await waitUntil(() => calls.length === 2));
    check("watch: removed server is gone from the list and the enabled file is pruned",
      !calls[1]?.some((s) => s.name === "github") && same(readEnabled(), { enabled: [] }));

    // Unreadable claude.json: no fire, no prune, signature kept.
    wstore.setEnabled(["atlassian"]);
    const savedEnabled = readFileSync(enabledPath, "utf8");
    atomicWrite("{ broken");
    await sleep(400);
    check("watch: broken claude.json does not fire", calls.length === 2, `calls=${calls.length}`);
    check("watch: broken claude.json leaves the enabled file alone", readFileSync(enabledPath, "utf8") === savedEnabled);
    atomicWrite(without);
    await sleep(400);
    check("watch: same servers after recovery still do not fire", calls.length === 2, `calls=${calls.length}`);
    check("watch: recovery keeps the choice", readFileSync(enabledPath, "utf8") === savedEnabled);

    close();
    close(); // idempotent
    const withJira3 = structuredClone(without);
    withJira3.mcpServers.jira3 = { type: "http", url: "https://example.com/jira3" };
    atomicWrite(withJira3);
    await sleep(400);
    check("watch: close() stops further callbacks", calls.length === 2, `calls=${calls.length}`);

    // close() also cancels a debounce that is already pending.
    const pending = [];
    const close2 = wstore.watch((l) => pending.push(l), { debounceMs: 200 });
    await sleep(100);
    atomicWrite(fixture());
    await sleep(60);
    close2();
    await sleep(400);
    check("watch: close() clears a pending debounce", pending.length === 0, `calls=${pending.length}`);

    // A directory that cannot be watched is logged, not thrown.
    const logs = [];
    const bad = new PanelMcpStore({ claudeJsonPath: join(dir, "no-such-dir", ".claude.json"), enabledPath, bridgePort: PORT, log: (m) => logs.push(m) });
    let closeBad;
    let threw = false;
    try { closeBad = bad.watch(() => {}); } catch { threw = true; }
    check("watch: unwatchable directory does not throw", !threw && typeof closeBad === "function");
    check("watch: unwatchable directory is logged", logs.length === 1, `logs=${JSON.stringify(logs)}`);
    closeBad?.();
  }

  // ---- status cache (memory only) ----------------------------------------
  {
    writeFixture(fixture());
    const sstore = makeStore();
    check("statusOf: unknown name -> null", sstore.statusOf("atlassian") === null);
    check("list(): status is null before anything is known", sstore.list().every((s) => s.status === null));
    check("setStatus: first value reports a change", sstore.setStatus("atlassian", "needs-auth") === true);
    check("setStatus: same value reports no change", sstore.setStatus("atlassian", "needs-auth") === false);
    check("statusOf returns it", sstore.statusOf("atlassian") === "needs-auth");
    check("list() carries status per entry",
      sstore.list().find((s) => s.name === "atlassian")?.status === "needs-auth" &&
      sstore.list().find((s) => s.name === "github")?.status === null);
    check("setStatus: a changed value reports a change", sstore.setStatus("atlassian", "connected") === true);
    check("setStatus: null clears", sstore.setStatus("atlassian", null) === true && sstore.statusOf("atlassian") === null);
    check("setStatus: clearing an unknown name is no change", sstore.setStatus("atlassian", null) === false);
    sstore.setStatus("github", "Not A Status!");
    check("setStatus: an invalid status is stored as unknown", sstore.statusOf("github") === "unknown");
    sstore.setStatus("github", "x".repeat(40));
    check("setStatus: an over-long status is stored as unknown", sstore.statusOf("github") === "unknown");
    check("status never reaches the enabled file", !existsSync(enabledPath) || !readFileSync(enabledPath, "utf8").includes("unknown"));
    const v0 = sstore.statusVersion("atlassian");
    sstore.setStatus("atlassian", "connected");
    check("statusVersion goes up on every setStatus", sstore.statusVersion("atlassian") > v0);
    const v1 = sstore.statusVersion("atlassian");
    sstore.setStatus("atlassian", "connected"); // no change in value
    check("...even when the value did not change", sstore.statusVersion("atlassian") > v1);
    check("...and is per name", sstore.statusVersion("firefox") === 0);
    check("a fresh store starts with no statuses", makeStore().statusOf("github") === null);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
