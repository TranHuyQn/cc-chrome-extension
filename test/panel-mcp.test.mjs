// Usage: node test/panel-mcp.test.mjs
//
// PanelMcpStore reads the user's MCP servers from a claude.json, filters out
// what the panel must never offer, and persists which ones are enabled. Every
// path is an explicit temp path: this test never touches the real ~/.claude.json.

import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from "node:fs";
import { PanelMcpStore, readClaudeMcpServers, isSelfUrl } from "../server/panel-mcp.js";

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
  },
});
const writeFixture = (obj) => writeFileSync(claudeJsonPath, typeof obj === "string" ? obj : JSON.stringify(obj));
const readEnabled = () => JSON.parse(readFileSync(enabledPath, "utf8"));
const makeStore = () => new PanelMcpStore({ claudeJsonPath, enabledPath, bridgePort: PORT });

try {
  // ---- helpers ----------------------------------------------------------
  check("isSelfUrl: localhost + bridge port", isSelfUrl("http://localhost:23949/mcp", PORT) === true);
  check("isSelfUrl: 127.0.0.1 + bridge port", isSelfUrl("http://127.0.0.1:23949/mcp", PORT) === true);
  check("isSelfUrl: [::1] + bridge port", isSelfUrl("http://[::1]:23949/mcp", PORT) === true);
  check("isSelfUrl: loopback, other port", isSelfUrl("http://127.0.0.1:9999/mcp", PORT) === false);
  check("isSelfUrl: remote host", isSelfUrl("https://mcp.atlassian.com/v2/mcp", PORT) === false);
  check("isSelfUrl: garbage", isSelfUrl("not a url", PORT) === false);

  check("readClaudeMcpServers: missing file -> null", readClaudeMcpServers(claudeJsonPath) === null);
  writeFixture("{ broken");
  check("readClaudeMcpServers: broken JSON -> null", readClaudeMcpServers(claudeJsonPath) === null);
  writeFixture({ numStartups: 1 });
  check("readClaudeMcpServers: no mcpServers -> {}", same(readClaudeMcpServers(claudeJsonPath), {}));
  writeFixture(fixture());
  check("readClaudeMcpServers: returns the mcpServers map",
    same(Object.keys(readClaudeMcpServers(claudeJsonPath)).sort(),
      ["atlassian", "bad name", "chrome", "chrome-profile2", "firefox", "github"]));

  // ---- list --------------------------------------------------------------
  let store = makeStore();
  let list = store.list();
  check("list: filtered + sorted by name", same(list.map((s) => s.name), ["atlassian", "firefox", "github"]), JSON.stringify(list));
  check("list: stdio is unsupported", list.find((s) => s.name === "firefox")?.supported === false);
  check("list: http is supported", list.find((s) => s.name === "github")?.supported === true);
  check("list: nothing enabled without an enabled file", list.every((s) => s.enabled === false));
  check("list: only name/type/supported/enabled keys",
    list.every((s) => same(Object.keys(s).sort(), ["enabled", "name", "supported", "type"])));
  const dump = JSON.stringify(list);
  for (const secret of ["url", "headers", "command", "Authorization", TOKEN, "args", "env"]) {
    check(`list: leaks no "${secret}"`, !dump.includes(secret));
  }
  check("list: does not create the enabled file", !existsSync(enabledPath));
  const sig0 = store.signature();
check("signature: stable across instances", sig0 === makeStore().signature());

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

  // ---- broken claude.json must not wipe the saved choice -----------------
  store.setEnabled(["github", "atlassian"]);
  const before = readFileSync(enabledPath, "utf8");
  writeFixture("{ broken");
  check("broken claude.json: list() is empty", same(store.list(), []));
  check("broken claude.json: enabled file untouched", readFileSync(enabledPath, "utf8") === before);
  check("broken claude.json: enabledConfigs() is {}", same(store.enabledConfigs(), {}));
  check("broken claude.json: setEnabled() leaves the file alone", same(store.setEnabled(["github"]), []) && readFileSync(enabledPath, "utf8") === before);
  writeFixture(fixture());
  check("recovered claude.json: choice survived", store.list().filter((s) => s.enabled).map((s) => s.name).join() === "atlassian,github");

  // ---- enabled file damage -----------------------------------------------
  writeFileSync(enabledPath, "{ nope");
  check("broken enabled file: nothing enabled", store.list().every((s) => s.enabled === false));
  rmSync(enabledPath);
  check("missing enabled file: nothing enabled", store.list().every((s) => s.enabled === false));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
