# ย้าย Alisa ไป Rust — สถานะและแผน

> หลักการ: ย้าย **ทีละส่วน** (strangler) ไม่ rewrite ทั้งแอปในครั้งเดียว
> ระบบใหม่เขียนใน Rust ตั้งแต่ต้น ส่วนเดิมใน Bun ทำงานต่อไปจนกว่าตัว Rust
> ที่มาแทนจะผ่านเทสต์ที่เทียบเท่ากัน แล้วจึงลบไฟล์ TS นั้นออก

---

## 1. โครงสร้างตอนนี้

```text
Tauri shell (src-tauri/src/lib.rs)
  ├─ alisa-core (src-tauri/crates/alisa-core)  ← Rust, ไม่พึ่ง Tauri, เทสต์ได้ด้วย cargo test
  │    ├─ bridge.rs      Claude Code ⇄ OpenAI-compatible bridge (axum, 127.0.0.1, พอร์ตสุ่ม)
  │    ├─ anthropic.rs   แปลง Anthropic Messages ⇄ Chat Completions (รวม streaming/tool calls)
  │    ├─ claude_env.rs  ชุด env ที่ Claude Code ต้องใช้ ต่อโปรเจกต์
  │    ├─ config.rs      อ่าน .alisa-config.json + เก็บ alisa-integrations.json (atomic write)
  │    ├─ runtime.rs     ตรวจ/สั่ง Docker, Podman, WSL; sandbox ต่อโปรเจกต์
  │    ├─ launcher.rs    เปิดหน้าต่าง Claude Code แบบ interactive ในโฟลเดอร์โปรเจกต์
  │    ├─ terminal.rs    terminal ในแอป (local / sandbox / SSH): PTY (portable-pty) หรือ pipe, scrollback, สถานะ agent, stop, idle
  │    ├─ plugins.rs     ร้าน skill/plugin: ติดตั้งจาก GitHub/โฟลเดอร์, เปิดต่อโปรเจกต์, แนะนำตาม stack
  │    ├─ usage.rs       นับ token ของ Claude Code ที่ผ่าน bridge ต่อโปรเจกต์ (alisa-usage.json, เก็บแค่ตัวเลข)
  │    ├─ worktree_setup.rs  ไฟล์ที่คัดลอกเข้า worktree ใหม่, setup/run script + PORT ว่าง, agent ที่รับงานทาง argv
  │    └─ service.rs     CoreService: รวมทุกอย่าง + เขียน hand-off file ให้ Bun
  └─ Bun backend (src/server)  ← ยังเป็นเจ้าของ chat, agent loop, git, schedules
```

Tauri commands ใหม่ (เรียกจาก `src/web/core-api.ts`):
`core_status`, `integrations_get`, `integrations_save`, `bridge_ping`,
`runtime_detect`, `sandbox_action`, `launch_claude_code`,
`terminal_start`, `terminal_input`, `terminal_resize`, `terminal_stop`, `terminal_list`, `terminal_agents`,
`plugins_list`, `plugins_install`, `plugins_update`, `plugins_remove`, `plugins_enable`, `plugins_read_file`,
`usage_get`, `usage_clear`
และ event `alisa://terminal` (`terminal_started` → `terminal_output` … → `terminal_exit`/`terminal_error`,
แทรกด้วย `terminal_status` สำหรับแท็บ PTY)

## 2. ไฟล์ที่ใช้ร่วมกันและเจ้าของ

| ไฟล์ (ใน `ALISA_CONFIG_DIR`) | เจ้าของ (เขียน) | อ่านโดย |
| --- | --- | --- |
| `.alisa-config.json` (+ `.bak1-3`) | Bun (`config-store.ts`) | Rust อ่านอย่างเดียว, fallback ไป `.bak` |
| `alisa-integrations.json` | Rust | Rust |
| `.alisa-bridge.json` (hand-off) | Rust | Bun (`src/server/integrations.ts`) |
| `alisa-plugins.json` + โฟลเดอร์ `plugins/` | Rust (`plugins.rs`) | Rust; Bun เห็นเฉพาะที่เปิดแล้วผ่าน hand-off (`plugins[]`) |
| `alisa-usage.json` | Rust (`usage.rs`) | Rust (UI อ่านผ่าน `usage_get`) |

hand-off ของแต่ละโปรเจกต์มี `copyFiles` (Settings → Worktrees) ด้วย: Bun คัดลอกไฟล์เหล่านั้น
เข้า worktree ใหม่ทุกอันตอน `WorktreeRegistry.create` (UI, dashboard, Super Agent)
กฎ pattern อยู่สองที่และต้องแก้คู่กัน: `valid_copy_pattern` (`worktree_setup.rs`) และ
`validCopyPattern` (`src/server/worktree-setup.ts`)

hand-off มี `pid` ของ Rust: Bun ตรวจว่า process ยังอยู่ก่อนใส่ env ทุกครั้ง
ถ้าแอปปิด/crash ในโหมด translate จะไม่มีการชี้ Claude Code ไปพอร์ตที่ตายแล้ว

**กฎ path key** (`project_key_for` ใน `config.rs` และ `projectKey` ใน `integrations.ts`
ต้องแก้คู่กันเสมอ): trim, บน Windows เปลี่ยน `/` เป็น `\` และ lowercase,
ตัดตัวคั่นท้ายออก ยกเว้น root (`c:\`, `/`)

## 3. Claude Code ผ่าน OmniRoute — เฉพาะโปรเจกต์ที่เปิดใน Alisa

Settings → **Claude Code** เปิดได้ทีละโปรเจกต์ มีสองโหมด:

- **Translate** (แนะนำ) — Claude Code → bridge ใน Rust → provider แบบ OpenAI
  (OmniRoute, OpenRouter, Ollama ฯลฯ) API key ของ provider อยู่ใน process Rust เท่านั้น
  Claude Code ได้แค่ token `alisa-<uuid>` ที่ใช้ได้กับ bridge ของโปรเจกต์นั้น
- **Direct** — Claude Code คุยกับ gateway ที่รองรับ `/v1/messages` ของ Anthropic เองอยู่แล้ว

ขอบเขต: env ถูกใส่ **เฉพาะ child process ที่ Alisa spawn ให้โปรเจกต์นั้น**
(CLI agent run, terminal และ agent tab ในแอป, ปุ่ม Open Claude Code) ไม่มีการเขียน
`~/.claude/settings.json`, `.claude/` ของโปรเจกต์, `setx`, registry หรือ shell profile
`claude` ที่เปิดจากที่อื่นจึงใช้บัญชี Anthropic ปกติ

ชื่อรุ่น `claude-*` ถูก map ไปยัง route หลัก (ชื่อที่มี `haiku` → route เร็ว)
ชื่ออื่นส่งผ่านตามเดิม `ANTHROPIC_API_KEY`, `CLAUDE_CODE_USE_BEDROCK`,
`CLAUDE_CODE_USE_VERTEX` ถูกลบออกจาก process ที่ route แล้ว

ข้อจำกัดที่ควรรู้: thinking blocks ไม่ถูกส่งต่อ (signature ตรวจไม่ได้ที่ provider อื่น),
server tools ของ Anthropic (web search ฯลฯ) ถูกตัดออก, `count_tokens` เป็นค่าประมาณ

ตรวจแล้วกับ Claude Code 2.1.341 จริง (mock provider): ข้อความธรรมดา, streaming,
tool call `Bash` ไป-กลับ และ `CliAgentRunner` ของ Bun ผ่าน hand-off file
โดยไฟล์ settings ของ Claude ผู้ใช้ไม่เปลี่ยน

## 4. Runtime: Docker / Podman / WSL

Settings → **Runtime** เลือกต่อโปรเจกต์:

- **Docker / Podman sandbox** — container เดียวต่อโปรเจกต์ ชื่อ `alisa-sbx-<ชื่อ>-<hash>`
  โฟลเดอร์โปรเจกต์ bind mount ที่ `/workspace`, `--init`, `no-new-privileges`,
  เลือกปิด network (`--network none`), จำกัด memory/CPU ได้, ไม่ mount socket ของ engine
  ใช้ image จาก `.devcontainer/devcontainer.json` ได้ถ้ามี
- **WSL 2** — Linux VM บน Windows เปิดที่โฟลเดอร์โปรเจกต์ผ่าน `wsl.exe --cd`
- **VM ระยะไกล** — ใช้แท็บ SSH ใน terminal ที่มีอยู่แล้ว

Terminal ในแอปมีแท็บ **sandbox** (เปิดแล้วจะสร้าง/สตาร์ต container ให้เอง) และถ้าเปิด
"Run the agent's terminal commands here too" คำสั่งของ agent จะรันใน runtime นั้น
(worktree ที่อยู่นอกโปรเจกต์ยังรันบน host)

sandbox ลดความเสียหายจากคำสั่ง แต่ **ไม่ใช่ขอบเขตความปลอดภัยแบบ VM**:
ไฟล์โปรเจกต์ยังเขียนได้ผ่าน bind mount และ kernel ใช้ร่วมกับ host

สิ่งที่ทดสอบแล้ว: วงจร sandbox ทั้งหมด (สร้าง → stop → เปิด shell แล้วสตาร์ตใหม่ → ลบ)
และอาร์กิวเมนต์ที่ส่งให้ engine ทดสอบกับ `examples/fake_engine.rs` ซึ่งทำตัวเหมือน
docker CLI (`tests/sandbox_fake_engine.rs`, ใช้ `ALISA_DOCKER_PATH`) การตรวจ WSL
ทดสอบกับ `wsl.exe` จริงบนเครื่องที่ยังไม่ได้ติดตั้ง WSL (รายงานว่า "not set up" ไม่ใช่ error)
ยังไม่ได้รันกับ Docker/Podman/WSL ตัวจริง — ดูผลบนเครื่องคุณด้วย
`cargo run -p alisa-core --example detect_runtimes`

## 5. Terminal ในแอป (Rust, PTY จริง)

shell อยู่ใน process Rust ไม่ใช่ Bun จึงไม่ตายเมื่อ backend Bun restart และเมื่อ reload
หน้าต่าง UI จะดึง session เดิมกลับมาพร้อมหน้าจอล่าสุด (`terminal_list`)
แต่ละ session มี `owner` (`studio` หรือ `worktree:<id>`) แต่ละส่วนของ UI ดูแลเฉพาะของตัวเอง
หน้าจอเป็น xterm.js (`src/web/terminal-store.ts` เก็บ instance ไว้ สลับ view แล้วหน้าจอไม่หาย)

- **PTY**: แท็บใน UI ใช้ `portable-pty` (ConPTY บน Windows, openpty บน Linux/macOS)
  สี, TUI (vim, `claude` แบบ interactive) และการ resize จึงทำงาน
  - Windows: PowerShell 7 (`pwsh`) ถ้ามี ไม่งั้น Windows PowerShell ตั้ง UTF-8 ก่อนเริ่ม
    Ctrl+C ส่งเข้า PTY ให้โปรแกรมจัดการเอง (core เปิดรับ Ctrl+C ให้ process ลูกก่อน spawn
    เพราะ process ที่เปิดมาจาก console บางตัวสืบทอด "ignore Ctrl+C")
  - ConPTY ถามตำแหน่ง cursor (`ESC[6n`) ตอนเริ่มและรอคำตอบ core ตอบให้และตัดออกจาก output
  - portable-pty บน Windows สร้าง env ของ shell ใหม่จาก registry จึงทิ้ง PATH ที่แอปมี
    (เช่นที่ terminal ที่เปิดแอปเพิ่มไว้) core ตั้ง `PATH` = PATH ของแอปตามด้วยของ registry
    (`search_path`, อ่านอย่างเดียว) และการหา agent บน PATH ใช้รายการเดียวกัน
- **Pipe** (แบบเดิม) ยังใช้ได้ผ่าน API: Windows PowerShell (`-NoProfile`) แทน cmd.exe
  เพราะ cmd แปลง UTF-8 ที่รับทาง pipe ทีละ byte, Linux ใช้ `script`, macOS ใช้ `$SHELL -i`
- **Agent tab** (แบบ Orca): ใน worktree กด **New** แล้วเลือก Claude Code / Codex / OpenCode /
  Gemini CLI … (แสดงเฉพาะที่อยู่บน PATH) core เปิด shell แล้วพิมพ์คำสั่ง agent ให้
  แท็บพวกนี้ไม่ปิดเองเมื่อ idle สถานะ working / idle / attention คาดจาก output, เสียง bell
  และข้อความถามยืนยันบนจอ แสดงเป็นจุดบนแท็บ และแจ้งเตือน (กระพริบ taskbar + toast)
  เมื่อ agent รอคำตอบหรือทำงานเสร็จขณะที่ไม่ได้ดูอยู่ Claude Code ได้ `--plugin-dir`
  ของ plugin ที่เปิดให้โปรเจกต์ (ดูข้อ 6)
- Split ได้ 2 แท็บเคียงกัน; ✕ = หยุดและปิด session; ลบ worktree จะปิด session ของ worktree นั้นก่อน
  (Windows ล็อกโฟลเดอร์ที่เป็น cwd); review notes ใน Orchestrator ส่งเข้า agent tab ได้
- โฟลเดอร์ต้องอยู่ในโปรเจกต์ หรือเป็น git worktree ของโปรเจกต์ (ตรวจกับ `git worktree list`)
- จำกัด 12 session, idle 30 นาที (เฉพาะ drawer ล่าง), input ครั้งละ ≤ 64 KB,
  scrollback 512 KB (PTY) / 160 KB (pipe)

## 6. Skills & plugins (ติดตั้งอัตโนมัติ เฉพาะโปรเจกต์)

Settings → **Skills & plugins**:

- ติดตั้งจาก GitHub (`owner/repo`, `owner/repo/<โฟลเดอร์>@<ref>`, URL `…/tree/<ref>/<โฟลเดอร์>`),
  git URL แบบ https หรือโฟลเดอร์ในเครื่อง รองรับ Claude Code plugin (`.claude-plugin/plugin.json`),
  Codex plugin (Alisa สร้าง manifest ของ Claude ให้), โฟลเดอร์ที่มี `SKILL.md` และ `skills/*/SKILL.md`
  (ห่อเป็น plugin ให้) repo ที่เป็น marketplace จะบอกรายชื่อ plugin ข้างในให้เลือกโฟลเดอร์
- ไฟล์อยู่ที่ `ALISA_CONFIG_DIR/plugins/<name>` เปิด/ปิดแยกต่อโปรเจกต์ Claude Code ที่ Alisa เปิด
  ให้โปรเจกต์นั้น (agent tab, CLI agent run, ปุ่ม Open Claude Code) ได้ `--plugin-dir <dir>`
  ต่อ plugin ส่วน agent ของ Alisa เองอ่าน skill จาก hand-off (`plugins[].skillDirs`)
  ไม่ใช้ `claude plugin install` / `marketplace add` และไม่เขียน `~/.claude` หรือ `.claude/` ของโปรเจกต์
- **auto**: core ดูโปรเจกต์ (dependency ใน package.json, Cargo.toml, pyproject/requirements,
  go.mod, `.git`, ไฟล์ pdf/docx/xlsx/pptx) แล้วแนะนำจาก catalog ที่ pin commit ไว้
  (anthropics/claude-plugins-official, anthropics/skills) ปุ่ม **Set up N suggested**
  ติดตั้งและเปิดทุกตัวที่เป็นคำสั่งล้วน ตัวที่รันโปรแกรมต้องกดดูและยืนยันทีละตัว
- ความปลอดภัย:
  - git แบบ shallow (`--filter=blob:none` + sparse checkout เมื่อเลือกโฟลเดอร์), ไม่ถาม credential,
    ปิด LFS, ไม่รับ symlink (ตรวจจาก `git ls-files -s`), ไม่ดึง submodule,
    จำกัด 5000 ไฟล์ / 64 MB / 16 MB ต่อไฟล์ ถ้ามี `claude` บน PATH จะรัน
    `claude plugin validate --json` (ตรวจแบบ static) ด้วย
  - skill / command / agent เป็นคำสั่งล้วน เปิดได้คลิกเดียว; hooks, MCP/LSP server, monitor,
    `bin/` รันโปรแกรมบนเครื่องด้วยสิทธิ์ผู้ใช้ ต้องยืนยันในหน้าต่างที่แสดงคำสั่งทั้งหมด
    การอนุมัติผูกกับ sha256 ของไฟล์ อัปเดตแล้วต้องอนุมัติใหม่
  - ตรวจโฟลเดอร์ซ้ำทุกครั้งก่อนโหลด ทั้งฝั่ง Rust (`loadable`) และ Bun ก่อน spawn ทุกครั้ง
    (`pluginLoadable` ใน `integrations.ts`) เพราะ hand-off เป็น snapshot: plugin ที่รันโปรแกรม
    ต้องมีไฟล์ตรงกับที่อนุมัติ (sha256, ไม่นับ `__pycache__` ที่ Python สร้างเอง); plugin คำสั่งล้วน
    แก้ไฟล์ได้ (skill อาจเขียนโน้ต) แต่ถ้ามี hooks / server / `bin/` โผล่มาจะไม่โหลดจนกว่าจะ reinstall
    นี่กันการเปลี่ยนโดยไม่ตั้งใจ (เช่น agent ไปเพิ่ม hook) ไม่ใช่ขอบเขตความปลอดภัย: ใครเขียน
    `ALISA_CONFIG_DIR` ได้ก็แก้ทะเบียนได้เช่นกัน
- การเปลี่ยนแปลงมีผลกับ agent tab / run ที่เริ่มหลังจากนั้น

ทดสอบ: `tests/plugins_store.rs` ใช้ git repo ในเครื่อง (รวม server ที่ filter blob แบบ GitHub
และ pin ด้วย commit) และ e2e จริง `claude -p --plugin-dir` ผ่าน bridge + mock provider:
request ที่ provider ได้มี skill/command/agent ของ plugin และไฟล์ settings ของ Claude ผู้ใช้ไม่เปลี่ยน

## 6b. Worktree พร้อมทำงาน และสถิติการใช้งาน

**Settings → Worktrees** (เก็บใน `alisa-integrations.json` ใต้ `worktree`):

- **Files to copy**: path ใน project (`.env`, `config/*.local.json`; `*`/`?` ได้เฉพาะชื่อไฟล์ ห้าม `..`, `.git`, `**`, path เต็ม)
  Bun คัดลอกเฉพาะไฟล์ธรรมดา ข้าม link, ไม่ทับไฟล์ที่มีอยู่, ไม่เขียนออกนอก worktree (ตรวจ realpath ของโฟลเดอร์ปลายทาง),
  ไม่เกิน 200 ไฟล์ / 10 MB ต่อไฟล์ ผลอยู่ใน `setup` ของ record ที่เพิ่งสร้าง
- **Setup command**: รันในแท็บ terminal ชื่อ Setup ทันทีที่สร้าง worktree จาก workspace view และจาก New → Setup script
- **Run command** + **First port**: New → Run script ได้ `PORT` ที่ว่างจริง (bind ทั้ง 127.0.0.1 และ 0.0.0.0)
  เริ่มจาก First port และจองไว้ 60 วินาที หลาย worktree จึงรัน dev server พร้อมกันได้
- agent ที่รับงานทาง argv (`AGENTS_WITH_TASK`: claude, codex) เริ่มด้วยงานของ worktree ได้
  (`TerminalRequest.task`) ข้อความถูกทำความสะอาด (`clean_task`; บน Windows ปฏิเสธ `& | < > ^ %` เพราะ npm `.cmd` shim
  ถูก cmd.exe อ่านซ้ำ, quote ‘ ’ แบบ PowerShell ด้วย `powershell_quote`) และส่งเป็น argument ไม่ใช่พิมพ์เข้า TUI
  เพราะ Alisa ไม่ตอบหน้าถามความไว้ใจโฟลเดอร์แทนผู้ใช้

**Usage** (`usage.rs`): ทุก request ที่ผ่าน bridge ถูกนับ (รวม error และ 499 = Claude Code หยุดเอง ซึ่งไม่นับเป็น error)
เก็บเป็นถังรายชั่วโมง UTC ต่อโปรเจกต์/โมเดล 92 วัน + 40 รายการล่าสุด ไม่เก็บ prompt, คำตอบ, key หรือ token
UI แสดงใน Settings → Claude Code (วันนี้ / 7 / 30 วัน ตามเขตเวลาเครื่อง, ต่อโมเดล, รายการล่าสุด, ล้างได้)

## 7. แผนย้ายส่วนที่เหลือ

| ลำดับ | ส่วน (TS) | ทำไมถึงลำดับนี้ | สถานะ |
| --- | --- | --- | --- |
| 0 | ใหม่: bridge, runtimes, integrations | ระบบใหม่เขียนใน Rust ตั้งแต่ต้น | ✅ เสร็จ |
| 1 | `terminal-sessions.ts` + WS `terminal_*` | shell รอด backend restart, แก้ภาษาไทย/SSH บน Windows | ✅ เสร็จ (ลบไฟล์ TS แล้ว) |
| 1b | PTY จริง (ConPTY / `portable-pty`) + xterm.js | ให้ TUI และสีทำงาน, agent tab | ✅ เสร็จ |
| 1c | ร้าน skill/plugin (`plugins.rs`) | ระบบใหม่ เขียนใน Rust ตั้งแต่ต้น | ✅ เสร็จ |
| 2 | `config-store.ts` | Rust อ่าน config อยู่แล้ว ย้ายการเขียนมาด้วยจะเหลือเจ้าของเดียว | รอ |
| 3 | `git.ts`, `worktrees.ts`, `worktree-git.ts` | ตรวจ path/worktree ฝั่ง Rust, ลดการ spawn git | รอ |
| 4 | `schedules.ts`, `sessions.ts` | storage ล้วน ย้ายง่ายหลังข้อ 2 | รอ |
| 5 | HTTP/WS ของ `index.ts` → axum ใน alisa-core | เมื่อข้อ 2–4 เสร็จ เหลือแค่ routing | รอ |
| 6 | agent engine (`src/core`, `src/tools`, `src/llm`) | ใหญ่ที่สุดและเปลี่ยนบ่อย ย้ายท้ายสุด จากนั้นเลิก bundle Bun | รอ |

เกณฑ์ลบไฟล์ TS: ตัว Rust ผ่านเทสต์ที่ครอบพฤติกรรมเดียวกับ `tests/*.test.ts`
ของไฟล์นั้น และ UI เปลี่ยนไปเรียกฝั่ง Rust แล้ว

ข้อสังเกตที่มีอยู่เดิม: บน Windows โหมด dev เก็บ config ที่ `%LOCALAPPDATA%\com.project.alisa`
แต่ตัวติดตั้งใช้ `app_data_dir` ของ Tauri (Roaming) ข้อมูลสองโหมดจึงแยกกัน

## 8. คำสั่งสำหรับนักพัฒนา

```sh
cd src-tauri
cargo test -p alisa-core                     # unit + e2e: bridge + usage (mock provider), terminal + PTY, worktree scripts, plugins (git ในเครื่อง), sandbox (fake engine)
cargo run -p alisa-core --example headless_bridge -- <config-dir> <project-dir> [seconds]
cargo run -p alisa-core --example plugins -- <config-dir> list <project> | install <source> | enable <project> <name> [--allow-code]
cargo run -p alisa-core --example detect_runtimes   # Docker / Podman / WSL ที่เครื่องนี้เห็น
```

`headless_bridge` รัน core โดยไม่เปิดแอป เปิด routing ให้ `<project-dir>`
แล้วพิมพ์ env ที่ Claude Code ต้องใช้ (และ `pluginArgs` ของ plugin ที่เปิดไว้) เป็น JSON หนึ่งบรรทัด
