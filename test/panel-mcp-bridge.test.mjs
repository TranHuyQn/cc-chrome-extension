// The /panel protocol for the user's MCP servers: list, enable, broadcast, and
// the way an enabled server reaches the spawned `claude`.
//
// Real bridge, no browser. HOME/USERPROFILE point at a temp dir so the bridge
// reads a fixture ~/.claude.json and writes ~/.cc-chrome-bridge/panel/ there —
// never the developer's real files. `claude` is a shim that records its argv and
// the --mcp-config file's content (the bridge deletes it when the turn ends),
// then hands over to test/fake-claude-mcp.mjs.
//
// Usage: node test/panel-mcp-bridge.test.mjs

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import WebSocket from "ws";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "panelmcpbridgetoken1";
const ORIGIN = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
const PORT = 8794;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, cond, detail = "") {
  const ok = !!cond;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -- ${detail}`}`);
  if (!ok) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const workdir = mkdtempSync(join(tmpdir(), "cc-panel-mcp-bridge-"));
const home = join(workdir, "home");
mkdirSync(home, { recursive: true });
const claudeJson = join(home, ".claude.json");
const enabledFile = join(home, ".cc-chrome-bridge", "panel", "panel-mcp.json");

const SECRET_URL = "https://mcp.example.test/github-secret-path";
const SECRET_TOKEN = "ghp_supersecret_header_value";
const writeClaudeJson = (servers) => {
  // Atomic rename, the way the Claude CLI rewrites this file.
  const tmp = join(home, `.claude.json.tmp-${Date.now()}`);
  writeFileSync(tmp, JSON.stringify({ numStartups: 7, mcpServers: servers }));
  renameSync(tmp, claudeJson);
};
writeClaudeJson({
  github: { type: "http", url: SECRET_URL, headers: { Authorization: `Bearer ${SECRET_TOKEN}` } },
  local: { type: "stdio", command: "echo", args: ["hi"] },
  nexlev: { type: "http", url: "https://nexlev.example.test/mcp" },
  authpre: { type: "http", url: "https://authpre.example.test/mcp" },
});
// authpre is enabled before the bridge ever starts: the startup probe must find it.
mkdirSync(dirname(enabledFile), { recursive: true });
writeFileSync(enabledFile, JSON.stringify({ enabled: ["authpre"] }));

// --- claude shim -------------------------------------------------------------
const shimDir = join(workdir, "bin");
mkdirSync(shimDir, { recursive: true });
const argvLog = join(workdir, "argv.json");
const configLog = join(workdir, "config.json");
const probeLog = join(workdir, "probes.log");
// When this file exists, every turn of the shim opens with a system/init line
// carrying its content as `mcp_servers` (what the real CLI reports).
const initFile = join(workdir, "init-servers.json");
const wrapper = join(shimDir, "recorder.mjs");
writeFileSync(wrapper, `
import { writeFileSync, readFileSync, appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
// \`claude mcp get <name>\`: answer with the real output shape (captured 2026-12-17)
// and leave without touching the turn records. nexlev is slow on purpose, so a
// test can see that mcp_set does not wait for the probe.
if (argv[0] === "mcp" && argv[1] === "get") {
  const name = argv[2];
  appendFileSync(${JSON.stringify(probeLog)}, name + " " + process.cwd() + "\\n");
  const needsAuth = name === "nexlev" || name === "authpre";
  if (name === "nexlev") await new Promise((r) => setTimeout(r, 800));
  process.stdout.write(name + ":\\n  Scope: User config (available in all your projects)\\n  Status: " +
    (needsAuth ? "! Needs authentication" : "\u2714 Connected") + "\\n  Type: http\\n");
  process.exit(0);
}
writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(argv));
try { process.stdout.write(JSON.stringify({ type: "system", subtype: "init", mcp_servers: JSON.parse(readFileSync(${JSON.stringify(initFile)}, "utf8")) }) + "\\n"); } catch { /* no init requested */ }
const i = argv.indexOf("--mcp-config");
if (i !== -1) writeFileSync(${JSON.stringify(configLog)}, readFileSync(argv[i + 1], "utf8"));
await import(${JSON.stringify(pathToFileUrl(join(root, "test", "fake-claude-mcp.mjs")))});
`);
function pathToFileUrl(p) {
  return new URL(`file://${p.startsWith("/") ? "" : "/"}${p.replace(/\\/g, "/")}`).href;
}
const shim = join(shimDir, process.platform === "win32" ? "claude.cmd" : "claude");
if (process.platform === "win32") {
  writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${wrapper}" %*\r\n`);
} else {
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapper)} "$@"\n`);
  chmodSync(shim, 0o755);
}

const server = spawn(process.execPath, [join(root, "server", "index.js"), "--http"], {
  env: {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CC_CHROME_CLAUDE_BIN: shim,
    CC_CHROME_TOKENS: `${TOKEN}=panelmcpbridge`,
    CC_CHROME_HOST: "127.0.0.1",
    CC_CHROME_PORT: String(PORT),
  },
  stdio: ["ignore", "ignore", "pipe"],
});
const serverLog = [];
server.stderr.setEncoding("utf8");
server.stderr.on("data", (chunk) => serverLog.push(chunk));

async function waitForHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  return false;
}

// A stand-in extension so the fake claude's list_tabs call gets an answer.
let ext = null;
function cleanup() {
  try { ext?.close(); } catch { /* ignore */ }
  try { panelA?.close(); panelB?.close(); panelC?.close(); } catch { /* ignore */ }
  server.kill();
  try { rmSync(workdir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function openPanel() {
  const frames = [];
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/panel`, [`ccchrome.token.${TOKEN}`], {
    headers: { origin: ORIGIN },
  });
  ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
  const send = (obj) => ws.send(JSON.stringify(obj));
  const waitFor = async (predicate, ms = 8000, from = 0) => {
    for (let i = 0; i < ms / 50; i++) {
      const hit = frames.slice(from).find(predicate);
      if (hit) return hit;
      await sleep(50);
    }
    return null;
  };
  return { ws, frames, send, waitFor, close: () => ws.close() };
}

let panelA = null;
let panelB = null;
let panelC = null;
try {
  check("server came up", await waitForHealth(), serverLog.join(""));

  ext = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, [`ccchrome.token.${TOKEN}`], { headers: { origin: ORIGIN } });
  ext.on("open", () => ext.send(JSON.stringify({ type: "hello", client: "test-stand-in", version: "3.3.0" })));
  ext.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.type !== "request") return;
    ext.send(JSON.stringify({ type: "response", id: msg.id, result: { tabs: [] } }));
  });
  for (let i = 0; i < 50 && ext.readyState !== 1; i++) await sleep(100);

  panelA = openPanel();
  panelB = openPanel();
  await panelA.waitFor((f) => f.type === "hello");
  await panelB.waitFor((f) => f.type === "hello");

  // mcp_list works before any `start`.
  panelA.send({ type: "mcp_list" });
  const early = await panelA.waitFor((f) => f.type === "mcp_servers");
  check("mcp_list is answered before start", !!early, JSON.stringify(panelA.frames));
  const names = (early?.servers || []).map((s) => s.name);
  check("list holds github and local", names.includes("github") && names.includes("local"), JSON.stringify(early));
  check("stdio server is listed but unsupported", early?.servers.find((s) => s.name === "local")?.supported === false);
  const wire = JSON.stringify(early);
  check("list carries no url, headers or secrets",
    !!early && !/"url"|"headers"|"command"|"args"/.test(wire) && !wire.includes(SECRET_URL) && !wire.includes(SECRET_TOKEN), wire);

  // start both panels; ready advertises the feature.
  panelA.send({ type: "start", sessionId: null, model: "sonnet", protocol: 3 });
  panelB.send({ type: "start", sessionId: null, model: "sonnet", protocol: 3 });
  const readyA = await panelA.waitFor((f) => f.type === "ready");
  const readyB = await panelB.waitFor((f) => f.type === "ready");
  check("ready.features contains mcp (A)", readyA?.features?.includes("mcp") && readyA.features.includes("images"), JSON.stringify(readyA));
  check("ready.features contains mcp (B)", readyB?.features?.includes("mcp"), JSON.stringify(readyB));

  // enable github from A -> both panels hear about it.
  const markA = panelA.frames.length;
  const markB = panelB.frames.length;
  panelA.send({ type: "mcp_set", enabled: ["github"] });
  const gotA = await panelA.waitFor((f) => f.type === "mcp_servers", 8000, markA);
  const gotB = await panelB.waitFor((f) => f.type === "mcp_servers", 8000, markB);
  check("asking panel gets mcp_servers with github enabled", gotA?.servers.find((s) => s.name === "github")?.enabled === true, JSON.stringify(gotA));
  check("the OTHER panel gets mcp_servers with github enabled", gotB?.servers.find((s) => s.name === "github")?.enabled === true, JSON.stringify(gotB));
  check("enabled list persisted as {enabled:[github]}",
    existsSync(enabledFile) && readFileSync(enabledFile, "utf8") === JSON.stringify({ enabled: ["github"] }),
    existsSync(enabledFile) ? readFileSync(enabledFile, "utf8") : "missing");
  if (process.platform !== "win32" && existsSync(enabledFile)) {
    check("enabled file is mode 0600", (statSync(enabledFile).mode & 0o777) === 0o600);
  }

  // invalid payloads
  for (const [label, payload] of [["a string", "github"], ["a non-string element", [1]], ["nothing", undefined]]) {
    const m = panelA.frames.length;
    panelA.send({ type: "mcp_set", enabled: payload });
    const err = await panelA.waitFor((f) => f.type === "error", 4000, m);
    check(`mcp_set with ${label} is refused with an error frame`,
      err?.message === "mcp_set cần 'enabled' là mảng tên server.", JSON.stringify(err));
  }
  check("a refused mcp_set leaves the saved choice alone", readFileSync(enabledFile, "utf8") === JSON.stringify({ enabled: ["github"] }));

  // a turn carries the enabled server
  panelA.send({ type: "prompt", text: "xin chào" });
  const end = await panelA.waitFor((f) => f.type === "turn_end", 20000);
  check("turn ends ok", end?.ok === true, JSON.stringify(end) + serverLog.join(""));
  const argv = existsSync(argvLog) ? JSON.parse(readFileSync(argvLog, "utf8")) : [];
  const allowed = argv[argv.indexOf("--allowedTools") + 1] || "";
  check("--allowedTools includes mcp__github and the base chrome tools",
    allowed.split(",").includes("mcp__github") && allowed.split(",").includes("mcp__chrome"), allowed);
  const cfg = existsSync(configLog) ? JSON.parse(readFileSync(configLog, "utf8")) : {};
  check("--mcp-config file has github and chrome", !!cfg.mcpServers?.github && !!cfg.mcpServers?.chrome, JSON.stringify(Object.keys(cfg.mcpServers || {})));
  check("stdio server never reaches --mcp-config", !cfg.mcpServers?.local);
  check("no secret in argv", !JSON.stringify(argv).includes(SECRET_TOKEN) && !JSON.stringify(argv).includes(SECRET_URL));

  // ---- status: startup probe, mcp_set probe, system prompt, popover data ----
  const probesOf = (n) => (existsSync(probeLog) ? readFileSync(probeLog, "utf8").split("\n").filter((l) => l.startsWith(`${n} `)) : []);
  const statusOf = (frame, n) => frame?.servers?.find((x) => x.name === n)?.status;
  check("startup probed the server that was already enabled", probesOf("authpre").length === 1, String(probesOf("authpre").length));
  check("the probe runs in the panel directory", probesOf("authpre")[0]?.endsWith(join(home, ".cc-chrome-bridge", "panel")), probesOf("authpre")[0]);
  const authMark = panelA.frames.length;
  panelA.send({ type: "mcp_list" });
  const listed = await panelA.waitFor((f) => f.type === "mcp_servers", 4000, authMark);
  check("the startup probe's result is in the list (needs-auth)", statusOf(listed, "authpre") === "needs-auth" && statusOf(listed, "github") === "connected" && statusOf(listed, "local") === null, JSON.stringify(listed));
  check("the list carries status and still no secret", !JSON.stringify(listed).includes(SECRET_URL));

  // Enabling nexlev probes it; mcp_set answers at once and the status follows.
  const t0 = Date.now();
  const markN = panelA.frames.length;
  panelA.send({ type: "mcp_set", enabled: ["github", "nexlev"] });
  const firstN = await panelA.waitFor((f) => f.type === "mcp_servers", 4000, markN);
  check("mcp_set replies before the probe finishes", !!firstN && Date.now() - t0 < 700 && statusOf(firstN, "nexlev") === null, `${Date.now() - t0}ms ${JSON.stringify(firstN)}`);
  const laterN = await panelA.waitFor((f) => f.type === "mcp_servers" && statusOf(f, "nexlev") === "needs-auth", 6000, markN);
  check("a later mcp_servers broadcast shows nexlev needs-auth", !!laterN, JSON.stringify(panelA.frames.slice(markN)));
  const laterB = await panelB.waitFor((f) => f.type === "mcp_servers" && statusOf(f, "nexlev") === "needs-auth", 4000);
  check("the other panel hears the status too", !!laterB);

  // One probe in flight per name: flipping the box off and on again mid-probe adds none.
  const probesBefore = probesOf("nexlev").length;
  panelA.send({ type: "mcp_set", enabled: ["github"] });
  panelA.send({ type: "mcp_set", enabled: ["github", "nexlev"] });
  await sleep(300);
  panelA.send({ type: "mcp_set", enabled: ["github"] });
  panelA.send({ type: "mcp_set", enabled: ["github", "nexlev"] });
  await sleep(1500);
  check("re-enabling during an in-flight probe does not start another", probesOf("nexlev").length - probesBefore === 1, String(probesOf("nexlev").length - probesBefore));
  check("enabling github probed it once (connected, never a warning)", probesOf("github").length >= 1);

  rmSync(argvLog, { force: true });
  panelA.send({ type: "prompt", text: "cần dùng nexlev" });
  const endN = await panelA.waitFor((f) => f.type === "turn_end", 20000, markN);
  check("turn with an unauthenticated server ends ok", endN?.ok === true, JSON.stringify(endN));
  const argvN = existsSync(argvLog) ? JSON.parse(readFileSync(argvLog, "utf8")) : [];
  const sysN = argvN[argvN.indexOf("--append-system-prompt") + 1] || "";
  check("--append-system-prompt names nexlev and why", sysN.includes("nexlev — cần đăng nhập"), sysN);
  check("...and not the connected github", !sysN.includes("github —"), sysN);
  check("...and the mcp get probe never overwrote the turn's argv record", argvN.includes("--append-system-prompt") && argvN[0] !== "mcp", JSON.stringify(argvN.slice(0, 3)));
  check("no mcp_status frame reaches the panel", !panelA.frames.some((f) => f.type === "mcp_status"));
  panelA.send({ type: "mcp_set", enabled: ["github"] });
  await sleep(200);

  // A probe that starts before a turn's init and finishes after it must not
  // overwrite the newer answer. nexlev's probe takes 800 ms and says needs-auth;
  // the turn's init (sent meanwhile) says connected, and that has to be the end state.
  writeFileSync(initFile, JSON.stringify([{ name: "chrome", status: "connected" }, { name: "github", status: "connected" }, { name: "nexlev", status: "connected" }]));
  const markR = panelA.frames.length;
  panelA.send({ type: "mcp_set", enabled: ["github", "nexlev"] });
  panelA.send({ type: "prompt", text: "một lượt khi probe đang chạy" });
  const endR = await panelA.waitFor((f) => f.type === "turn_end", 20000, markR);
  check("race: the turn ends ok", endR?.ok === true, JSON.stringify(endR));
  const initSeen = await panelA.waitFor((f) => f.type === "mcp_servers" && statusOf(f, "nexlev") === "connected", 4000, markR);
  check("race: the turn's init set nexlev connected", !!initSeen, JSON.stringify(panelA.frames.slice(markR).filter((f) => f.type === "mcp_servers").map((f) => statusOf(f, "nexlev"))));
  await sleep(1500); // the slow probe has finished by now
  const markL = panelA.frames.length;
  panelA.send({ type: "mcp_list" });
  const afterRace = await panelA.waitFor((f) => f.type === "mcp_servers", 4000, markL);
  check("race: the late probe did not overwrite init's status", statusOf(afterRace, "nexlev") === "connected", String(statusOf(afterRace, "nexlev")));
  rmSync(initFile, { force: true });
  panelA.send({ type: "mcp_set", enabled: ["github"] });
  await sleep(200);

  // A panel that never declared protocol 3 (an extension nobody reloaded, e.g. a
  // second Chrome profile) has no MCP button, no warnings and no way to untick:
  // it must not inherit the ticked servers from the other panels.
  rmSync(argvLog, { force: true });
  rmSync(configLog, { force: true });
  panelC = openPanel();
  await panelC.waitFor((f) => f.type === "hello");
  panelC.send({ type: "start", sessionId: null, model: "sonnet", protocol: 2 });
  await panelC.waitFor((f) => f.type === "ready");
  panelC.send({ type: "prompt", text: "xin chào" });
  const endC = await panelC.waitFor((f) => f.type === "turn_end", 20000);
  check("protocol 2 panel: turn ends ok", endC?.ok === true, JSON.stringify(endC) + serverLog.join(""));
  const argvC = existsSync(argvLog) ? JSON.parse(readFileSync(argvLog, "utf8")) : [];
  const allowedC = argvC[argvC.indexOf("--allowedTools") + 1] || "";
  check("protocol 2 panel: --allowedTools has no mcp__github",
    allowedC.split(",").includes("mcp__chrome") && !allowedC.includes("github"), allowedC);
  const cfgC = existsSync(configLog) ? JSON.parse(readFileSync(configLog, "utf8")) : {};
  check("protocol 2 panel: --mcp-config has only chrome",
    JSON.stringify(Object.keys(cfgC.mcpServers || {})) === '["chrome"]', JSON.stringify(Object.keys(cfgC.mcpServers || {})));
  check("protocol 2 panel: no secret reaches the config file", !JSON.stringify(cfgC).includes(SECRET_TOKEN));
  panelC.close();

  // claude.json loses github -> both panels are told, without any request.
  const m2A = panelA.frames.length;
  const m2B = panelB.frames.length;
  writeClaudeJson({ local: { type: "stdio", command: "echo", args: ["hi"] } });
  const hasNoGithub = (f) => f.type === "mcp_servers" && !f.servers.some((s) => s.name === "github");
  const goneA = await panelA.waitFor(hasNoGithub, 8000, m2A);
  const goneB = await panelB.waitFor(hasNoGithub, 8000, m2B);
  check("panel A is told github was removed", !!goneA, JSON.stringify(panelA.frames.slice(m2A)));
  check("panel B is told github was removed", !!goneB, JSON.stringify(panelB.frames.slice(m2B)));
  check("saved list is pruned to {enabled:[]} once github is gone",
    readFileSync(enabledFile, "utf8") === JSON.stringify({ enabled: [] }), readFileSync(enabledFile, "utf8"));

  // mcp_set while claude.json is unreadable: error to the asker only, nothing
  // broadcast, nothing written.
  writeClaudeJson({ github: { type: "http", url: SECRET_URL }, local: { type: "stdio", command: "echo" } });
  await sleep(1200); // let the watcher settle on the restored fixture
  const savedBefore = readFileSync(enabledFile, "utf8");
  writeFileSync(claudeJson, "{ broken");
  const m3A = panelA.frames.length;
  const m3B = panelB.frames.length;
  panelA.send({ type: "mcp_set", enabled: ["github"] });
  const errA = await panelA.waitFor((f) => f.type === "error", 4000, m3A);
  check("mcp_set on an unreadable claude.json gets an error frame",
    errA?.message === "Không đọc được ~/.claude.json — thử lại sau.", JSON.stringify(errA));
  await sleep(300);
  check("...and nothing is broadcast to the other panel",
    !panelB.frames.slice(m3B).some((f) => f.type === "mcp_servers"), JSON.stringify(panelB.frames.slice(m3B)));
  check("...and the saved file is unchanged", readFileSync(enabledFile, "utf8") === savedBefore);
  writeClaudeJson({ local: { type: "stdio", command: "echo", args: ["hi"] } });
} finally {
  cleanup();
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
if (failures) console.log("server log:\n" + serverLog.join(""));
process.exit(failures ? 1 : 0);
