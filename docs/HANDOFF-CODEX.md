# Hand-off: OmniRoute ใหม่ + ปลั๊กอินติดตั้งมาพร้อมแอป (2026-12-15)

เอกสารนี้สรุปงานที่ทำไปแล้วใน working tree (ยัง **ไม่ได้ commit** อะไรเลย) เพื่อให้ Codex หรือ agent อื่นทำต่อได้
อ่าน `CLAUDE.md` ก่อน: คำสั่ง build/test, สถาปัตยกรรม 4 ชั้น และกฎ Rust ⇄ Bun อยู่ในนั้น

## สิ่งที่ผู้ใช้ขอ

1. ระบบเชื่อม OmniRoute ที่ดีขึ้น (ผู้ใช้เลือกครบ 4 ข้อ):
   - หา OmniRoute บนเครื่องเอง (พอร์ต 20128), ใส่ key ครั้งเดียว, ปุ่ม Test บอกชัดว่า URL / key / model ผิด
   - เลือกโมเดลตามงาน: กลุ่ม coding / reasoning / fast / free, ค้นหาได้, สลับกลางแชตได้
   - สลับโมเดลเองเมื่อโมเดลล่ม (quota, rate-limit, provider error) และแสดงให้เห็น
   - Claude Code, Codex, OpenCode ที่ Alisa เปิดใช้ OmniRoute ชุดเดียวกัน (เฉพาะ process ที่ Alisa เปิด)
2. ติดตั้ง Superpowers, Caveman, Ponytail มาพร้อมแอปและเปิดตลอด เป็นปลั๊กอินเต็ม **รวม hooks** ทุกโปรเจกต์
   (ผู้ใช้ยอมรับแล้วว่า hooks เขียนไฟล์ใน `~/.claude`, `~/.config/ponytail`, `%APPDATA%\caveman` และต้องมี Node, Caveman ต้องมี Git Bash)

## สถานะ

- `cargo test -p alisa-core`: ผ่านทั้งหมด (ไม่มีการแก้ Rust หลังจากนั้น)
- `bunx tsc --noEmit`: ผ่าน
- `bun test`: **201 pass, 0 fail** (31 ไฟล์)
- `bun run build`: ผ่าน (มีแค่คำเตือนขนาด chunk)
- ทดสอบในแอปจริง (สำเนาทดสอบ + config แยก + mock OmniRoute ที่ 127.0.0.1:20128 + fake claude/codex/opencode) ผ่านทุกข้อ:
  - Find it เจอ server ผ่าน `localhost` (IPv4-only) และบอกว่า "running · needs your key"
  - key ผิด → 401 แยกชัด, key ถูก → Endpoint / API key / Model เขียวครบ, รายการโมเดลแบ่งกลุ่ม
  - ปุ่ม "Turn on" (ส่ง agent ทั้งหมดผ่าน OmniRoute) กดไม่ได้จนกว่า Test ผ่านและบันทึกแล้ว
  - `.alisa-bridge.json` ไม่มี key
  - Claude Code ได้ `--plugin-dir` 3 ตัว และวิ่งผ่าน bridge ไปถึง mock ได้คำตอบ
  - Codex ได้ `-c model_provider=alisa …`, OpenCode ได้ `OPENCODE_CONFIG_CONTENT` (`alisa/auto/best-coding`), ทั้งคู่ได้ `OMNIROUTE_API_KEY` ใน env ของตัวเองเท่านั้น
  - ทำให้ `auto/best-coding` ตอบ 429 → แชตลอง 2 ครั้งแล้วสลับไป `openai/gpt-5-mini` แสดง "via openai/gpt-5-mini"; ข้อความถัดไปใช้ fallback ทันที (cooldown 5 นาที)
  - system prompt ของแชต Alisa มี "Always-on plugins" ครบ 3 ตัว
  - แท็บ Skills & plugins แสดง 3 ตัวในหมวด "Comes with Alisa · always on"
- **ยังไม่ได้ทดสอบ:** OmniRoute ตัวจริง, `claude`/`codex`/`opencode` ตัวจริง (ใช้ตัวปลอมเท่านั้น), hooks ของปลั๊กอินทำงานจริงใน Claude Code, macOS/Linux

## ไฟล์ที่เปลี่ยน (งานรอบนี้)

### Rust (`src-tauri/crates/alisa-core`)
- `plugins.rs`: `BundledPlugin`, `bundled()` (ปักไว้ที่ commit), `ensure_bundled`, `active_bundled`, `active_enabled`, cache digest; ตัว bundled ปิด/ลบไม่ได้
  - superpowers `522986dabe61efd8bee711a6ffe30df679cf6195` (always-on skill `skills/using-superpowers`)
  - caveman `c5fea1e0b4f1a619f1c92f0ca5faa78d746bff97` (`skills/caveman`)
  - ponytail `c01848810e995f356b91dfcf5d1d24fa8c5dda67` (`skills/ponytail`)
- `config.rs`: `AgentRouting {enabled, providerId, model, smallModel, claudeMode, claude, codex, opencode}`
- `routing.rs` (ใหม่): `Gateway`, `codex_args`, `opencode_config`; `KEY_VAR=OMNIROUTE_API_KEY`, `PROVIDER_ID=alisa`
- `service.rs`: `AgentsHandoff` ใน hand-off (ไม่มี key; `providerId` ว่างถ้า gateway ผิด), `install_bundled`
- `src-tauri/src/lib.rs`: คำสั่ง `plugins_install_bundled`, `agents_routing_get`, `agents_routing_save`; ติดตั้ง bundled ตอนเปิดแอป
- `tests/plugins_store.rs`: เทสต์ bundled

### Bun / TS
- `src/server/provider-check.ts` (ใหม่): `checkProvider` (รหัส `ok|bad_url|unreachable|auth|not_found|model_missing|model_failed|rate_limited|server_error` + steps), `detectOmniRoute`, `testTarget` (ไม่ส่ง key ที่บันทึกไว้ไปยัง URL อื่น), `migrateOmniRoutePreset` (10009 → 20128 เฉพาะ preset ที่ยังไม่แตะ)
- `src/server/index.ts`: `/api/provider/test` ใหม่, `GET /api/providers/detect`, `fallbackModels` (สูงสุด 6) ใน provider, ส่ง `alwaysOnRules`/`fallbackModels` ให้ Agent/Swarm/Super Agent, routing ของ codex/opencode ใน `executeCliTask`
- `src/server/integrations.ts`: plugins bundled + ของโปรเจกต์, `alwaysOnRules()`, `agentLaunch()`, `routedOpenCodeModel()`, digest cache (`pluginDigest` ต้องตรงกับ Rust `folder_digest` ทุกไบต์)
- `src/llm/client.ts`: fallback chain — สลับหลังล้ม 2 ครั้งติด (หรือทันทีถ้า model ไม่มี: 404 / 400 ที่พูดถึง model), auth error = จบ, cooldown 5 นาที, state ใช้ร่วมกันทั้ง process; `resetModelFallbacks()`
- `src/core/agent.ts`, `types.ts`, `context.ts`, `swarm.ts`, `super-agent.ts`: event `retry_attempt` มี `model`/`switchedTo`; หมวด "Always-on plugins" ใน system prompt
- `src/tools/skill-ops.ts`: ชื่อ skill สั้นจับคู่ `plugin:name` ได้ถ้ามีตัวเดียว
- UI: `src/web/components/ProviderEditor.tsx` (ใหม่), `src/web/model-groups.ts` (ใหม่), `PluginsPanel.tsx` (หมวด built-in), `AppV2.tsx` (เมนูโมเดลแบ่งกลุ่ม + แจ้งเมื่อสลับ), `core-api.ts`
- เทสต์: `tests/provider-check.test.ts`, `tests/model-fallback.test.ts` (ใหม่), เพิ่มใน `integrations.test.ts`, `providers.test.ts`

## กฎที่ห้ามทำลาย

- Routing ของ Claude Code / Codex / OpenCode: เฉพาะ process ที่ Alisa เปิด ห้ามเขียน `~/.claude/settings.json`, `.claude/settings*.json` ของโปรเจกต์, `~/.codex/config.toml`, opencode config, `setx`, registry, shell profile; ห้ามตั้ง `CLAUDE_CONFIG_DIR`
- Key: ใส่ใน env ของ child เท่านั้น ห้ามอยู่บน command line, banner, log หรือ `.alisa-bridge.json`
- Agent routing ปิดเป็นค่าเริ่มต้น เปิดได้หลัง Test ผ่านเท่านั้น
- ปลั๊กอิน: ห้ามใช้ `claude plugin install`/`marketplace add` หรือเขียน `.claude/skills`; ใช้ `ALISA_CONFIG_DIR/plugins` + `--plugin-dir` เท่านั้น; ปลั๊กอินที่รันโค้ดต้องผูกกับ digest ที่อนุมัติ (bundled 3 ตัวผู้ใช้อนุมัติแล้ว)
- เทสต์ใช้ git fixture ในเครื่องและ mock เท่านั้น ห้ามรัน `claude` ตัวจริง, ห้ามกด Install agent ตัวจริง, ห้าม push / สร้าง PR จริง
- ห้าม commit ถ้าผู้ใช้ไม่ได้สั่ง
- แก้ไฟล์ใน `src-tauri` จะทำให้ dev app ของผู้ใช้ restart

## สิ่งที่เหลือ

1. อัปเดต `CLAUDE.md` หัวข้อ Skills & plugins: 3 ตัว bundled เปิดตลอดพร้อม hooks (ผู้ใช้เลือก 2026-12-15), agent routing (`routing.rs`, `agentLaunch`), `provider-check.ts`, model fallback ใน `client.ts`
2. อัปเดต `docs/CODEX-OMNIROUTE.md`: พอร์ต 20128, routing ของ Codex (`-c`, `wire_api=responses`, `env_key=OMNIROUTE_API_KEY`) และ OpenCode (`OPENCODE_CONFIG_CONTENT`, โมเดล `alisa/<model>`), fallback
3. (ทางเลือก) ทดสอบกับ OmniRoute ตัวจริง: `npx omniroute` → dashboard → API Manager สร้าง key → Settings → Providers → OmniRoute → Find it → วาง key → Test → Save & use → Turn on
4. หมายเหตุสำหรับผู้ใช้: hook ของ Caveman/Ponytail จะบอก Claude ให้ "เสนอตั้ง status line" ซึ่งจะเขียน `~/.claude/settings.json` แบบ global — ให้ปฏิเสธ ถ้าอยากให้ `claude` ที่เปิดเองไม่เปลี่ยน
5. fallback อัตโนมัติมีเฉพาะแชตของ Alisa; agent ที่ route ผ่าน OmniRoute ให้ใช้ combo `auto/*` ของ OmniRoute เองในการสลับ

## ที่มา

- github.com/obra/superpowers · github.com/JuliusBrussee/caveman · github.com/DietrichGebert/ponytail
- github.com/diegosouzapw/OmniRoute (docs/guides/CLI-INTEGRATIONS.md, docs/reference/CLI-TOOLS.md)
- opencode.ai/docs/config · github.com/openai/codex (config_override.rs) · developers.openai.com/codex/config-advanced
