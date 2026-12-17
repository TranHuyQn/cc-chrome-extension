# Panel chat: use the user's own MCP servers — design

Date: 2026-12-17 · Status: draft, awaiting Huy's approval

## Intent

While chatting in the side panel, Claude should be able to read the page being
driven **and** call the MCP servers Huy already installed for Claude Code
(e.g. `atlassian`, `github`), so information from a website can be pushed into
another system — the same way it works in the terminal CLI.

Today that is impossible by construction: `AgentSession.buildArgs()` in
`server/agent.js` passes `--strict-mcp-config` with a generated config holding
only the bridge's own `chrome` server, `--tools ""`, and
`--allowedTools mcp__chrome` (`PANEL_ALLOWED_TOOLS`, `server/index.js:960`).

## Goals

- The panel lists the user's MCP servers; the user ticks which ones the panel
  may use.
- **One list, saved once, used by every panel chat** (every window, every
  conversation, both Chrome profiles on the same bridge).
- Toggling a server off/on anywhere **edits that one saved list** (Huy's
  decision — there is no per-conversation or per-turn override).
- A change takes effect from the next message sent; no reconnect, no new
  conversation needed.
- **The panel's list stays in sync with Claude Code's MCP config** (Huy's
  requirement): a server added with `claude mcp add` appears, and a removed one
  disappears, in every open panel without reopening it.

## Non-goals

- Per-tool selection inside a server (selection is per server).
- An approve/deny prompt per tool call (option A, rejected in favour of a
  user-chosen allowlist).
- Project-scoped MCP servers (`projects[...].mcpServers` in `~/.claude.json`)
  and plugin-provided MCP servers. Only top-level user-scope `mcpServers`.
- Authenticating a server from the panel. A server that needs auth in the CLI
  needs it in the panel too; the user fixes it in the terminal.
- Re-enabling built-in tools (Bash, Read, …) — still `--tools ""`.
- **stdio servers** (Huy's decision, 2026-12-17). They are listed but greyed
  out as "chưa hỗ trợ" and can never be enabled. Reason: the bridge runs as a
  background service with `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, so `npx`/`node`
  commands from nvm/homebrew fail with ENOENT; making them work needs PATH
  construction and measurement on three platforms. Only `http` (and `sse`)
  entries are selectable. Huy's real targets (`atlassian`, `github`) are http.

## Anti-goals

- Starting servers the user did not tick. The panel spawns one `claude` per
  turn, so loading everything would boot every server on every message.
- Any secret (headers, env, tokens) crossing the `/panel` socket or argv.
- Weakening the existing invariants: `--strict-mcp-config`,
  `--setting-sources project`, config-in-a-0600-file (not argv).

## Approaches considered

1. **Bridge reads `~/.claude.json`, copies only the ticked servers into the
   panel's generated `--mcp-config`, keeps `--strict-mcp-config`, adds
   `mcp__<name>` to `--allowedTools`.** — **Chosen.** Only ticked servers
   start; no duplicated config; secrets stay in a 0600 file like today.
2. Let `claude` load MCP natively, "like the CLI", gate with
   `--allowedTools` only. — Rejected on measurement (2026-12-17): with
   `--setting-sources project` (required, see CLAUDE.md) native loading yields
   **zero** servers; with `--setting-sources user,project` it yields 11,
   including plugin servers (`claude-mem`, `figma`, `slack`) whose
   `SessionStart` hooks re-open the "Phiên mới" bug, plus `chrome` and
   `chrome-profile2` — the bridge connecting to itself with other tokens,
   leaving an MCP session and tab group behind per turn for 8 h (`claude -p`
   sends no DELETE). Every server also boots on every turn.
3. A separate panel-only MCP config file the user maintains. — Rejected:
   double bookkeeping, another copy of tokens, drift.

## Measured before design (2026-12-17, this machine)

A config built by copying `atlassian`, `github`, `nexlev` verbatim from
`~/.claude.json`, run with the panel's exact flags (`-p --strict-mcp-config
--setting-sources project --tools "" --allowedTools mcp__atlassian,...`):

- `atlassian` (http, **OAuth, no headers in config**): `connected`, 26 tools —
  the OAuth token is found by the CLI outside the config file.
- `github` (http, Authorization header): `connected`, 46 tools.
- `nexlev`: `needs-auth` — same as in the CLI, where it is not authenticated.

So copying the entry verbatim is sufficient; no OAuth special-casing.

**Measured under a service-like environment (2026-12-17, plan Task 1):**
`env -i HOME USER PATH=/usr/bin:/bin:/usr/sbin:/sbin`, same flags, prompt asking
the model to call `mcp__atlassian__atlassianUserInfo`:

| CLI | init status | tool call |
|---|---|---|
| 2.1.351 (`~/.local/bin/claude`) | atlassian/github `connected` | real `tool_use`, `is_error: false` |
| 2.1.197 (`/opt/homebrew/bin/claude`, the service's `CC_CHROME_CLAUDE_BIN`) | `pending` (also from a terminal) | no tool — model wrote the call as text |

OAuth is found under the service environment. The old CLI does not wait for
MCP servers in `-p` mode, so on it enabled servers are unusable; the panel's
`mcp_status` warning surfaces this as `pending`. No CLI-version gating in code.

## Design

### Server (bridge)

- **Source of servers:** read `mcpServers` from `~/.claude.json`
  (`os.homedir()`), at the moment it is needed (listing, and every spawn) —
  same "read at spawn time" rule as the forwarded hooks. Unreadable/malformed
  file → empty list, not an error.
- **Excluded from the list:**
  - the name `chrome` (the key the panel's own config uses — a user server
    with that name would collide);
  - any http/sse server whose URL points at this bridge (loopback host and
    the bridge's `PORT`), e.g. `chrome-profile2`;
  - names not matching `/^[A-Za-z0-9_-]+$/` (they must form `mcp__<name>`).
- **Selectable:** `type` `http` or `sse`. Every other type (stdio, or no type
  with a `command`) is listed with `supported: false` and is refused by
  `mcp_set` and never written into a config, even if present in the saved file.
- **Saved list:** `~/.cc-chrome-bridge/panel/panel-mcp.json` (inside
  `PANEL_CWD`, which uninstall and update already preserve as user data — a
  file at the install root would break uninstall's `rmdir`),
  `{ "enabled": [names] }`, mode 0600. Server-side so one list serves every
  panel and both profiles. Missing file = nothing enabled (default).
- **Per turn:** `AgentSession` gets the enabled server configs; `mcpConfigPath()`
  writes `chrome` + those entries (it is no longer write-once per session — it
  is rewritten when the set changes; mode re-applied each write, as now).
  `--allowedTools` = `PANEL_ALLOWED_TOOLS` + `,mcp__<name>` per enabled server.
  A saved name no longer present in `~/.claude.json` is silently skipped.
- **Panel protocol** (`/panel` only — no HTTP endpoint, no MCP tool, so Claude
  cannot widen its own allowlist):
  - `ready.features` gains `"mcp"`.
  - `mcp_list` → reply
    `mcp_servers { servers: [{ name, type, supported, enabled }] }`.
    Only these fields — never url, headers, env, command.
  - `mcp_set { enabled: [names] }` → server keeps only names currently in the
    listable set, saves, and broadcasts `mcp_servers` to **every** open panel
    so other windows' checklists stay in step.
  - Refused while that panel's turn is running? **No** — saved immediately,
    applies from the next turn (the running child already has its config).
  - **Status warning (Huy's decision):** `AgentSession.translate()` reads
    `mcp_servers` from each turn's `system:init` line. For every enabled user
    server whose status is not `connected`, emit
    `mcp_status { servers: [{ name, status }] }` (once per turn, only if
    something is wrong; `chrome` itself is excluded). The panel renders one
    warning line in the log, e.g.
    `⚠ nexlev: cần đăng nhập — chạy /mcp trong Claude Code ở terminal` for
    `needs-auth`, and `⚠ <name>: không kết nối được (<status>)` otherwise.
    Strings live in `extension/panel-labels.js`. Gated on protocol so an older
    panel never receives an event shape it does not know.

### Sync with Claude Code's config

- The bridge watches `~/.claude.json` (watch the **home directory** filtered on
  that filename, not the file: the CLI rewrites it by atomic rename, which
  orphans a file watch). The file changes constantly (project history etc.), so
  debounce (~500 ms) and broadcast `mcp_servers` to every open panel **only when
  the listable set changed** (names, type, supported).
- Opening the popover always sends `mcp_list`, so the list is fresh even if a
  watch event was missed (e.g. a platform where `fs.watch` is unreliable).
- **Added server:** appears unticked.
- **Removed server:** pruned from the saved `enabled` list when detected (on
  watch or on any list/spawn read). Re-adding the same name later starts
  unticked — my call: a re-added name may point at a different URL, so it must
  not silently inherit the old permission.
- Spawn still re-reads the file, so even with no watcher a removed server can
  never be written into a turn's config.
- Watcher closed on bridge shutdown; failure to start it is logged, not fatal.

### Panel (extension)

- If `"mcp"` is in `features`, show an **MCP** button in the header beside the
  model select, labelled with the enabled count, e.g. `MCP · 2`. Absent → hidden
  (older bridge).
- Click → a small checklist popover:

  ```
  ┌ MCP cho chat ───────────────┐
  │ [x] atlassian   http        │
  │ [x] github      http        │
  │ [ ] nexlev      http        │
  │ [-] firefox-devtools  chưa hỗ trợ │
  │ Áp dụng từ tin nhắn kế tiếp │
  └─────────────────────────────┘
  ```
  (stdio rows greyed with "chưa hỗ trợ", checkbox disabled.)
  Each toggle sends `mcp_set` with the full new list.
- Empty list (no user servers) → popover says so, pointing at `claude mcp add`.
- `PANEL_SYSTEM_PROMPT` currently tells the model it only has browser tools;
  it must mention that other enabled MCP tools may be available.
- Activity timeline: tool rows for `mcp__<server>__<tool>` need a fallback label
  in `extension/panel-labels.js` that names server and tool (check how unknown
  tools render today; add a generic `mcp__*` rule if needed).

### Security

- Prompt injection is the real risk: page text flows into the conversation, and
  any enabled server's tools (including writes) run without a prompt. This is
  the trade-off Huy chose. README "Lưu ý bảo mật" (EN + VI) must state it
  plainly: enable only servers you are willing to let a web page influence.
- Secrets never leave the bridge host's disk; config file stays 0600 in
  `PANEL_CWD`, deleted on dispose as today.
- The panel itself only exists on a loopback bridge (`panelRefusalReason()`),
  so the list can only be changed by this machine.

## Tests / verification

- Unit (server): stdio entries listed as unsupported and refused by `mcp_set`
  and by config generation; `mcp_status` emitted only for enabled, non-connected
  servers; listing excludes `chrome`, self-pointing URLs, bad names;
  never leaks url/headers/env; `mcp_set` drops unknown names; saved file 0600;
  generated `--mcp-config` contains exactly `chrome` + enabled; `--allowedTools`
  matches. Fail-first proof for each assertion (see memory: assertions that
  cannot fail).
- Sync: with HOME pointed at a temp dir, rewriting the fixture `.claude.json`
  by atomic rename (add a server, then remove an enabled one) broadcasts
  `mcp_servers` to an open panel; the removed name is pruned from the saved
  file; an unrelated change (non-MCP field) broadcasts nothing.
- `test/panel-protocol.test.mjs`: `mcp_list`/`mcp_set` round trip and broadcast
  to a second panel, with a fixture `~/.claude.json` (HOME pointed at a temp dir).
- Panel UI: button hidden without the feature; toggle sends full list.
- Manual, real CLI: enable `atlassian`, ask the panel to read a page and create
  a Jira draft/search — confirm tool runs and timeline label reads well.

## Docs

README.md + README.vi.md (feature + security note), CLAUDE.md (new invariants:
read-at-spawn, exclusion rules, panel-only control surface).

## Left to the builder

- Exact module split (e.g. a new `server/panel-mcp.js`).
- Popover markup/CSS, matching existing panel style.
- Whether `CC_CHROME_PANEL_TOOLS` composition needs a separator guard.


## Amendment 2026-12-17 — status reaches the model, not the log (Huy's decision)

Real-Chrome testing showed the per-turn `⚠` log line fires on **every** message
for a ticked-but-unauthenticated server, even when the message has nothing to do
with it — the panel spawns one `claude` per turn, so every turn reconnects. In
the terminal CLI the session connects once and stays quiet. Huy's requirement:
behave like Claude does elsewhere — when the user asks for something that needs
`atlassian` and it needs sign-in, **Claude says so in its answer**; otherwise
nothing is shown in the log.

Measured (2026-12-17): in `-p` mode a `needs-auth` server contributes **no tools
at all** (no `authenticate` tool either), and the model only guesses ("I don't see
a nexlev tool"). So the model must be told. `claude mcp get <name>` reports the
status (`✔ Connected` / `! Needs authentication` / failed) in ~2 s with no API
call.

Design change:
- The bridge keeps a per-server status cache (in memory). Sources: (a) a
  background `claude mcp get <name>` probe when a server becomes enabled
  (`mcp_set`) and at bridge start for already-enabled servers; (b) every turn's
  `system/init` `mcp_servers`, reported by `AgentSession` through a callback.
- Each turn, enabled servers whose cached status is known and not `connected`
  are described in the `--append-system-prompt` text, with the reason and the
  fix, and an instruction to mention them **only** when the request needs them.
- `mcp_servers` gains a non-secret `status` field (null when unknown); the
  popover shows `⚠ <reason>` beside a server that is not connected.
- The per-turn `mcp_status` log line is removed (event no longer sent to the
  panel). The protocol >= 3 gate on extra servers stays.
