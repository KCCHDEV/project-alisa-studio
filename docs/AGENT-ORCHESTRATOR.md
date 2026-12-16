# Agent Orchestrator — แผนงาน

> เป้าหมาย: ทำให้ Project Alisa Studio รัน agent หลายตัวพร้อมกันใน
> **git worktree แยกกัน** แล้ว review / comment / merge ผลที่เลือกกลับเข้า branch หลัก

เอกสารนี้อธิบายสถาปัตยกรรมและลำดับการลงมือ รายละเอียดเดิมของโปรเจกต์อยู่ที่
[CODEX-OMNIROUTE.md](CODEX-OMNIROUTE.md) และ [RESTORATION.md](RESTORATION.md)

---

## 1. ปัญหาเดิมที่ต้องแก้

| ความสามารถ | Alisa ก่อนลงมือ |
| --- | --- |
| หลาย agent พร้อมกัน | swarm แบบ **ลำดับ** ใน workspace เดียว |
| การแยกงาน | ไม่มี — ทุกอย่างแชร์โฟลเดอร์เดียว |
| External CLI agent | ใช้ agent loop ของตัวเองอย่างเดียว |
| Review / merge | ดู diff ของ workspace เดียว |

**รากของปัญหา**: task lifecycle ทั้งหมดอยู่ใน closure ของ WebSocket connection เดียว
(`src/server/index.ts`) ทำให้รันได้ทีละตัวต่อหนึ่ง workspace และตายตามการ disconnect

---

## 2. สถาปัตยกรรมเป้าหมาย

```text
React UI
  ├─ Session view (เดิม)          ── orchestrator run ที่ cwd = workspace หลัก
  ├─ Worktree dashboard (ใหม่)   ── grid ของ agent ทุกตัว
  ├─ Diff review + annotate (ใหม่)
  └─ CLI agent console (ใหม่)
        ↕ HTTP + WebSocket
Local Bun Server
  ├─ OrchestratorRegistry        ── run หลายตัวพร้อมกัน, อยู่รอด reconnect
  ├─ WorktreeRegistry            ── CRUD worktree + metadata
  ├─ CliAgentSessionManager      ── spawn opencode/claude/codex
  ├─ AnnotationStore            ── comment ต่อบรรทัดใน diff
  └─ AgentLoop (ของเดิม)         ── engine แบบ Alisa
```

### 2.1 Worktree

```text
<repo-parent>/.alisa-worktrees/<repo-name>/<slug>/     ← โฟลเดอร์จริง
branch: alisa/<slug>                                     ← branch ต่อ 1 task
```

- เก็บ worktree **ไว้นอก repo** เพื่อไม่ให้ `git status` ของโปรเจกต์เดิมรก
- path ที่ client ส่งมา **ไม่เชื่อถือ** — ต้อง validate ว่าอยู่ใน worktree root
  และมีอยู่ใน `git worktree list` จริงเท่านั้น
- slug ถูก sanitize และ branch name ถูก validate ก่อนทุกครั้ง

### 2.2 Engine สองแบบ

| engine | รายละเอียด |
| --- | --- |
| `alisa` | agent loop เดิมของเรา รันใน `cwd = worktree path` ต่อหนึ่ง run |
| `cli` | spawn CLI ที่ติดตั้งในเครื่อง (`opencode`, `claude`, `codex`, …) เป็น child process |

### 2.3 OrchestratorRegistry

ย้าย task lifecycle ออกจาก WS closure ไปเป็น registry ระดับ module

```ts
orchestrator.start({ runId, cwd, sessionId, prompt, engine, llmConfig, ... })
orchestrator.subscribe(runId, listener)
orchestrator.abort(runId)
```

- หนึ่ง process รันหลาย run พร้อมกันได้ โดยจำกัดด้วย `maxParallelAgents`
- WS กลายเป็น subscriber เปล่า ๆ → UI reconnect กลางงานแล้วยังเห็นสถานะต่อ
- protocol เดิม (`start_task`, `session_saved`, …) ต้อง **ไม่เปลี่ยนพฤติกรรม**
  เพื่อให้ `tests/server.test.ts` เดิมยังผ่าน

---

## 3. Phase ที่ลงมือ

| Phase | ขอบเขต | ไฟล์หลัก |
| --- | --- | --- |
| 1 | Worktree domain: validation, git plumbing, registry, metadata | `src/core/worktree.ts`, `src/server/worktree-git.ts`, `src/server/worktrees.ts` |
| 2 | OrchestratorRegistry + refactor WS ให้รองรับหลาย run | `src/server/orchestrator.ts`, `src/server/index.ts` |
| 3 | External CLI agents: detection, spawn, stream | `src/core/cli-agents.ts`, `src/server/cli-agent-sessions.ts` |
| 4 | Diff review, annotation, commit, merge | `src/server/annotations.ts`, `src/server/worktree-git.ts` |
| 5 | UI: dashboard, tiles, review modal, CLI console | `src/web/components/*`, `src/web/AppV2.tsx` |
| 6 | API routes, config, docs, README | `src/server/index.ts`, `README.md` |

ทุก Phase ต้องผ่าน `bun test` และ `bun run build` ก่อนขึ้น phase ถัดไป

---

## 4. หลักความปลอดภัย

- **ไม่เชื่อ path จาก client** — ทุก worktree path ต้องผ่าน `git worktree list`
  และอยู่ใน worktree root ที่คำนวณจาก repo root
- **ไม่รัน command ที่ผู้ใช้ส่งมาเอง** — ทุกค่าผ่าน argument allowlist
  (`git worktree add/remove`, slug, base ref ที่ validate แล้ว)
- **merge มี gate** — ปฏิเสธเมื่อ worktree หลักมี uncommitted change
- **ป้องกัน path traversal** — ใช้การ resolve แบบเดียวกับ `resolveWorkspacePath`
- **จำกัดจำนวน** — `maxParallelAgents`, จำนวน worktree, ขนาด diff

---

## 5. สถานะ

- [x] Phase 1 — Worktree domain (`src/core/worktree.ts`, `src/server/worktree-git.ts`, `src/server/worktrees.ts`)
- [x] Phase 2 — Orchestrator registry + WS refactor (`src/server/orchestrator.ts`, `src/server/index.ts`)
- [x] Phase 3 — External CLI agents (`src/core/cli-agents.ts`, `src/server/cli-agent-sessions.ts`)
- [x] Phase 4 — Annotations + merge (`src/server/annotations.ts`, worktree diff/commit/merge routes)
- [x] Phase 5 — UI แบบ dashboard: `OrchestratorView`, `WorktreeTile`, `WorktreeReviewModal`
- [x] Phase 6 — README + `ALISA_MAX_PARALLEL_AGENTS`
- [x] Phase 7 — Worktree workspace แบบโครงใหม่: `WorktreeWorkspace` + `components/workspace/*`
  (Projects rail → agent tabs → terminal/chat → file explorer)
- [x] Phase 8 — Worktree พร้อมทำงาน: คัดลอกไฟล์ที่ git ไม่เก็บ (`.env`…) เข้า worktree ใหม่,
  Setup script รันเองตอนสร้าง, Run script ได้ `PORT` ว่างของตัวเอง, agent tab เริ่มด้วยงานของ worktree
  (claude, codex รับทาง argv) — ตั้งใน Settings → **Worktrees** (ดู `docs/RUST-MIGRATION.md` ข้อ 6b)
- [x] Phase 9 — terminal ของ worktree แสดงได้ 1, 2, 3 จอเคียงกัน หรือ 2×2 (ปุ่ม layout มุมขวาของแถบแท็บ);
  ช่องใหม่ใช้ session ที่รันอยู่แต่ซ่อนก่อน แล้วค่อยเปิด shell ใหม่ ตอนลดจำนวนจอ จอที่โฟกัสอยู่จะยังอยู่ และไม่มี session ไหนถูกปิด
- [x] Phase 10 — หน้าต่างเดียว: แอปเปิดมาที่ launcher ของ main checkout (เลือก Claude Code, Codex… แล้วขึ้นเป็น terminal)
  แชทของ Alisa เป็นแท็บ **Alisa** ในหน้าต่างเดียวกัน (ไม่มีปุ่มสลับ Studio แล้ว)
  - รายชื่อ agent มาจาก `agents::CATALOG` ใน Rust (`src-tauri/crates/alisa-core/src/agents.rs`) 22 ตัว
    ตัวที่ยังไม่ได้ลงมีปุ่ม **Install** ที่ยืนยันก่อนและโชว์คำสั่งจริงของผู้ผลิต แล้วรันใน terminal ของตัวเอง
    แท็บนั้นเช็กซ้ำทุก 4 วินาทีจนเจอ agent แล้วขึ้นปุ่ม Start; คำสั่งติดตั้งมาจาก catalog เท่านั้น UI ส่งแค่ id
  - ตัวเลือกตอนเปิด (permission mode เช่น bypass ของ Claude, `--full-auto` ของ Codex, `--approval-mode` ของ Gemini/Qwen…)
    เป็น id ที่ Rust แปลงเป็น flag เอง (`agents::option_args`) เฉพาะ flag ที่เอกสารหรือ `--help` ของ agent ระบุ
    โหมดที่ไม่ถามก่อนทำ (danger) มีคำเตือนและไม่ถูกจำไว้ ต้องเลือกใหม่ทุกครั้ง; ถ้า agent ถามยืนยันโหมดนั้น ผู้ใช้ตอบเอง
    แอปจำไว้แค่ permission mode ที่ปลอดภัยต่อ agent ส่วน "ต่อแชทล่าสุด" (`--continue`) ต้องเลือกใหม่ทุกครั้ง เพราะ worktree ใหม่ไม่มีแชทให้ต่อ
  - แท็บ install ถือว่ายังติดตั้งอยู่ตอนที่ terminal ยังทำงาน (หรือเพิ่งเริ่มไม่เกิน 20 วินาที) และไม่เกิน 15 นาที
    ถ้าเงียบไปแล้วยังหา agent ไม่เจอ (ติดตั้งไม่สำเร็จ) launcher จะกลับมาโชว์ปุ่ม Install ให้กดใหม่
  - เปลี่ยนโปรเจกต์ทางไหนก็ตาม (rail, เมนูโปรเจกต์ในแท็บ Alisa, recent) ถ้ามี agent รันอยู่จะถามก่อน (`chooseWorkspace` ใน `AppV2.tsx`)
- [x] Phase 11 — ใช้งานจริงแบบ Orca / Claude app (ทุกอย่างอยู่ในหน้า workspace ไม่ต้องไปหน้า dashboard)
  - **Explorer**: คลิกไฟล์เปิดดูทับ terminal (`FileViewer.tsx`) มีเลขบรรทัด, Markdown preview, รูปภาพ;
    **Edit** แล้ว Ctrl+S บันทึก (ส่ง hash ของไฟล์ตอนเปิดไปด้วย ถ้า agent แก้ไฟล์นั้นระหว่างนั้นจะขึ้น conflict ให้เลือก
    โหลดของใหม่หรือเขียนทับ; ไฟล์ CRLF คง CRLF; สลับแท็บระหว่างแก้ ข้อความที่ยังไม่บันทึกยังอยู่เมื่อกลับมา
    และเปิดไฟล์อื่นทับจะถามก่อน) · Reveal / Copy path · ค้นเนื้อหาไฟล์ (`git grep -F`, ใช้ได้ทั้งใน repo
    และนอก repo, ไม่เกิน 300 ผล) · เมนู More: เฉพาะไฟล์ที่แก้, เปิดโฟลเดอร์, copy path · โหลด tree ใหม่ทุก 20 วินาที
    API อยู่ใน `src/server/checkout-files.ts` และตรวจ path ด้วย `resolveWorkspacePath` เดียวกับ tool ของ agent
  - **Changes** (Ctrl+Shift+D): ปุ่มบนหัว worktree เปิด `WorktreeReviewModal` (diff, คอมเมนต์รายบรรทัด, commit,
    merge, Update from main) ตรงนั้นเลย; ส่งคอมเมนต์เข้า agent terminal ของ worktree หรือเข้า Alisa ก็ได้
  - **ปิดแท็บ worktree** (× บนแท็บ, คลิกกลาง, Ctrl+Shift+W): `CloseWorktreeDialog` บอกก่อนว่าจะเสียอะไร
    (ไฟล์ที่ยังไม่ commit, commit ที่ยังไม่ merge, agent ที่รันอยู่) ลบ branch เป็นตัวเลือก (default ไม่ลบ)
    และปิดไม่ได้ถ้า agent ของ Alisa ยังทำงานอยู่ในนั้น; focus อยู่ที่ Cancel และ Esc ปิด dialog
    บน Windows ถ้ามีโปรแกรมจับไฟล์ใน worktree อยู่ `git worktree remove --force` จะลืม worktree แต่ทิ้งโฟลเดอร์ไว้
    `WorktreeRegistry.remove` จึงลบส่วนที่เหลือเอง (เฉพาะในโฟลเดอร์ของ worktree, link/junction ลบแค่ตัว link ไม่ตามเข้าไป)
    ถ้ายังลบไม่ได้จะบอกว่ามีไฟล์ถูกใช้อยู่ ปิดโปรแกรมนั้นแล้วกดอีกครั้งได้ (เดิมแท็บนั้นค้างปิดไม่ได้ตลอด)
  - สถานะของ worktree (จำนวนไฟล์ที่แก้, ahead, ปุ่ม Create PR) โหลดใหม่ทุก 15 วินาที ตอนกลับมาที่หน้าต่าง
    และตอน agent ใน terminal หยุดทำงาน เพราะ agent commit เองจาก terminal
  - **Pull request** (`src/server/pull-requests.ts`, ใช้ `gh` ที่ผู้ใช้ login ไว้เอง เหมือนที่ `git.ts` ใช้อยู่แล้ว):
    ชิป `#N` บนหัว worktree บอกสถานะ PR + checks (รีเฟรชทุก 60 วินาที), check ที่ fail กด "Ask … to fix"
    แล้ววางรายการ check ที่ fail เข้า agent terminal; **Create PR** ร่าง title/body จาก commit แล้ว push branch
    (`--set-upstream origin`) และ `gh pr create` — ปฏิเสธเมื่อมีงานค้าง ไม่มี commit ใหม่ หรือไม่มี remote `origin`
    ลิงก์ภายนอกเปิดผ่าน `/api/open-url` ที่รับเฉพาะ https
  - **กลับมาทำต่อหลังปิดแอป** (`src/web/agent-resume.ts`): แอปจำ agent ที่รันอยู่ (id, ตัวเลือก) ใน localStorage
    เปิดแอปใหม่แล้ว session นั้นหายไป แท็บนั้นจะขึ้นแถบ "Resume Claude Code" (เปิดใหม่ด้วย `--continue`)
    หรือ "Start … again" สำหรับ agent ที่ต่อแชทเดิมไม่ได้ — ตัวเลือก danger (bypass) ไม่ถูกเปิดกลับเองเด็ดขาด
  - **คีย์ลัด** (`src/web/shortcuts.ts`): ใช้แค่ Ctrl+Shift+ตัวอักษร, Ctrl+Tab และ Ctrl+เลข เทียบปุ่มจริง (`code`)
    จึงใช้ได้กับคีย์บอร์ดไทย; ไม่แย่ง Esc, Shift+Tab, Ctrl+C/D/R/L/K/P ฯลฯ ที่ agent ใน terminal ใช้
    Ctrl+Shift+P = palette กระโดดไปแท็บ/โปรเจกต์/คำสั่ง, Ctrl+Shift+/ = รายการคีย์ลัดทั้งหมด
    (Ctrl+P/Ctrl+K เดิมของแชท Alisa ทำงานเฉพาะตอนอยู่แท็บ Alisa)
  - **งานเดียวหลาย agent** (fan-out): ใน New agent เลือก "Also run it with" ได้หลายตัว แต่ละตัวได้ worktree
    + branch ของตัวเอง ชื่อ "งาน · ชื่อ agent" เพื่อเทียบผลแล้ว merge อันที่ดีที่สุด; ตัวที่เพิ่มเปิดด้วยตัวเลือกที่ปลอดภัยที่จำไว้เท่านั้น
  - **ลากไฟล์จาก File Explorer มาวางบน terminal**: path (ครอบ quote ถ้ามีช่องว่าง) ถูกพิมพ์ลงไปแต่ไม่กด Enter
    (`desktop-window.ts`, Tauri `onDragDropEvent`) · **taskbar กระพริบ** เมื่อ agent รอคำตอบ (กระพริบจนกลับมาที่แอป)
    หรือทำเสร็จ (กระพริบ 3 ครั้งแล้วค้างสีไว้) ตอนแอปอยู่เบื้องหลัง: `flash_taskbar` ใน `src-tauri/src/lib.rs` เรียก
    `FlashWindowEx` เองบน Windows เพราะ `request_user_attention` ของ tao ไม่กระพริบเมื่อแอปอื่นอยู่หน้า;
    ส่วนเว็บใช้ focus ของหน้าต่างจาก Tauri (`appFocused`) แทน `document.hasFocus()` ซึ่ง WebView2 ตอบ true ตลอด

## 7. สิ่งที่ยังไม่ได้ทำ (นอกขอบเขตรอบนี้)

- **ผลของ agent tab ใน dashboard** — run ของ Orchestrator ยังใช้ external CLI แบบ
  non-interactive (piped stdio) เพื่อเก็บ output; ส่วน TUI แบบ interactive เปิดได้แล้วใน
  agent tab ของ worktree (PTY จริง ดู `docs/RUST-MIGRATION.md` ข้อ 5) แต่ผลในแท็บนั้นยังไม่ถูกนับเป็น run
- **Mobile companion / push notification ไปมือถือ, bot (Slack/Discord), cloud VM** — เป็นงานคนละส่วนที่ยังไม่ได้วางแผน
- **Linear, design mode / browser ในแอป, computer use** — ยังไม่มี (Orca มี); GitHub ใช้ผ่าน `gh` ของผู้ใช้
  (สถานะ PR, checks, สร้าง PR) ยังไม่มี Auto-fix ที่เฝ้า CI เอง ต้องกด "Ask … to fix" เอง
- **ลากปรับขนาดจอ terminal** — layout มีแบบตายตัว (1/2/3 เคียงกัน, 2×2) ยังลากเส้นแบ่งเองไม่ได้

## 8. ข้อจำกัดที่รู้อยู่

- merge เลือกได้สามแบบ: merge commit (`--no-ff`), squash (commit เดียว) และ rebase (replay ใน worktree แล้ว
  fast-forward branch หลัก) — rebase ต้องให้ worktree ไม่มีงานค้าง
- ก่อน merge ระบบเช็ก conflict ด้วย `git merge-tree --write-tree` (ต้องใช้ git 2.38 ขึ้นไป) โดยไม่แตะ checkout ไหนเลย
  ถ้าจะชนก็ปฏิเสธทันที และถ้าชนระหว่าง merge จริงก็ `merge --abort` / `reset --merge` / `rebase --abort` ให้เอง
  workspace หลักจึงไม่ค้างกลาง merge อีกต่อไป
- conflict แก้ใน worktree: กด **Update from main** (`git merge <main>` ใน worktree) แล้วให้ agent หรือคุณแก้ marker
  แล้ว commit หรือกด **Abort update** — ปุ่ม "Ask … to resolve" ส่งรายชื่อไฟล์ที่ชนเข้า agent terminal ของ worktree
- จำกัด 24 worktree ที่ track พร้อมกัน และ default 4 agent slot
- ไฟล์ที่คัดลอกเข้า worktree เป็นสำเนา: แก้ `.env` ใน project หลังสร้าง worktree แล้ว worktree เดิมจะไม่เปลี่ยนตาม
- agent ที่เริ่มด้วยงานของ worktree ได้เฉพาะตัวที่รับ prompt ทาง argv (claude, codex); ตัวอื่นเปิดได้แต่ต้องวางงานเอง
  บน Windows `"` ในงานถูกแทนด้วย `'` (PowerShell 5.1 ส่ง `"` ให้โปรแกรมเพี้ยน) ส่วน `'` และ ‘ ’ ถูก escape
  และงานที่มี `& | < > ^ %` จะถูกปฏิเสธพร้อมข้อความชัดเจน เพราะ agent ที่ติดตั้งผ่าน npm เป็น `.cmd`
  ซึ่ง cmd.exe อ่าน argument ซ้ำ (งานคำเดียวไม่ถูกครอบด้วย quote เลย) — เปิด agent แบบไม่ใส่งานแล้ววางเอง
- บน Windows ถ้า prompt มี `%`, `!` หรือขึ้นบรรทัดใหม่ agent ที่รับ prompt ผ่าน argv
  จะถูกปฏิเสธอย่างชัดเจน (agent ที่รับผ่าน stdin เช่น OpenCode / Claude Code / Codex ไม่มีปัญหา)
- ยังไม่ได้ตรวจ UI ด้วย visual regression test

## 6. HTTP API

| Route | Method | รายละเอียด |
| --- | --- | --- |
| `/api/worktrees` | GET | repo info + รายการ worktree + runs ที่กำลังรัน + capacity |
| `/api/worktrees` | POST | สร้าง worktree (`title`, `prompt`, `baseRef`, `engine`, `cliAgentId`) |
| `/api/worktrees/diff?id=` | GET | diff ต่อไฟล์เทียบ base ref (รวม untracked) |
| `/api/worktrees/commit` | POST | commit ภายใน worktree |
| `/api/worktrees/merge` | POST | merge branch กลับเข้า workspace หลัก (`strategy`: `merge` / `squash` / `rebase`; ปฏิเสธถ้าหลักมีงานค้างหรือจะชน) |
| `/api/worktrees/merge-preview?id=` | GET | จะ merge ได้สะอาดไหม, ไฟล์ที่ชน, ahead/behind, สถานะ workspace หลักและ worktree |
| `/api/worktrees/update` | POST | ดึง commit ใหม่ของ branch หลักเข้า worktree (`abort: true` ยกเลิกเมื่อชน) |
| `/api/worktrees/remove` | POST | ลบ worktree (ลบ branch ได้) |
| `/api/worktrees/pr?id=[&fresh=1]` | GET | สถานะ PR ของ branch + checks (cache 20 วินาที) + `fixPrompt` เมื่อ check fail |
| `/api/worktrees/pr-draft?id=` | GET | title/body ร่างจาก commit ที่ยังไม่อยู่ใน base |
| `/api/worktrees/pr` | POST | push branch แล้ว `gh pr create` (`title`, `body`, `draft`) |
| `/api/checkout/file?worktreeId=&path=` | GET | อ่านไฟล์ (text พร้อม hash / image / binary / too-large) จาก main หรือ worktree |
| `/api/checkout/file` | POST | บันทึกไฟล์ที่มีอยู่แล้ว (`baseHash` ไม่ตรง → 409 `conflict`) |
| `/api/checkout/image?worktreeId=&path=` | GET | ไบต์ของรูป (nosniff, CSP `default-src 'none'`) |
| `/api/checkout/search?worktreeId=&q=` | GET | ค้นเนื้อหาไฟล์ (`git grep -F`, ≤300 ผล) |
| `/api/open-url` | POST | เปิดลิงก์ https ใน browser ของเครื่อง |
| `/api/worktrees/annotations?id=` | GET | คอมเมนต์บน diff + prompt สำหรับส่งกลับ agent |
| `/api/worktrees/annotate` | POST | เพิ่ม/แก้/ลบ annotation |
| `/api/cli-agents` | GET | ตรวจว่ามี CLI agent ตัวไหนติดตั้งไว้บ้าง |

WebSocket รองรับเพิ่ม: `orchestrator_snapshot`, `orchestrator_run_started`,
`orchestrator_run_updated`, `orchestrator_run_finished`, `cli_agent_output`
และ `start_task` รับ `worktreeId` / `engine` / `cliAgentId` / `cliModel`