> **Current runtime: Tauri + Bun V2.** For project/chat workflow, editor behavior, isolation limits, and local plugins, see [Project-first workflow](docs/RESTORATION.md).
>
> Start: `bun install --frozen-lockfile` → `bun run app`. This repository ships a Tauri desktop app only; Vite is an internal Tauri webview build step. Verify: `bun test` and `bun run build`. Package: `bun run dist`.

<div align="center">

<img src="public/avatar.png" width="180" alt="Project Alisa Studio mascot" />

# ✦ Project Alisa Studio

### Cute desktop AI coding workspace for real projects, local tools, and OmniRoute

**Codex-style workflow · Streaming Agent · Local Files & Terminal · OpenAI-compatible Gateway**

[![CI](https://github.com/KCCHDEV/project-alisa-studio/actions/workflows/ci-build.yml/badge.svg)](https://github.com/KCCHDEV/project-alisa-studio/actions/workflows/ci-build.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)
![Bun](https://img.shields.io/badge/Bun-runtime-fbf0df?logo=bun&logoColor=111)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=111)
![Tauri](https://img.shields.io/badge/Tauri-desktop-24C8DB?logo=tauri&logoColor=111)
![OmniRoute](https://img.shields.io/badge/Gateway-OmniRoute-EF8FBD)

**AI / Code / Create / Automate — together.**

[Latest V2 desktop release](https://github.com/KCCHDEV/project-alisa-studio/releases/latest)

</div>

---

## 🌸 Project Alisa คืออะไร?

**Project Alisa Studio** คือ Desktop AI Coding & Automation Workspace ที่ตั้งใจทำให้ใช้งานใกล้เคียงแอป coding agent สมัยใหม่แบบ **Codex-style** มากกว่าแชตบอทธรรมดา

Alisa ทำงานกับโฟลเดอร์โปรเจกต์จริงบนเครื่องได้ มี Chat, Agent, File Explorer, Editor, Terminal, Skills, Project History และการเชื่อมต่อโมเดลผ่าน **OpenAI-compatible API** เช่น **OmniRoute** หรือ OpenRouter อยู่ในแอปเดียว

> เป้าหมายคือ “เปิดโปรเจกต์ → บอกเป้าหมาย → ให้ Alisa อ่านโค้ด แก้ไฟล์ รันคำสั่ง ตรวจผล และทำงานต่อจนจบ” โดยเรายังเห็นสถานะและการใช้เครื่องมือตลอดเวลา

Repository นี้มีเฉพาะ source code ของแอป ไม่รวม model weights, API credits หรือ subscription ของ provider

---

## ✨ จุดเด่น

| | Feature | รายละเอียด |
| --- | --- | --- |
| 🧠 | **Agent Loop** | ทำงานแบบหลายรอบ: วิเคราะห์ → เรียก tool → อ่านผล → ทำงานต่อ |
| 🧱 | **Agent Orchestrator** | รันหลาย agent พร้อมกันใน **git worktree แยกกัน** พร้อม dashboard, review diff, comment ทีละบรรทัด และ merge ผลที่ชนะกลับ branch หลัก |
| 🔌 | **External CLI Agents** | สั่ง OpenCode, Claude Code, Codex, Gemini, Amp, Goose, Crush, Qwen หรือ Cursor Agent ในแอปเดียว โดยใช้ subscription ของคุณเอง |
| 💬 | **Streaming Chat** | แสดงข้อความ, reasoning field ที่ provider ส่งมา, tool activity และ status แบบ realtime |
| 🧾 | **Model Attribution** | ทุกคำตอบใหม่ระบุ `via <resolved model>` ว่าตอบจาก model/route ใด |
| 📁 | **Project Workspace** | เลือกโฟลเดอร์โปรเจกต์ แล้วอ่าน/ค้นหา/แก้ไฟล์ภายใน workspace |
| 🛠️ | **Local Tools** | File read/write/patch/search, persistent goal และ terminal command พร้อม timeout |
| 🖥️ | **Integrated Terminal** | terminal PTY จริง (xterm.js) รองรับสี/TUI/resize, split 2 จอ, shell อยู่รอดแม้ backend restart และ remote SSH session โดยไม่บันทึก password หรือ private key |
| 🤖 | **Agent Tabs** | ใน worktree เปิดแท็บ Claude Code / Codex / OpenCode / Gemini … แบบ interactive ต่อ worktree พร้อมจุดสถานะ working / idle / รอคำตอบ และแจ้งเตือนเมื่อ agent ต้องการคุณ |
| 🐝 | **Agent Swarm** | staged Explorer → Planner → Builder → Reviewer พร้อมสถานะ worker และเวลารัน |
| ⚡ | **YOLO Mode** | เปิด/ปิดโหมดที่ข้าม approval prompt สำหรับเครื่องมือที่ถูกกำกับสิทธิ์ โดยค่าเริ่มต้นปิดและบันทึกถาวร |
| 📊 | **Context Window** | แสดง token estimate, max context ของ model และ automatic compaction |
| ↩️ | **Snapshots / Rollback** | เก็บ snapshot ก่อน file write/patch ที่รองรับ เพื่อย้อนการแก้ไขล่าสุด |
| 🧩 | **Skills & Plugins** | ติดตั้ง skill / Claude Code plugin จาก GitHub หรือโฟลเดอร์ แนะนำอัตโนมัติตาม stack ของโปรเจกต์ เปิดคลิกเดียวต่อโปรเจกต์; ตัวที่รันโปรแกรมต้องยืนยันก่อน |
| 🔌 | **Preinstalled MCP + Computer Use** | bundled skills พร้อมตรวจ MCP config และ desktop input bridge แบบ read-only; ไม่รัน external process เอง |
| 🕘 | **Project History** | เก็บบทสนทนาตาม workspace ทำให้แต่ละโปรเจกต์มี history ของตัวเอง |
| ⚡ | **OmniRoute Ready** | ใช้ base URL + API key + model route เช่น `auto/best-coding` |
| 🎨 | **VS Code Editor** | multi-tab editor พร้อม syntax colors, line numbers, active line และ Ctrl/Cmd+S |
| 🌸 | **Yurachi Companion Poses** | ภาพ chibi หลายท่าตามสถานะงาน พร้อมซ่อน/แสดงด้วยปุ่ม, `/character` และจำค่าบนเครื่อง |
| 🖥️ | **Desktop App** | Tauri สำหรับ desktop พร้อม local Bun backend และ workspace isolation |
| 🎀 | **Cute Developer Identity** | UI โทนมืดสำหรับเขียนโค้ด ผสม pink / blue / violet แบบ Yurachi-inspired |

---

## 🧱 Agent Orchestrator

Alisa มีโหมด **Orchestrator** ที่ทำให้หลาย agent ทำงานพร้อมกันโดยไม่ชนกัน เปิดจากปุ่ม
🧱 บนแถบบน หรือ Command Palette → *Open agent orchestrator*

```text
Prompt เดียว
    ↓
สร้าง git worktree แยกต่อ 1 task   →  <repo>/../.alisa-worktrees/<repo>/<slug>/
branch alisa/<slug>
    ↓
รัน agent พร้อมกัน N ตัว (สูงสุด 4 โดยปรับด้วย ALISA_MAX_PARALLEL_AGENTS)
   ├── engine: alisa → agent loop ของเรา (ใช้ provider / OmniRoute เดิม)
   └── engine: cli   → OpenCode / Claude Code / Codex / Gemini / … เป็น process จริง
    ↓
Review diff → comment ทีละบรรทัด → ส่งกลับ agent → merge branch ที่เลือก
```

### ทำไมต้องใช้ worktree

agent ทุกตัวได้ checkout ของตัวเอง ทำให้:

- รันพร้อมกันได้จริงโดยไม่แย่งไฟล์กัน (main repo ยังสะอาดเสมอ)
- เทียบผลของหลายแนวทางก่อนเลือกของที่ดีที่สุด
- ทิ้งทั้งก้อนได้ถ้าไม่พอใจ โดยไม่กระทบงานหลัก

### ความปลอดภัยที่บังคับไว้

- worktree ถูกสร้างนอกโฟลเดอร์โปรเจกต์เสมอ และ path ที่ client ส่งมาต้องผ่าน
  `git worktree list` อีกชั้นก่อนถึงจะใช้ได้
- branch name ถูก validate ตามกฎ ref ของ git และ prompt ไม่เคยถูกส่งผ่าน shell
- merge จะ**ปฏิเสธ** ถ้า workspace หลักมี uncommitted change เพื่อไม่ให้ merge ไปปนกับงานที่ยังไม่เสร็จ
- บน Windows การรัน `.cmd` shim ใช้ quoting ที่ควบคุมเอง และปฏิเสธ argument ที่ cmd.exe
  จะตีความใหม่ (`%`, `!`, ขึ้นบรรทัดใหม่) แทนที่จริงเงียบ ๆ

📘 รายละเอียดสถาปัตยกรรม, API และแผนงาน: **[docs/AGENT-ORCHESTRATOR.md](docs/AGENT-ORCHESTRATOR.md)**

---

## 🪄 Workflow ที่ตั้งใจให้เป็น

```text
Open Project
    ↓
Ask Alisa for a goal
    ↓
Prepare context + active skills
    ↓
Stream model response
    ↓
Tool calls?
 ┌──┴──┐
 No   Yes
 │     ↓
Done  Files / Search / Terminal
       ↓
   Return tool result
       ↓
   Continue agent loop
```

Data flow หลักของแอป:

```text
React Studio
   ↕ HTTP / WebSocket
Local Bun Server
   ↓
Agent Loop
   ↓
LLM Client
   ↓
OpenAI-compatible Gateway
   ↓
OmniRoute / OpenRouter / compatible provider

Agent Tools
   ├─ local files
   ├─ project search
   ├─ terminal
   ├─ snapshots
   └─ skills
```

---

## 💗 OmniRoute

Alisa รองรับ endpoint แบบ OpenAI-compatible อยู่แล้ว โดย LLM client ส่ง streaming request ไปที่:

```text
{BASE_URL}/chat/completions
```

ตัวอย่างการตั้งค่า OmniRoute:

```text
Base URL : http://YOUR_OMNIROUTE_HOST:PORT/v1
API Key  : your-key
Model    : auto/best-coding
```

ถ้า OmniRoute ของคุณเปิด API ใต้ `/v1` ให้ใส่ `/v1` ใน Base URL ด้วย

### Route ที่เหมาะกับ model picker

| Route | ใช้กับงาน |
| --- | --- |
| `auto/best-coding` | ค่าเริ่มต้นสำหรับ coding agent |
| `auto/best-coding-fast` | coding ที่ต้องการความเร็ว |
| `auto/best-reasoning` | debugging / architecture ยาก ๆ |
| `auto/best-fast` | งานสั้น ๆ และตอบเร็ว |
| `auto/best-vision` | งาน vision เมื่อ backend รองรับ |
| `auto/best-chat` | คุยทั่วไป |
| `auto/pro-coding` | premium coding route |
| `auto/pro-reasoning` | premium reasoning route |

บาง OmniRoute instance อาจต้องใช้ **exact provider-prefixed model ID** แทน route กลาง หาก gateway แจ้งว่า model/provider ambiguous ให้เลือก exact route ที่ instance นั้นประกาศ

📘 แผนการทำ OmniRoute ให้เป็น first-class integration และ UX แบบ Codex-style อยู่ที่ **[docs/CODEX-OMNIROUTE.md](docs/CODEX-OMNIROUTE.md)**

### Claude Code ผ่าน OmniRoute — เฉพาะโปรเจกต์ที่เปิดใน Alisa

Settings → **Claude Code** เปิด routing ทีละโปรเจกต์: Claude Code ที่ Alisa เปิดให้โปรเจกต์นั้น
(CLI agent, terminal ในแอป, ปุ่ม *Open Claude Code*) จะคุยกับ OmniRoute หรือ provider
OpenAI-compatible ตัวใดก็ได้ ผ่าน bridge ใน Rust ที่แปลง Anthropic ⇄ OpenAI ให้
API key ของ provider ไม่ออกจากแอป และ **ไม่มีการแก้ `~/.claude` หรือ shell profile** —
`claude` ที่เปิดจากที่อื่นใช้บัญชี Anthropic ตามปกติ

### Skills & plugins — ติดตั้งอัตโนมัติ เฉพาะโปรเจกต์

Settings → **Skills & plugins** ดู stack ของโปรเจกต์ (เช่น React, Rust, Python, MCP)
แล้วแนะนำ plugin/skill จาก Anthropic ที่ pin commit ไว้ กด **Set up N suggested** เพื่อติดตั้งและเปิด
ทุกตัวที่เป็นคำสั่งล้วน หรือวาง `owner/repo`, URL GitHub หรือ path โฟลเดอร์เพื่อติดตั้งเอง
Claude Code ที่ Alisa เปิดให้โปรเจกต์นั้นจะโหลดด้วย `--plugin-dir` และ agent ของ Alisa ใช้ skill ได้
ไม่มีการเขียน `~/.claude` — plugin ที่มี hooks หรือ MCP/LSP server ต้องกดยืนยันหลังดูคำสั่งที่จะรัน

### Runtime: Docker / Podman / WSL

Settings → **Runtime** เลือกให้โปรเจกต์รันใน sandbox container (mount ที่ `/workspace`,
ปิด network หรือจำกัด memory/CPU ได้) หรือใน WSL 2 แล้วเปิด shell ได้จากแท็บ **sandbox**
ของ terminal หรือให้คำสั่งของ agent รันในนั้นด้วย VM ระยะไกลใช้แท็บ SSH เดิม

📘 สถาปัตยกรรม Rust core และแผนย้ายไป Rust: **[docs/RUST-MIGRATION.md](docs/RUST-MIGRATION.md)**

---

## 🧠 Agent ปัจจุบันทำงานอย่างไร

Agent ใช้ bounded ReAct-style loop โดยแต่ละ cycle จะเตรียม context, ใส่ active skills, เรียก LLM แบบ streaming, รับ tool calls, รัน tools แล้วใส่ผลกลับเข้า conversation เพื่อให้โมเดลทำงานต่อ

ปัจจุบันมี:

- automatic context compaction สำหรับ session ที่ยาว;
- streamed answer text;
- รองรับ `reasoning_content` / `thought` เมื่อ provider ส่งมา;
- OpenAI-style streamed tool calls;
- cancel/abort;
- agent statuses เช่น thinking / acting / done / error;
- file snapshots สำหรับ supported writes;
- project-scoped chat sessions;
- persistent session goals พร้อม status/progress/steps และ `update_goal` tool;
- staged agent swarm แบบ Explorer → Planner → Builder → Reviewer (ใช้ workspace ร่วมกันแบบ sequential เพื่อเลี่ยง write conflicts);
- context window estimate พร้อม model context metadata เมื่อ gateway ประกาศ;
- model attribution ใน assistant transcript ว่า response มาจาก route/model ใด;
- built-in + Hermes-style skills รวม `mcp` และ `computer-use` ที่ติดมากับ V2;
- startup/project/panel transitions แบบสั้นและ compositor-friendly เพื่อไม่บล็อก workspace.

> Agent swarm ใน V2 เป็น worker agent แยกตาม role ภายใน backend เดียวกันและรันเป็นลำดับเพื่อความปลอดภัยของการแก้ไฟล์; parallel execution ยังไม่เปิดเป็นค่าเริ่มต้น.

---

## 🎛️ หน้าหลักของแอป

- **Sessions** — งานและบทสนทนาของโปรเจกต์
- **Files** — file tree + editor
- **Chat** — streaming conversation + agent activity
- **Terminal** — local persistent shell + remote SSH session พร้อม live output
- **Skills** — เลือก skill ที่ใช้กับ agent; `mcp` และ `computer-use` พร้อมใช้ตั้งแต่เปิดแอป
- **Model Picker** — เปลี่ยน model/route เร็ว ๆ
- **Settings** — API key, base URL, model, workspace, updater

Command-style actions ที่มีใน UI เช่น:

```text
/goal       วางแผนและทำ coding goal
/test       ทดสอบงาน
/audit      ตรวจ security concerns
/refactor   ปรับโครงสร้าง code
/rollback   ย้อน supported file change ล่าสุด
/skills     จัดการ skills
/build      build desktop app
/clear      ล้าง terminal logs
```

Integrated terminal ใช้ `Ctrl/Cmd + grave` หรือปุ่ม Terminal ด้านบน แอปเปิด local shell ที่ active workspace เป็นค่าเริ่มต้น (Windows ใช้ PowerShell เพื่อให้พิมพ์ภาษาไทยได้ถูกต้อง) ส่วน SSH ใช้ `ssh` ที่ติดตั้งในเครื่องและรับ password/host-key prompt ภายใน terminal โดยไม่เขียน credential ลง config. Shell อยู่ใน Rust core จึงไม่ปิดเมื่อ backend restart และ reload หน้าต่างแล้วยังกลับมาพร้อม output เดิม; session จะปิดเมื่อปิดแอปหรือไม่มี activity 30 นาที (แท็บใน worktree ไม่ปิดเอง). Ctrl+C ส่งให้โปรแกรมที่รันอยู่ ถ้าเลือกข้อความไว้จะเป็นการ copy. Terminal เป็น PTY จริงที่แสดงด้วย xterm.js จึงใช้ vim หรือ `claude` แบบ interactive ในแอปได้; ใน worktree กด **New** เพื่อเปิด agent tab (Claude Code, Codex, OpenCode ฯลฯ ที่อยู่บน PATH) และกดปุ่ม split เพื่อดูสองแท็บเคียงกัน.

V2 bundle มี `mcp` และ `computer-use` เป็น built-in instruction skills ตั้งแต่ติดตั้ง แอปตรวจไฟล์ MCP ที่พบบนเครื่องและ input bridge ที่มีอยู่ใน Settings เท่านั้น; การ launch MCP server หรือ desktop action ต้องถูกเรียกผ่านระบบที่ผู้ใช้อนุมัติ ไม่รันเบื้องหลังเอง.

### Yurachi companion poses

ภาพ companion เป็น optional layer สำหรับหน้า session ว่าง และจะแสดงเป็นตัวบอกสถานะขนาดเล็กระหว่าง agent ทำงาน เพื่อไม่แย่งพื้นที่ coding:

| Pose | สถานะที่ใช้ |
| --- | --- |
| `coding` | session ใหม่ / idle |
| `thinking` | model กำลังคิดหรือ self-correcting |
| `terminal` | agent กำลังใช้ tool, terminal หรือรอ permission |
| `review` | มีไฟล์ที่เปลี่ยนแปลงให้ตรวจ |
| `success` | task ล่าสุดเสร็จสมบูรณ์ |

กดปุ่ม ✨ ด้านบนหรือใช้ `/character` เพื่อซ่อน/แสดง ระบบจำค่าบนเครื่องด้วย local webview storage.

### YOLO mode

YOLO เป็นโหมดที่ผู้ใช้เปิดเองเพื่อให้ agent ทำงานต่อโดยไม่หยุดรอการกดอนุมัติสำหรับ tool ที่ถูกกำกับด้วย `requiresApproval` เช่น terminal. ค่าเริ่มต้นคือปิด และเปิด/ปิดได้จากปุ่ม `YOLO`/`Safe`, Command Palette, `/yolo` หรือ Settings.

เมื่อเปิด YOLO แล้ว ระบบยังคงตรวจ argument, จำกัด workspace, รักษา Ask/Plan ให้เป็น read-only และใช้ terminal security gatekeeper ตามเดิม. สถานะ `YOLO · no confirm` จะแสดงใน composer ตลอดเวลา และค่าจะเก็บใน app data ด้วย atomic config + recovery backups เพื่อไม่หายเมื่อเปิดแอปใหม่.

---

## 🚀 Run from source

### Requirements

- Bun
- Node.js 20+
- Git
- OpenAI-compatible chat-completions endpoint
- model ที่รองรับ streaming; ถ้ารองรับ tool calling จะใช้งาน agent ได้เต็มกว่า

### Install

```bash
git clone https://github.com/KCCHDEV/project-alisa-studio.git
cd project-alisa-studio
bun install --frozen-lockfile
```

### Desktop app (Tauri V2)

```bash
bun run app
# equivalent: bun run tauri:dev
```

หรือ build installer:

```bash
bun run build
bun run dist
```

There is no standalone web mode. The Vite dev server and local Bun backend are started automatically by Tauri for the desktop webview and are not user-facing endpoints.

---

## ⚙️ Provider configuration

เปิด **Settings** แล้วตั้งค่า:

| Setting | Example |
| --- | --- |
| Base URL | `http://127.0.0.1:10009/v1` |
| Model | `auto/best-coding` |
| API Key | key ของ gateway/provider |
| Workspace | โฟลเดอร์โปรเจกต์ที่มีอยู่จริง |

Startup defaults รองรับ environment variables:

```bash
OPENAI_API_KEY=...
OPENAI_BASE_URL=http://127.0.0.1:10009/v1
OMNIROUTE_API_KEY=...
OMNIROUTE_BASE_URL=http://127.0.0.1:10009/v1
```

รองรับ `OPENROUTER_API_KEY` เช่นกัน และ local Hermes config อาจถูกใช้เป็น startup fallback ส่วน settings ที่ save ในแอปจะ override ค่าเริ่มต้น

> ตอนนี้ API key ใน desktop config ยังเก็บเป็น plaintext บนเครื่อง ควรเก็บไฟล์ config เป็น private และห้าม commit การตั้งค่าจะถูกเขียนแบบ atomic และมี backup ส่วนตัว 3 ชุดใน app-data (`.alisa-config.json.bak1` ถึง `.bak3`) เพื่อกู้คืนอัตโนมัติเมื่อไฟล์หลักเสียหรือหาย

---

## 📦 Build / Package

| Command | Output |
| --- | --- |
| `bun run build` | TypeScript check + Tauri frontend assets |
| `bun run build:server` | Compiled Bun backend resource |
| `bun run tauri:build` | Tauri installer for the current platform |
| `bun run dist` | Alias for the Tauri package build |

Output อยู่ใน `src-tauri/target/release/bundle/`

### Native release matrix

ทุก tag รูปแบบ `v*` จะ build และ publish installer แยกตาม OS ใน GitHub Release เดียวกัน:

| OS | CI runner | ไฟล์ที่ได้ | ใช้ติดตั้งแบบไหน |
| --- | --- | --- | --- |
| Linux x64 | `ubuntu-latest` | `.deb`, `.AppImage` | `.deb` สำหรับ Debian/Ubuntu หรือ `.AppImage` แบบ portable; CI ใช้ `NO_STRIP=true` |
| Windows x64 | `windows-latest` | `.exe` (NSIS), `.msi` | `.exe` ติดตั้งง่าย หรือ `.msi` สำหรับ managed deployment |
| macOS | `macos-latest` | `.dmg` | เปิด disk image แล้วลากแอปเข้า Applications |

Windows และ macOS เป็น unsigned build จนกว่าจะตั้งค่า code-signing certificate และ Apple signing/notarization credentials. รายละเอียดขั้นตอน, architecture, dependency ของ Linux และวิธีแก้ Gatekeeper/SmartScreen อยู่ที่ [docs/RELEASE.md](docs/RELEASE.md)

ขอบเขตของ release ปัจจุบันคือ desktop OS หลัก 3 กลุ่ม: Linux x64, Windows x64 และ macOS ตาม architecture ของ runner; ไม่รวม Android, iOS หรือ web/standalone browser

Automatic in-app updates are not configured in this build; use the published release artifacts manually.

Release ล่าสุดอยู่ที่ [GitHub Releases](https://github.com/KCCHDEV/project-alisa-studio/releases). `v2.0.0` เป็น release ก่อน cross-platform matrix; tag ถัดไปจะใช้ workflow ใหม่นี้เพื่อแนบ Linux, Windows และ macOS ใน release เดียวกัน.

---

## ✅ CI / Release

```text
Pull Request
   └─ Verify build

Push main
   ├─ Verify build
   ├─ Package Linux (`.deb` + `.AppImage`)
   ├─ Package Windows (`.exe` + `.msi`)
   └─ Package macOS (`.dmg`)

Tag v*
   ├─ Verify build
   ├─ Build all three platform packages
   └─ Publish one GitHub Release with every installer
```

CI ใช้ permission แบบ read-only เป็นค่าเริ่มต้น, package job แยก runner ต่อ OS, และให้ `contents: write` เฉพาะ release job. ถ้า runner ใด build ไม่ผ่าน release จะไม่ถูก publish แบบขาด installer เพื่อไม่ให้ผู้ใช้คิดว่ารองรับทุก OS ทั้งที่ artifact ไม่ครบ

---

## 🗂️ Structure

```text
src/
├─ web/       Tauri webview UI + VS Code-style editor + orchestrator dashboard
├─ server/    local HTTP + WebSocket backend, orchestrator, worktrees, CLI agents
├─ core/      agent / context / compaction / security / snapshots / worktree + CLI catalog
├─ llm/       OpenAI-compatible streaming client
└─ tools/     file / terminal / search / skill tools

src-tauri/    Tauri desktop lifecycle / native shell

docs/         product + integration + visual documentation
public/       app assets
.github/      CI / release workflows
```

---

## 🌷 V2 status and roadmap

ทิศทางหลักคือทำให้ Alisa เป็น **cute but serious desktop coding agent**:

V2 ที่ใช้งานได้แล้ว:

- first-class provider profiles, Test Connection และ `/models` discovery fallback;
- Project + Chats workflow พร้อม rename / pin / archive / search;
- Ask / Plan / Code / Auto modes และ durable task checklist;
- streaming tool activity, approval card, diff/changes panel และ rollback;
- VS Code-style multi-tab editor พร้อม explorer, line numbers, breadcrumbs และ Ctrl/Cmd+S;
- integrated terminal แบบ persistent สำหรับ local shell และ SSH พร้อม output batching เพื่อลดอาการกระตุก;
- workspace instruction loading จาก `AGENTS.md` และ session persistence ต่อโปรเจกต์;
- **agent orchestrator**: parallel worktrees, สอง engine (Alisa / external CLI), diff review พร้อม annotation และ merge กลับ branch หลัก.

งานถัดไปที่ตั้งใจทำต่อ:

- diagnostics, search/replace และ extension-like editor integrations;
- mobile companion และ push notification ไปมือถือ (ตอนนี้แจ้งเตือนในแอปและกระพริบ taskbar);
- local usage telemetry.

รายละเอียด engineering roadmap: **[docs/CODEX-OMNIROUTE.md](docs/CODEX-OMNIROUTE.md)**
และ **[docs/AGENT-ORCHESTRATOR.md](docs/AGENT-ORCHESTRATOR.md)**

---

## 🔐 Security notes

Project Alisa Studio ตอนนี้เป็น **local development application** ไม่ใช่ hardened multi-user service

- อย่า expose backend port `3101` ไปยัง network ที่ไม่ไว้ใจ;
- terminal tools และ integrated local shell ใช้สิทธิ์ของ OS user ที่เปิดแอป; SSH ใช้ host keys/config ของ `ssh` ในเครื่อง;
- integrated terminal จำกัด local starting directory ให้อยู่ใน active workspace หรือ git worktree ของมัน แต่ shell สามารถ `cd` ต่อไปตามสิทธิ์ของ OS ได้;
- file endpoints ควรอยู่ภายใน active workspace;
- rollback ไม่สามารถย้อนผลกระทบทุกอย่างจาก arbitrary terminal commands;
- current security checks เป็น defensive helpers ไม่ใช่ complete sandbox;
- ห้าม commit API keys, local sessions หรือ private config.

---

<div align="center">

### 🎀 Visual direction

**Dark coding canvas · soft pink · blue · violet · calm anime AI mascot**

「好きなことで、もっと先の未来へ。」

**Code softly. Build seriously. ✦**

</div>
