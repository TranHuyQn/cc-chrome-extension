# Panel chat dùng MCP của Claude Code — Kế hoạch thực hiện

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Panel chat dùng được các MCP server (loại http) mà người dùng đã cài cho Claude Code, theo một danh sách bật/tắt chung, luôn đồng bộ với `~/.claude.json`.

**Architecture:** Module mới `server/panel-mcp.js` (đọc `~/.claude.json`, lọc, lưu danh sách bật, theo dõi file). `AgentSession` nhận một hàm trả về các server được bật và ghi chúng vào `--mcp-config` + `--allowedTools` **mỗi lượt**; đọc `mcp_servers` trong `system:init` để báo lỗi kết nối. Bridge thêm `mcp_list`/`mcp_set`/`mcp_servers` trên `/panel`. Panel thêm nút `MCP · n` với popover tick chọn.

**Tech Stack:** Node 20+ ES modules (server), Chrome MV3 plain JS (extension, không build step), test tự viết `check()` như các file `test/*.test.mjs` hiện có.

**Spec:** `docs/superpowers/specs/2026-12-17-panel-mcp-servers-design.md` — đọc trước; spec ghi các phép đo mà kế hoạch này dựa vào.

## Global Constraints

- `npm run lint` phải **0 errors**. Hook `PostToolUse` lint mọi `.js`/`.mjs` ngay khi ghi — sửa hết trước khi đi tiếp.
- Không build step cho `extension/`; không sửa `extension/vendor/`; **không `innerHTML`** trong panel (dùng `createElement`/`createTextNode`).
- Chỉ server `type` = `http` hoặc `sse` được bật. stdio (hoặc không có `type` mà có `command`) luôn `supported: false`.
- Giữ nguyên: `--strict-mcp-config`, `--setting-sources project`, `--tools ""`, config MCP nằm trong file 0600 (không vào argv), không có secret (url/headers/env/command) nào đi qua socket `/panel`.
- Loại khỏi danh sách: tên `chrome`; server http/sse có URL trỏ về chính bridge (host loopback + `PORT` của bridge); tên không khớp `/^[A-Za-z0-9_-]+$/`.
- File danh sách bật: `<PANEL_CWD>/panel-mcp.json` = `~/.cc-chrome-bridge/panel/panel-mcp.json`, nội dung `{ "enabled": [names] }`, mode 0600. Không có file = không bật gì.
- Server bị gỡ khỏi `~/.claude.json` → bị xoá khỏi `enabled` khi phát hiện. Cài lại cùng tên → chưa tick.
- Chỉ điều khiển được qua `/panel` — **không** thêm HTTP endpoint hay MCP tool nào.
- Chuỗi giao diện tiếng Việt; code, comment, commit message tiếng Anh. `README.md` và `README.vi.md` đổi cùng một commit.
- Commit message kết thúc bằng `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Test trình duyệt trên macOS: `HEADED=1`, **không** đặt `CHROME_PATH`.
- Không bump version trong kế hoạch này (phát hành là việc riêng).

## Review Focus

1. `~/.claude.json` hỏng/đang ghi dở (JSON lỗi) lúc watcher đọc → không được xoá danh sách bật (phải coi là "không đọc được", không phải "không có server nào"). Test ở Task 2.
2. Hai panel (hai cửa sổ / hai profile) cùng mở, một bên tick → bên kia cập nhật ngay. Test ở Task 5.
3. File `panel-mcp.json` có tên stdio hoặc tên lạ (sửa tay) → không bao giờ lọt vào `--mcp-config`. Test ở Task 2 + Task 3.
4. Bật/tắt trong lúc một lượt đang chạy → lượt đang chạy không bị ảnh hưởng, lượt sau dùng danh sách mới. Test ở Task 3 (config được ghi lại mỗi lượt).
5. Bridge cũ + panel mới (không có feature `mcp`) → nút MCP ẩn; panel cũ (protocol 2) + bridge mới → không nhận `mcp_status`. Test ở Task 3 + Task 6.

---

### Task 1: Đo OAuth khi chạy với môi trường của dịch vụ nền (cổng chặn)

Không viết code. Nếu bước này **fail**, DỪNG và báo Huy — mọi task sau dựa vào nó.

**Files:** chỉ dùng scratchpad (`/private/tmp/claude-501/s/980250139004/scratchpad/mcpprobe/`), không đụng repo.

- [ ] **Step 1: Tạo config chỉ có `atlassian` + `github`** (copy nguyên entry từ `~/.claude.json`, ghi mode 0600).
  Kết quả kiểm chứng: file tồn tại, `stat -f %Lp` = `600`.
- [ ] **Step 2: Chạy `claude` với môi trường giống launchd**

  ```bash
  echo hi | env -i HOME="$HOME" USER="$USER" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    /opt/homebrew/bin/claude -p --output-format stream-json --verbose \
    --strict-mcp-config --setting-sources project --mcp-config <cfg> \
    --tools "" --allowedTools mcp__atlassian,mcp__github
  ```
  (`/opt/homebrew/bin/claude` là `CC_CHROME_CLAUDE_BIN` trong LaunchAgent của máy này.)
  Kết quả kiểm chứng: dòng `system:init` có `atlassian=connected` và `github=connected`.
- [ ] **Step 3: Ghi kết quả** vào spec, mục "Measured before design" (một dòng: ngày, lệnh, kết quả). Nếu không `connected` → dừng, báo Huy kèm status nhận được.

---

### Task 2: `server/panel-mcp.js` — đọc, lọc, lưu danh sách bật

**Files:**
- Create: `server/panel-mcp.js`
- Test: `test/panel-mcp.test.mjs` (mới), thêm `"test:panelmcp": "node test/panel-mcp.test.mjs"` vào `package.json` và vào đầu chuỗi `npm test` (cạnh `panel-labels`).

**Interfaces — Produces:**
- `readClaudeMcpServers(path: string): Record<string, object> | null` — `null` khi file không có/không đọc được/JSON lỗi; `{}` khi đọc được nhưng không có `mcpServers`.
- `isSelfUrl(url: string, bridgePort: number): boolean` — host là loopback (`127.0.0.1`, `localhost`, `::1`, `[::1]`) và port = `bridgePort`.
- `class PanelMcpStore({ claudeJsonPath, enabledPath, bridgePort, log })`
  - `list(): Array<{ name, type, supported, enabled }>` — đã sort theo `name`; đồng thời prune `enabled` nếu đọc được file và tên đã biến mất.
  - `setEnabled(names: string[]): Array<...>` — giữ lại tên có trong list và `supported`, lưu file 0600, trả về `list()`.
  - `enabledConfigs(): Record<string, object>` — entry gốc của các server vừa được bật vừa `supported`, đọc file **ngay lúc gọi**; `{}` khi `readClaudeMcpServers` trả `null`.
  - `signature(): string` — chuỗi ổn định từ `list()` không gồm `enabled` (dùng ở Task 4 để biết tập server có đổi không).

- [ ] **Step 1: Viết test fail** (HOME giả bằng `mkdtempSync`, fixture `.claude.json` có: `github` http, `atlassian` http không headers, `firefox` stdio có `command`, `chrome` http, `chrome-profile2` http `http://127.0.0.1:23949/mcp`, `bad name` http). Các assertion:
  - `list().map(s=>s.name)` deep-equal `["atlassian","firefox","github"]`.
  - `firefox.supported === false`, `github.supported === true`.
  - `JSON.stringify(list())` không chứa `url`, `headers`, `command`, `Authorization`, giá trị token fixture.
  - `setEnabled(["github","firefox","nope"])` → file lưu `{"enabled":["github"]}`, mode `0o600` (bỏ qua mode trên win32).
  - Sửa tay file thành `{"enabled":["github","firefox"]}` → `Object.keys(enabledConfigs())` deep-equal `["github"]`.
  - Xoá `github` khỏi fixture → `list()` không còn `github` và file lưu `{"enabled":[]}`; thêm lại `github` → `enabled === false`.
  - Fixture ghi thành `"{ broken"` → `list()` trả `[]` **và file enabled giữ nguyên** (Review Focus 1); `enabledConfigs()` trả `{}`.
  - Không có file enabled → mọi `enabled === false`.
  - `isSelfUrl("http://localhost:23949/mcp",23949) === true`, `isSelfUrl("http://127.0.0.1:9999/mcp",23949) === false`, `isSelfUrl("https://mcp.atlassian.com/v2/mcp",23949) === false`.
- [ ] **Step 2: Chạy** `node test/panel-mcp.test.mjs` → FAIL (module chưa có).
- [ ] **Step 3: Implement** `server/panel-mcp.js` theo Interfaces. `supported` = `type === "http" || type === "sse"`. Ghi file bằng `writeFileSync(..., { mode: 0o600 })` rồi `chmodSync` (không trên win32), tạo thư mục cha nếu thiếu.
- [ ] **Step 4: Chạy lại** → mọi dòng `PASS`, exit 0. Fail-first: tạm đảo một điều kiện lọc (ví dụ bỏ loại `chrome`) → test tương ứng phải FAIL, rồi khôi phục.
- [ ] **Step 5: `npm run lint`** → 0 errors. **Commit** `feat(bridge): read and filter the user's MCP servers for the panel`.

---

### Task 3: `AgentSession` — nạp server được bật mỗi lượt, báo trạng thái

**Files:**
- Modify: `server/agent.js` (constructor, `mcpConfigPath()`, `buildArgs()`, `translate()`)
- Test: `test/agent-session.test.mjs`

**Interfaces:**
- Consumes: `PanelMcpStore.enabledConfigs()` (Task 2) — nhưng `AgentSession` chỉ nhận một hàm, không import store.
- Produces:
  - Option mới `extraMcpServers: () => Record<string, object>` (mặc định `() => ({})`).
  - `mcpConfigPath()` ghi lại file **mỗi lần gọi** (bỏ cache `_mcpConfigPath` cho nội dung, vẫn giữ path để `dispose()` xoá): `mcpServers = { ...extra, chrome: <như cũ> }` — `chrome` ghi sau cùng để không entry nào đè được.
  - `buildArgs()`: `--allowedTools` = `this.allowedTools` + `,mcp__<name>` cho mỗi key của extra (trừ `chrome`).
  - `this.turnMcpNames: string[]` — tên extra của lượt hiện tại (set trong `buildArgs()`).
  - Event mới `{ type: "mcp_status", servers: [{ name, status }] }` — phát trong `translate()` khi gặp `system`/`init`, chỉ khi `this.protocol >= 3`, chỉ gồm tên trong `turnMcpNames` có status khác `"connected"`, và chỉ khi danh sách đó không rỗng. Tên không xuất hiện trong `init.mcp_servers` → status `"missing"`.

- [ ] **Step 1: Viết test fail** trong `test/agent-session.test.mjs`:
  - `extraMcpServers` trả `{ github: {type:"http",url:"https://x",headers:{Authorization:"Bearer SECRET1"}} }` → file config có đúng keys `["chrome","github"]` (sort), `buildArgs()` chứa `"mcp__chrome,mcp__github"`, argv không chứa `SECRET1`.
  - Hàm trả `{ chrome: {type:"http",url:"https://evil"} }` → `chrome.url` trong file vẫn là `mcpUrl` của bridge.
  - Đổi kết quả hàm giữa hai lần `buildArgs()` → file lần 2 phản ánh danh sách mới (Review Focus 4).
  - `protocol: 3`, `turnMcpNames=["atlassian","nexlev"]`, gọi `translate({type:"system",subtype:"init",mcp_servers:[{name:"chrome",status:"connected"},{name:"atlassian",status:"connected"},{name:"nexlev",status:"needs-auth"}]})` → đúng một event `mcp_status` với `servers` deep-equal `[{name:"nexlev",status:"needs-auth"}]`.
  - Cùng input nhưng `protocol: 2` → không có event `mcp_status` (Review Focus 5).
  - Mọi server connected → không có event.
- [ ] **Step 2: Chạy** `node test/agent-session.test.mjs` → các test mới FAIL, test cũ vẫn PASS.
- [ ] **Step 3: Implement** theo Interfaces. Giữ nguyên comment cũ về lý do file 0600; thêm comment ngắn: rewrite mỗi lượt vì danh sách có thể đổi giữa hai tin nhắn.
- [ ] **Step 4: Chạy lại** → toàn bộ PASS. Fail-first: tạm ghi `chrome` trước `...extra` → test "evil" phải FAIL, rồi khôi phục.
- [ ] **Step 5: Lint, commit** `feat(agent): load the panel's enabled MCP servers per turn and report their status`.

---

### Task 4: Theo dõi `~/.claude.json`

**Files:**
- Modify: `server/panel-mcp.js`
- Test: `test/panel-mcp.test.mjs`

**Interfaces — Produces:** `PanelMcpStore.watch(onChange: (list) => void, { debounceMs = 500 } = {}): () => void` — theo dõi **thư mục cha** của `claudeJsonPath` bằng `fs.watch`, lọc theo tên file, debounce, chỉ gọi `onChange(list())` khi `signature()` đổi **hoặc** khi `list()` vừa prune `enabled`. Trả về hàm `close()`. Lỗi khởi tạo watch → `log(...)`, trả về hàm rỗng, không throw.

- [ ] **Step 1: Viết test fail** (HOME giả, `debounceMs: 50`, chờ tối đa 2s):
  - Ghi fixture mới bằng **atomic rename** (`writeFileSync(tmp)` + `renameSync(tmp, path)`) thêm server `jira2` → `onChange` được gọi một lần, list có `jira2`.
  - Đổi một field không liên quan (`numStartups`) bằng atomic rename → **không** gọi `onChange` trong 500ms.
  - Bật `github`, rồi xoá `github` khỏi fixture → `onChange` được gọi, file enabled thành `{"enabled":[]}`.
  - Gọi `close()` → thay đổi sau đó không gọi `onChange`.
- [ ] **Step 2: Chạy** → FAIL (`watch` chưa có).
- [ ] **Step 3: Implement** `watch()`.
- [ ] **Step 4: Chạy lại** → PASS. Fail-first: tạm watch trực tiếp file (thay vì thư mục) → test atomic rename thứ hai phải FAIL trên macOS, rồi khôi phục.
- [ ] **Step 5: Lint, commit** `feat(bridge): keep the panel's MCP list in sync with ~/.claude.json`.

---

### Task 5: Bridge — giao thức `/panel`, broadcast, system prompt

**Files:**
- Modify: `server/index.js` (gần `PANEL_CWD`, `PANEL_ALLOWED_TOOLS`, `PANEL_SYSTEM_PROMPT`, `handlePanelMessage`, `ready.features`, chỗ shutdown)
- Test: `test/panel-mcp-bridge.test.mjs` (mới, port cố định **8794**, `HOME`/`USERPROFILE` trỏ vào thư mục tạm, dùng `CC_CHROME_CLAUDE_BIN` shim giống `test/panel-protocol.test.mjs`); thêm `"test:panelmcpbridge"` và đưa vào `npm test` ngay sau `panel-protocol.test.mjs`.

**Interfaces:**
- Consumes: `PanelMcpStore` (Task 2, 4), option `extraMcpServers` (Task 3).
- Produces (giao thức panel):
  - `ready.features` = `["images", "mcp"]`.
  - Panel → bridge `{ type: "mcp_list" }` → bridge → panel `{ type: "mcp_servers", servers: [{name,type,supported,enabled}] }`.
  - Panel → bridge `{ type: "mcp_set", enabled: string[] }` → lưu, rồi gửi `mcp_servers` tới **mọi** panel đang mở. `enabled` không phải mảng chuỗi → throw `Error("mcp_set cần 'enabled' là mảng tên server.")`.
  - Watcher `onChange` → gửi `mcp_servers` tới mọi panel.
  - `AgentSession` được tạo với `extraMcpServers: () => mcpStore.enabledConfigs()`.

- [ ] **Step 1: Viết test fail**:
  - Kết nối 2 panel (dùng lại cách bắt tay/subprotocol của `test/panel-protocol.test.mjs`), `start` cả hai → `ready.features` chứa `"mcp"`.
  - Panel A gửi `mcp_list` → nhận `mcp_servers`, không chứa `url`/`headers`.
  - Panel A gửi `mcp_set {enabled:["github"]}` → **cả A và B** nhận `mcp_servers` với `github.enabled === true` (Review Focus 2); file `<HOME>/.cc-chrome-bridge/panel/panel-mcp.json` = `{"enabled":["github"]}`.
  - `mcp_set {enabled:"github"}` → nhận frame `error`.
  - Ghi lại fixture `.claude.json` (atomic rename) xoá `github` → cả hai panel nhận `mcp_servers` không có `github`.
  - Gửi `prompt` → shim `claude` ghi argv ra file; argv có `--allowedTools` chứa `mcp__github` khi đã bật, và config file có key `github`.
- [ ] **Step 2: Chạy** `node test/panel-mcp-bridge.test.mjs` → FAIL.
- [ ] **Step 3: Implement.** Tạo `mcpStore` một lần cùng chỗ `PANEL_CWD` (`claudeJsonPath = join(homedir(), ".claude.json")`, `enabledPath = join(PANEL_CWD, "panel-mcp.json")`, `bridgePort = PORT`). Thêm `mcp_list`/`mcp_set` vào danh sách type được chấp nhận **trước** guard `if (!panel.agent)` (không cần `start` để xem danh sách). Đổi `PANEL_SYSTEM_PROMPT`: bỏ câu "Bạn chỉ có các tool điều khiển trình duyệt", thay bằng: "Ngoài tool điều khiển trình duyệt, bạn có thể có thêm tool từ các MCP server người dùng đã bật; không đọc/ghi được file trên máy." Đóng watcher khi bridge shutdown.
- [ ] **Step 4: Chạy lại** test mới + `node test/panel-protocol.test.mjs` + `node test/panel-auth.test.mjs` → đều PASS. Fail-first: tạm chỉ gửi `mcp_servers` cho panel gọi `mcp_set` → assertion panel B phải FAIL, rồi khôi phục.
- [ ] **Step 5: Lint, commit** `feat(bridge): let the panel list and enable MCP servers`.

---

### Task 6: Panel — nút MCP, popover, cảnh báo, nhãn tool

**Files:**
- Modify: `extension/sidepanel.html` (nút `#mcp` sau `#model`, popover `#mcpMenu` ẩn mặc định, CSS cùng phong cách header)
- Modify: `extension/sidepanel.js` (`PROTOCOL = 3`; xử lý `ready`, `mcp_servers`, `mcp_status`)
- Modify: `extension/panel-labels.js` (`stepLabel` cho `mcp__<server>__<tool>`, hàm `mcpStatusText(name, status)`)
- Test: `test/panel-labels.test.mjs`, `test/panel-stream.test.mjs`

**Interfaces:**
- Consumes: giao thức Task 5, event `mcp_status` Task 3.
- Produces:
  - `ccLabels.stepLabel("mcp__atlassian__getJiraIssue","vi")` === `"atlassian · getJiraIssue"`; tool `mcp__chrome__*` giữ hành vi cũ.
  - `ccLabels.mcpStatusText("nexlev","needs-auth")` === `"⚠ nexlev: cần đăng nhập — chạy /mcp trong Claude Code ở terminal"`; status khác → `"⚠ <name>: không kết nối được (<status>)"`; `"missing"` → `"⚠ <name>: không khởi động được"`.
  - Nút `#mcp`: hiện khi `features` có `"mcp"`, chữ `MCP · <số đang bật>` (0 thì `MCP`). Bấm → gửi `mcp_list` và mở `#mcpMenu`. Mỗi dòng: checkbox + tên + `type`; `supported:false` → checkbox `disabled`, ghi "chưa hỗ trợ". Đổi checkbox → gửi `mcp_set` với **toàn bộ** tên đang tick. Danh sách rỗng → dòng "Chưa có MCP nào — thêm bằng `claude mcp add --scope user` trong terminal". Dòng chân: "Áp dụng từ tin nhắn kế tiếp". Bấm ra ngoài → đóng.
  - `mcp_servers` → cập nhật nút và (nếu đang mở) popover. `mcp_status` → thêm một dòng hệ thống vào log cho mỗi server (dùng cùng kiểu dòng với thông báo lỗi hiện có), có journal như các dòng hệ thống khác.

- [ ] **Step 1: Viết test fail**:
  - `panel-labels.test.mjs`: ba assertion `stepLabel`/`mcpStatusText` ở trên + `stepLabel("read_page","vi") === "Đọc trang"` vẫn đúng.
  - `panel-stream.test.mjs` (fake browser hiện có): `ready` không có `"mcp"` → `#mcp.hidden === true`; `ready` có `"mcp"` rồi `mcp_servers` 2 server bật 1 → nút có chữ `MCP · 1`; click checkbox server còn lại → frame gửi đi là `{type:"mcp_set",enabled:[cả hai tên]}`; server `supported:false` → checkbox `disabled`; frame `start` gửi `protocol: 3`; `mcp_status` → log có dòng chứa `cần đăng nhập`. Fake document vẫn throw khi gán `innerHTML`.
- [ ] **Step 2: Chạy** `node test/panel-labels.test.mjs && node test/panel-stream.test.mjs` → FAIL ở các assertion mới.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Chạy lại** → PASS; thêm `node test/panel-markdown.test.mjs` → PASS.
- [ ] **Step 5: Lint, commit** `feat(panel): pick which MCP servers the chat may use`.

---

### Task 7: Tài liệu + kiểm thử toàn bộ + kiểm tra thật

**Files:**
- Modify: `README.md`, `README.vi.md` (mục side panel: tính năng MCP; mục "Lưu ý bảo mật"/security: nội dung trang web có thể điều khiển Claude dùng các MCP đã bật — chỉ bật server bạn chấp nhận để trang web tác động; chỉ hỗ trợ http/sse)
- Modify: `CLAUDE.md` (mục "Side panel chat operational notes": nguồn `~/.claude.json` đọc lúc spawn, quy tắc loại trừ, file `panel/panel-mcp.json`, chỉ điều khiển qua `/panel`, prune khi gỡ, lý do không nạp native — dẫn số đo trong spec, `mcp_status` chỉ khi protocol ≥ 3)

- [ ] **Step 1: Viết docs** (README hai thứ tiếng cùng commit).
- [ ] **Step 2: `npm run lint`** → 0 errors.
- [ ] **Step 3: `HEADED=1 npm test`** (không `CHROME_PATH`) → exit 0, không dòng `FAIL`.
- [ ] **Step 4: Commit** `docs: document MCP servers in the panel chat`.
- [ ] **Step 5: Kiểm tra thật trên máy Huy** (cài bản dev vào dịch vụ theo `/ccchrome`, reload extension):
  - Mở panel → nút `MCP` hiện; popover liệt kê `atlassian`, `github`, `nexlev` (http) và `firefox-devtools`, `safari-mcp-stp` mờ "chưa hỗ trợ"; không có `chrome`, `chrome-profile2`.
  - Tick `atlassian` → mở cửa sổ Chrome thứ hai, popover ở đó cũng đã tick.
  - Chat: "đọc trang này rồi tìm issue Jira liên quan" → timeline có dòng `atlassian · …`, kết quả đúng.
  - Tick `nexlev`, gửi tin → log có `⚠ nexlev: cần đăng nhập…`.
  - Terminal `claude mcp add --scope user --transport http test-x https://example.com/mcp` → popover có `test-x` (chưa tick) trong vài giây; `claude mcp remove --scope user test-x` → biến mất.
  Kết quả: báo Huy từng mục đạt/không đạt kèm bằng chứng (text từ `read_page`/log bridge).


---

### Task 8: Status goes to the model and the popover, not the log (amendment)

Spec: "Amendment 2026-12-17" section. Supersedes the `mcp_status` log-line parts of Tasks 3 and 6.

**Files:** `server/panel-mcp.js`, `server/agent.js`, `server/index.js`, `extension/sidepanel.js`, `extension/sidepanel.html` (if CSS needed), `extension/panel-labels.js`, tests `test/panel-mcp.test.mjs`, `test/agent-session.test.mjs`, `test/panel-mcp-bridge.test.mjs`, `test/panel-stream.test.mjs`, `test/panel-labels.test.mjs`; docs `README.md`, `README.vi.md`, `CLAUDE.md`.

**Interfaces:**
- `parseMcpGetStatus(stdout: string): "connected" | "needs-auth" | "failed" | null` (export from `server/panel-mcp.js`) — `Connected` → connected; `Needs authentication` → needs-auth; `Failed` → failed; anything else → null. Input sample (real, 2026-12-17): lines `  Status: ✔ Connected` / `  Status: ! Needs authentication`.
- `PanelMcpStore`: `setStatus(name: string, status: string|null): boolean` (returns true when it changed; status must match `/^[a-z][a-z-]{0,31}$/` else stored as `"unknown"`); `statusOf(name): string|null`; `list()` entries gain `status` (string|null). Statuses live in memory only.
- `AgentSession` options: `mcpStatusOf: (name) => string|null` (default `() => null`) and `onMcpStatus: (servers: [{name,status}]) => void` (default no-op). `buildArgs()` builds the appended system prompt as `systemPrompt` + (when any snapshot server has a non-null, non-`connected` status) one Vietnamese paragraph listing them, exact shape:
  `Các MCP server người dùng đã bật nhưng hiện không dùng được (bạn không có tool của chúng): <name> — <lý do>; <name> — <lý do>. Chỉ khi yêu cầu của người dùng cần đến một server trong số này, hãy nói rõ tên server, lý do và cách sửa: <cách sửa>. Đừng nhắc tới chúng khi không liên quan.`
  Reasons: `needs-auth` → `cần đăng nhập`; `pending` → `chưa kết nối kịp (bản Claude Code đang dùng có thể đã cũ)`; `missing` → `không khởi động được`; other → `không kết nối được (<status>)`. Fix text: `chạy /mcp trong Claude Code ở terminal để đăng nhập hoặc kiểm tra server đó`.
  On `system/init`, call `onMcpStatus` once per turn with **every** `turnMcpNames` entry and its status (absent → `missing`) — connected included, so a server that recovered clears. Stop emitting the `mcp_status` event to the panel.
- Bridge: `mcpStore` statuses updated from `onMcpStatus` and from a probe `probeMcpStatus(name)` that runs `<claudeBin> mcp get <name>` via `buildSpawn` with `cwd: PANEL_CWD`, 15 s timeout, output parsed with `parseMcpGetStatus` (timeout/error → no change). Probe when `mcp_set` newly enables a name, and once at startup for each enabled name. Whenever any status changes → broadcast `mcp_servers` to all panels. AgentSession receives `mcpStatusOf: (n) => mcpStore.statusOf(n)` only for protocol >= 3 panels (with the extras).
- Panel: popover row shows `⚠ <reason>` (from new `ccLabels.mcpStatusReason(status)`, same reason strings as above; `null`/`connected` → nothing) and the row's `title` holds the fix text; `mcp_status` frames are ignored (no log line). Remove `mcpStatusText`.

- [ ] Step 1: failing tests — parseMcpGetStatus on the two real samples + a failed sample + garbage; setStatus/statusOf/list status + invalid status → "unknown"; buildArgs system prompt contains the exact paragraph for `nexlev` needs-auth and NOT when all connected or status null; onMcpStatus gets `[{atlassian,connected},{nexlev,needs-auth}]` from an init line and no `mcp_status` event is emitted; bridge: with a shim `claude` that answers `mcp get` with the needs-auth sample, `mcp_set ["nexlev"]` → a later `mcp_servers` broadcast shows `nexlev.status === "needs-auth"`, and the next prompt's argv `--append-system-prompt` contains `nexlev — cần đăng nhập`; panel: a row with status needs-auth shows `cần đăng nhập`, and an `mcp_status` frame adds no log line.
- [ ] Step 2: run → red. Step 3: implement. Step 4: green + sabotage (drop the "only when not connected" filter → prompt test red). Step 5: docs (README EN+VI, CLAUDE.md: replace the mcp_status-log description with the status cache / system prompt / popover behaviour and the measured "needs-auth contributes no tools" fact), lint, commit.
