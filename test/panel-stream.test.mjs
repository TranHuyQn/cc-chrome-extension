// Usage: node test/panel-stream.test.mjs
//
// Drives extension/sidepanel.js itself — the streaming half — against a stand-in
// browser. Two properties are at stake and they pull in opposite directions:
//
//   1. what the user SEES is rendered Markdown, and
//   2. what the panel WRITES DOWN is the Markdown source.
//
// Before Markdown rendering, both were the same string and the panel could keep
// its only copy of a half-finished reply in the DOM: `flushStreamingEntry()`
// read `streaming.textContent` when a turn ended without a `message`. The moment
// the bubble holds rendered nodes that reading is lossy — no backticks, no `##`,
// no list markers — and the loss is invisible until the panel is reopened days
// later and the journal replays a mangled reply. CLAUDE.md calls this out as an
// invariant; this file is what actually holds it.
//
// The harness is a fake browser rather than Playwright so it can sit in
// `npm test`: sidepanel.js is a classic script, so its top-level `function`
// declarations land on the sandbox's global object and can be called directly.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let failures = 0;
function check(name, cond, detail = "") {
  const ok = !!cond;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -- ${detail}`}`);
  if (!ok) failures++;
}
function eq(name, actual, expected) {
  check(name, actual === expected, `\n    want: ${JSON.stringify(expected)}\n    got : ${JSON.stringify(actual)}`);
}

// --- a browser, roughly ----------------------------------------------------

function makeElement(tagName) {
  const el = {
    tagName,
    nodeType: 1,
    className: "",
    childNodes: [],
    attrs: {},
    style: {},
    hidden: false,
    disabled: false,
    value: "",
    title: "",
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    listeners: {},
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains: () => false,
    },
    appendChild(child) {
      // A real appendChild MOVES a DocumentFragment's children and leaves the
      // fragment itself behind; the panel appends one per rendered message, so a
      // fake that nested it instead would quietly change the tree shape.
      if (child.tagName === "#fragment") {
        for (const c of child.childNodes) this.childNodes.push(c);
        child.childNodes = [];
        return child;
      }
      this.childNodes.push(child);
      return child;
    },
    removeChild(child) {
      this.childNodes = this.childNodes.filter((c) => c !== child);
      return child;
    },
    // The panel builds its step rows with append(a, b, c). Same semantics as
    // appendChild in a loop, which is what the real one does for elements.
    append(...kids) {
      for (const kid of kids) this.appendChild(kid);
    },
    remove() {},
    select() {},
    // Descendant test, as the real Node.contains: true for the node itself.
    contains(other) {
      return other === this || descendants(this).includes(other);
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
    },
    addEventListener(type, fn) {
      (this.listeners[type] = this.listeners[type] || []).push(fn);
    },
  };
  Object.defineProperty(el, "textContent", {
    get: () => el.childNodes.map((c) => (c.nodeType === 3 ? c.data : c.textContent)).join(""),
    set(v) {
      el.childNodes = v === "" ? [] : [{ nodeType: 3, data: String(v) }];
    },
  });
  Object.defineProperty(el, "innerHTML", {
    get() {
      throw new Error(`read of innerHTML on <${tagName}>`);
    },
    set() {
      throw new Error(`innerHTML assigned on <${tagName}> — the panel must build DOM element by element`);
    },
  });
  return el;
}

function descendants(node, out = []) {
  if (node.nodeType === 3) return out;
  for (const c of node.childNodes) {
    out.push(c);
    descendants(c, out);
  }
  return out;
}
function plainText(node) {
  return node.nodeType === 3 ? node.data : node.childNodes.map(plainText).join("");
}

const byId = new Map();
// A stored URL WITH a token, so connect() really builds a socket: without one
// the panel refuses to dial at all and nothing could ever be sent.
const storage = { wsUrl: "ws://127.0.0.1:23949/ws?token=testtoken" };
const sockets = [];
// Every frame the panel put on the wire, parsed.
const sent = [];
const docListeners = {};
const frames = new Map();
let frameId = 0;
function flushFrames() {
  const due = [...frames.values()];
  frames.clear();
  for (const fn of due) fn();
}

const sandbox = {
  console,
  URL,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  // Queued, not immediate. The panel coalesces its stream re-renders through
  // rAF, and a synchronous stub would run the callback BEFORE the id it returns
  // is assigned — the "a frame is already pending" flag would then never clear
  // and every delta after the first would be dropped. That is a property of the
  // stub, not of the panel, and inventing production state to work around it
  // would be shaping the code to fit the test. flushFrames() below is the
  // deterministic equivalent of the browser painting.
  requestAnimationFrame: (fn) => {
    frames.set(++frameId, fn);
    return frameId;
  },
  cancelAnimationFrame: (id) => frames.delete(id),
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  document: {
    createElement: makeElement,
    createTextNode: (data) => ({ nodeType: 3, data: String(data) }),
    createDocumentFragment: () => makeElement("#fragment"),
    getElementById: (id) => {
      if (!byId.has(id)) byId.set(id, makeElement("div"));
      return byId.get(id);
    },
    addEventListener(type, fn) {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
    body: makeElement("body"),
    // Prism's core sniffs for its own <script> tag at load even in manual mode.
    readyState: "complete",
    currentScript: null,
    getElementsByTagName: () => [],
    querySelectorAll: () => [],
    // The panel resolves its composer with querySelector("footer") to hang the
    // drag-and-drop listeners on it. Backed by the same byId map so a test can
    // reach the element and fire those listeners.
    querySelector: (sel) => {
      if (!byId.has(sel)) byId.set(sel, makeElement(sel.replace(/[^a-z]/gi, "") || "div"));
      return byId.get(sel);
    },
  },
  chrome: {
    storage: {
      local: {
        // The panel's own loadState() passes an object of defaults, which the real
        // API fills in from storage.
        get: async (keys) => {
          if (keys === null) return { ...storage };
          if (typeof keys === "object") return { ...keys, ...storage };
          return { [keys]: storage[keys] };
        },
        set: async (obj) => Object.assign(storage, obj),
        remove: async () => {},
      },
    },
    windows: {
      getAll: async () => [{ id: 7 }],
      getCurrent: async () => ({ id: 7 }),
    },
    runtime: { reload() {} },
  },
  WebSocket: class {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      sockets.push(this);
    }
    send(data) {
      sent.push(JSON.parse(data));
    }
    close() {}
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;

for (const f of [
  "vendor/prism-manual.js",
  "vendor/marked.umd.js",
  "vendor/prism-core.min.js",
  "vendor/prism-markup.min.js",
  "vendor/prism-css.min.js",
  "vendor/prism-clike.min.js",
  "vendor/prism-javascript.min.js",
  "vendor/prism-typescript.min.js",
  "vendor/prism-json.min.js",
  "vendor/prism-bash.min.js",
  "vendor/prism-python.min.js",
  "vendor/prism-yaml.min.js",
  "vendor/prism-diff.min.js",
  "vendor/prism-sql.min.js",
  "panel-labels.js",
  "panel-journal.js",
  "panel-markdown.js",
  "sidepanel.js",
]) {
  runInNewContext(readFileSync(join(root, "extension", f), "utf8"), sandbox, { filename: f });
}
// sidepanel.js ends in an async IIFE (journal restore, then connect()).
await new Promise((r) => setTimeout(r, 0));

const logEl = byId.get("log");
const handle = sandbox.handle;
check("sidepanel.js exposes its message handler to this harness", typeof handle === "function");
if (typeof handle !== "function") {
  console.log(`\n${failures} TEST(S) FAILED`);
  process.exit(1);
}

const MD = "Xong.\n\n## Nguyên nhân\n\n- `min-width` bị **ghi đè**\n";

handle({ type: "delta", text: MD.slice(0, 12) });
flushFrames();
handle({ type: "delta", text: MD.slice(12) });
flushFrames();

const bubble = logEl.childNodes[logEl.childNodes.length - 1];
check("a delta opens an assistant bubble", bubble && String(bubble.className).includes("assistant"),
  bubble ? String(bubble.className) : "(no bubble)");

const kids = descendants(bubble).filter((n) => n.nodeType === 1).map((n) => n.tagName);
check("the streamed text is rendered as Markdown, not dumped as source",
  kids.includes("h2") && kids.includes("ul") && kids.includes("strong") && kids.includes("code"),
  kids.join(","));
check("and the Markdown punctuation is gone from what the user reads",
  !plainText(bubble).includes("##") && !plainText(bubble).includes("**"),
  JSON.stringify(plainText(bubble)));

// The turn dies without a `message` — a dropped socket, a disposed session. This
// is the path that writes whatever reached the screen into the journal.
handle({ type: "turn_end", ok: true });

const entries = sandbox.ccJournal.entries().filter((e) => e.type === "message");
eq("the journal keeps the Markdown SOURCE, not the rendered text", entries[entries.length - 1]?.text, MD);

// A reopened panel replays that entry. If the journal held rendered text this
// would quietly render the mangled version instead, which is the whole failure.
logEl.childNodes = [];
sandbox.render({ type: "message", text: entries[entries.length - 1].text });
const replayed = descendants(logEl.childNodes[0]).filter((n) => n.nodeType === 1).map((n) => n.tagName);
check("replaying that entry reproduces the same rendered bubble",
  replayed.includes("h2") && replayed.includes("strong"), replayed.join(","));

// The user's own words are source, not a document to be reinterpreted: turning
// what they typed into something else is a different message than the one they
// sent, and it is the one the server has a copy of.
logEl.childNodes = [];
sandbox.render({ type: "user", text: "sửa **giúp** ## này" });
eq("a user message stays literal", plainText(logEl.childNodes[0]), "sửa **giúp** ## này");

// --- the log must not scroll itself while the user is reading back ---------

const jumpEl = byId.get("jumpToBottom");

// Simulate a tall log the user has scrolled up in. The panel decides by
// geometry, so the geometry is what the fake has to carry.
logEl.childNodes = [];
logEl.scrollHeight = 2000;
logEl.clientHeight = 400;
logEl.scrollTop = 2000 - 400; // pinned at the bottom
for (const fn of logEl.listeners.scroll || []) fn();

sandbox.render({ type: "delta", text: "một" });
flushFrames();
check("while pinned at the bottom, new content still scrolls into view",
  logEl.scrollTop === logEl.scrollHeight, `scrollTop=${logEl.scrollTop} scrollHeight=${logEl.scrollHeight}`);

// Now the user scrolls up to read something.
sandbox.resetStream();
logEl.scrollTop = 100;
for (const fn of logEl.listeners.scroll || []) fn();
const before = logEl.scrollTop;

sandbox.render({ type: "delta", text: "hai" });
flushFrames();
sandbox.render({ type: "step_start", id: "s1", name: "mcp__chrome__read_page" });
sandbox.render({ type: "error-line", text: "một dòng nữa" });

eq("a streaming delta does not yank the log back to the bottom", logEl.scrollTop, before);
check("neither does a new step row or a new message", logEl.scrollTop === before,
  `scrollTop=${logEl.scrollTop}, expected ${before}`);
check("the jump-to-bottom button is showing", jumpEl.hidden === false, `hidden=${jumpEl.hidden}`);

// Clicking it returns the user to the live end and re-arms following.
for (const fn of jumpEl.listeners.click || []) fn();
check("clicking the button scrolls to the bottom", logEl.scrollTop === logEl.scrollHeight,
  `scrollTop=${logEl.scrollTop} scrollHeight=${logEl.scrollHeight}`);
for (const fn of logEl.listeners.scroll || []) fn();
check("and hides itself again", jumpEl.hidden === true, `hidden=${jumpEl.hidden}`);

// --- images: what the journal keeps, and what a replay draws ---------------
//
// Only the journal/render half is exercised here. Encoding runs on
// createImageBitmap + OffscreenCanvas, which this fake browser does not have
// and should not grow a stub for: a stub would only assert that our stub works.
// The encoder is proven by hand against a real Chrome.

logEl.childNodes = [];
sandbox.record({ type: "user", text: "cái này là gì?", imageCount: 2 });

const userEntry = sandbox.ccJournal.entries().filter((e) => e.type === "user").at(-1);
eq("the journal records how many images were sent", userEntry?.imageCount, 2);
check("and never the image data itself",
  !JSON.stringify(userEntry).includes("base64") && !("images" in userEntry),
  JSON.stringify(userEntry));

logEl.childNodes = [];
sandbox.render(userEntry);
check("a replay draws the count beside the message",
  plainText(logEl.childNodes[0]).includes("2 ảnh"),
  JSON.stringify(plainText(logEl.childNodes[0])));

// An image sent with no text at all still has to leave a visible bubble.
logEl.childNodes = [];
sandbox.render({ type: "user", text: "", imageCount: 1 });
check("an image-only message is not an empty bubble",
  plainText(logEl.childNodes[0]).includes("1 ảnh"),
  JSON.stringify(plainText(logEl.childNodes[0])));

// The attach button is hidden until a bridge says it can take images: an older
// bridge accepts the frame and drops them without a word.
const pickEl = byId.get("pickImage");
sandbox.handle({ type: "ready", sessionId: "s", mcpSessionId: "m", groupTitle: "Claude · abcd" });
check("no features on ready -> the attach button stays hidden", pickEl.hidden === true, `hidden=${pickEl.hidden}`);
sandbox.handle({ type: "ready", sessionId: "s", mcpSessionId: "m", groupTitle: "Claude · abcd", features: ["images"] });
check("features:['images'] -> the attach button appears", pickEl.hidden === false, `hidden=${pickEl.hidden}`);

// --- MCP servers: button, popover, warnings --------------------------------
//
// Bridge protocol (server/index.js): `ready.features` carries "mcp" when the
// bridge can list/enable servers; the panel asks with {type:"mcp_list"} and
// changes the set with {type:"mcp_set", enabled:[...]} -- always the WHOLE list.

const mcpBtn = sandbox.document.getElementById("mcp");
const mcpMenu = sandbox.document.getElementById("mcpMenu");
check("the panel dialled a socket with the stored token", sockets.length === 1, String(sockets.length));
sockets[0].readyState = 1;

sandbox.handle({ type: "ready", sessionId: "s", mcpSessionId: "m", groupTitle: "Claude · abcd", features: ["images"] });
check("no 'mcp' feature -> the MCP button stays hidden", mcpBtn.hidden === true, `hidden=${mcpBtn.hidden}`);

sent.length = 0;
sandbox.handle({ type: "hello" });
eq("the start frame declares protocol 3", sent.find((f) => f.type === "start")?.protocol, 3);

sent.length = 0;
sandbox.handle({ type: "ready", sessionId: "s", mcpSessionId: "m", groupTitle: "Claude · abcd", features: ["images", "mcp"] });
check("'mcp' feature -> the MCP button appears", mcpBtn.hidden === false, `hidden=${mcpBtn.hidden}`);
check("and ready asks for the list once, so the count is right before the popover opens",
  sent.filter((f) => f.type === "mcp_list").length === 1, JSON.stringify(sent));
eq("with nothing enabled yet the button says just MCP", mcpBtn.textContent, "MCP");

sandbox.handle({
  type: "mcp_servers",
  servers: [
    { name: "atlassian", type: "http", supported: true, enabled: true },
    { name: "nexlev", type: "sse", supported: true, enabled: false },
    { name: "local-db", type: "stdio", supported: false, enabled: false },
  ],
});
eq("the button shows how many servers are enabled", mcpBtn.textContent, "MCP · 1");

// The popover is closed until asked for.
check("the popover starts hidden", mcpMenu.hidden === true, `hidden=${mcpMenu.hidden}`);
sent.length = 0;
for (const fn of mcpBtn.listeners.click || []) fn({ target: mcpBtn });
check("clicking the button asks the bridge for a fresh list", sent.some((f) => f.type === "mcp_list"), JSON.stringify(sent));
check("and opens the popover", mcpMenu.hidden === false, `hidden=${mcpMenu.hidden}`);

const boxes = descendants(mcpMenu).filter((n) => n.tagName === "input");
eq("one checkbox per server", boxes.length, 3);
check("each checkbox reflects the stored state", boxes[0].checked === true && boxes[1].checked === false, JSON.stringify(boxes.map((b) => b.checked)));
check("an unsupported (stdio) server is disabled", boxes[2].disabled === true && boxes[0].disabled === false, JSON.stringify(boxes.map((b) => b.disabled)));
check("and says why", plainText(mcpMenu).includes("chưa hỗ trợ"), plainText(mcpMenu));
check("every row shows the server's type", plainText(mcpMenu).includes("http") && plainText(mcpMenu).includes("sse"), plainText(mcpMenu));
check("the footer says when a change takes effect", plainText(mcpMenu).includes("Áp dụng từ tin nhắn kế tiếp"), plainText(mcpMenu));

// Ticking the second server must send BOTH names: the bridge replaces its set
// with whatever it is told, so a delta would silently untick the first one.
sent.length = 0;
boxes[1].checked = true;
for (const fn of boxes[1].listeners.change || []) fn({ target: boxes[1] });
const setFrame = sent.find((f) => f.type === "mcp_set");
check("ticking a box sends mcp_set with the WHOLE enabled list",
  JSON.stringify(setFrame?.enabled?.slice().sort()) === JSON.stringify(["atlassian", "nexlev"]), JSON.stringify(sent));

// The bridge's reply (or another panel's change) redraws the open popover.
sandbox.handle({
  type: "mcp_servers",
  servers: [
    { name: "atlassian", type: "http", supported: true, enabled: true },
    { name: "nexlev", type: "sse", supported: true, enabled: true },
  ],
});
eq("an mcp_servers frame updates the count", mcpBtn.textContent, "MCP · 2");
eq("and redraws the open popover", descendants(mcpMenu).filter((n) => n.tagName === "input").length, 2);

// Close on Escape and on a click outside the button + popover.
(docListeners.keydown || []).forEach((fn) => fn({ key: "Escape" }));
check("Escape closes the popover", mcpMenu.hidden === true, `hidden=${mcpMenu.hidden}`);
for (const fn of mcpBtn.listeners.click || []) fn({ target: mcpBtn });
check("it reopens", mcpMenu.hidden === false);
(docListeners.click || []).forEach((fn) => fn({ target: descendants(mcpMenu)[0] }));
check("a click inside the popover leaves it open", mcpMenu.hidden === false);
(docListeners.click || []).forEach((fn) => fn({ target: logEl }));
check("a click outside closes it", mcpMenu.hidden === true, `hidden=${mcpMenu.hidden}`);

// No servers at all.
sandbox.handle({ type: "mcp_servers", servers: [] });
for (const fn of mcpBtn.listeners.click || []) fn({ target: mcpBtn });
check("an empty list explains how to add one", plainText(mcpMenu).includes("Chưa có MCP nào") && plainText(mcpMenu).includes("claude mcp add --scope user"), plainText(mcpMenu));
eq("and the button drops back to plain MCP", mcpBtn.textContent, "MCP");
(docListeners.keydown || []).forEach((fn) => fn({ key: "Escape" }));

// A bridge that loses the feature (reconnect to an older one) hides it again.
sandbox.handle({ type: "ready", sessionId: "s", mcpSessionId: "m", groupTitle: "Claude · abcd", features: ["images"] });
check("a reconnect to a bridge without 'mcp' hides the button again", mcpBtn.hidden === true);

// A server that is ticked but not connected shows why, in its popover row. Nothing
// goes to the log: the model tells the user when a request actually needs it.
sandbox.handle({ type: "ready", sessionId: "s", mcpSessionId: "m", groupTitle: "Claude · abcd", features: ["images", "mcp"] });
sandbox.handle({
  type: "mcp_servers",
  servers: [
    { name: "atlassian", type: "http", supported: true, enabled: true, status: "connected" },
    { name: "nexlev", type: "http", supported: true, enabled: true, status: "needs-auth" },
    { name: "cold", type: "sse", supported: true, enabled: false, status: null },
    { name: "stale", type: "sse", supported: true, enabled: false, status: "needs-auth" },
  ],
});
for (const fn of mcpBtn.listeners.click || []) fn({ target: mcpBtn });
const statusRows = descendants(mcpMenu).filter((n) => String(n.className).includes("mcp-row"));
check("needs-auth row shows the reason", plainText(statusRows[1]).includes("⚠ cần đăng nhập"), plainText(statusRows[1]));
check("the row's title holds the fix text",
  statusRows[1].title === "chạy /mcp trong Claude Code ở terminal để đăng nhập hoặc kiểm tra server đó", String(statusRows[1].title));
check("a connected row shows no warning", !plainText(statusRows[0]).includes("⚠"), plainText(statusRows[0]));
check("an unknown (null) status shows no warning", !plainText(statusRows[2]).includes("⚠"), plainText(statusRows[2]));
check("an unticked server shows no warning even with a stale status",
  !plainText(statusRows[3]).includes("⚠") && !statusRows[3].title, plainText(statusRows[3]));
(docListeners.keydown || []).forEach((fn) => fn({ key: "Escape" }));

logEl.childNodes = [];
const journalBefore = sandbox.ccJournal.entries().length;
sandbox.handle({ type: "mcp_status", servers: [{ name: "nexlev", status: "needs-auth" }, { name: "ghost", status: "missing" }] });
check("an mcp_status frame adds no log line", logEl.childNodes.length === 0, JSON.stringify(logEl.childNodes.map(plainText)));
check("...and nothing is journalled", sandbox.ccJournal.entries().length === journalBefore);

console.log(`\n${failures === 0 ? "ALL TESTS PASSED" : `${failures} TEST(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
