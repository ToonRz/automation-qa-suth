# Court Booking Bot — `susport.sc.su.ac.th`

Playwright E2E automation สำหรับจองสนามแบดมินตันบน `https://susport.sc.su.ac.th/login.php`
รัน **accounts หลาย user พร้อมกัน (parallel)** ทุกครั้งที่ถึงเวลา **12:00:00 น. ตรง** ของวันที่กดรัน

- **Local CLI** — รัน 9 accounts ของ owner ตรงเวลาเที่ยง (config จาก `config/accounts.json`)
- **Telegram bot** — multi-user (1 owner + N friends); แต่ละคนมี accounts ของตัวเอง, เปิด cron ให้จองอัตโนมัติหรือส่ง `/book` รายรอบ

> Source of truth: [`requirements.md`](./requirements.md) — ทุกอย่างในโปรเจกต์นี้อ้างอิงจาก spec นั้น
> Project rules for Claude: [`CLAUDE.md`](./CLAUDE.md)

---

## 1. Prerequisites

- **Node.js 18+** (tested on 22.14.0)
- **Google Chrome** (ใช้ channel `chrome` ของ Playwright — ต้องมี `Google Chrome.app` บน macOS)
- **macOS** สำหรับ `launchd` auto-respawn (ดู §11) — Linux ต้องใช้ systemd หรือรันด้วย tmux เอง
- npm 10+

---

## 2. Setup

```bash
# 1. Install dependencies
npm install

# 2. ติดตั้ง Google Chrome (ถ้ายังไม่มี)
brew install --cask google-chrome   # macOS
# Linux: ดู https://www.google.com/chrome/

# 3. ตั้ง .env (ดู .env.example)
cp .env.example .env
# แก้ .env ใส่ TELEGRAM_BOT_TOKEN (จาก @BotFather) + TZ=Asia/Bangkok

# 4. สร้าง config/users.json สำหรับ Telegram bot
cp config/users.example.json config/users.json
# แก้ config/users.json ใส่ chat_id/telegram_id ของคุณ + credentials จริง

# 5. สร้าง config/accounts.json (bot ใช้ COURT_PRIORITY จากไฟล์นี้ด้วย)
cp config/accounts.example.json config/accounts.json
# ใส่ลำดับสนามจริง; CLI ใช้ accounts ในไฟล์นี้ ส่วน bot ใช้ accounts ใน users.json
```

> ไม่ต้องรัน `npx playwright install chromium` — เราใช้ system Chrome ผ่าน `channel: 'chrome'`
> คำสั่ง cp ด้านบนสำหรับเครื่องใหม่ที่ยังไม่มีไฟล์เท่านั้น เครื่องเดิมให้อ่าน [คู่มือปรับ config](config/README.md)
> ก่อนแก้ โดยเก็บค่าจริงไว้และไม่คัดลอก example ทับ config เดิม

---

## 3. Configuration

### 3.1 Accounts และลำดับสนาม — `config/accounts.json`

ดูโครงสร้างที่ [config/accounts.example.json](config/accounts.example.json)
`COURT_PRIORITY` ใช้ร่วมกันทั้ง bot และ CLI; `accounts` ในไฟล์นี้ใช้เฉพาะ CLI

### 3.2 Telegram bot — `config/users.json`

ดูโครงสร้างที่ [config/users.example.json](config/users.example.json)
บัญชีของ bot อยู่ใน `users[].accounts`; มี owner หนึ่งคนและ friend ได้หลายคน
ตัวอย่างตั้ง `cron_enabled: false` เพื่อความชัดเจนว่าไม่พร้อมจองจริง ต้องเลือกค่าตอนตั้งเครื่องใหม่
เครื่องเดิมเก็บค่าเดิมไว้ รวมถึงการไม่มี field ซึ่งหมายถึงเปิด cron

รายการ config ครบทุกไฟล์, optional fields และขั้นตอน migration สำหรับ agent อยู่ใน
[config/README.md](config/README.md) รวม runtime cache/state ที่ควรให้ระบบสร้างเอง

### 3.3 Court Priority — slot-first, court-priority-second

ทุก account ลองตามลำดับนี้ (ดู requirements §3.4):

| Step | Try |
|------|-----|
| 1 | `(COURTS[0], slot ของฉัน)` — เช่น `(แบดมินตัน2, 17:30_18:30)` |
| 2 | `(COURTS[1], slot ของฉัน)` — เช่น `(แบดมินตัน1, 17:30_18:30)` |
| 3 | Safety net — `(สนามอื่นๆ ที่เหลือ, slot ของฉัน)` ตามลำดับ dropdown |
| 4 | FAIL — `slot {slot} ไม่ว่างในทุกสนาม` |

**สำคัญ:** ภายในสนามเดียว **ลอง slot ของตัวเองเท่านั้น** — ไม่มี per-court slot fallback

COURT_PRIORITY lives ที่ top-level ของ `config/accounts.json` (config-driven, ไม่ hardcode)

---

## 4. How to Run — Local CLI

### 4.1 Scheduled (production mode)

```bash
npm start
```

- กด**ก่อนเที่ยง** → นับถอยหลัง real-time แล้วปล่อย contexts พร้อมกันที่ **12:00:00.000 ตรง** (SC-04)
- กด**หลังเที่ยง** → รอจนถึง 12:00:00 ของ**วันถัดไป**อัตโนมัติ

### 4.2 Run now (skip the wait)

```bash
npm run now
```

### 4.3 Dry-run (no slot consumed)

```bash
npm run dry-run
```

ผ่าน login + court/slot select ครบทุก account **โดยไม่กดปุ่ม "จอง"**

### 4.4 Single-account debug

```bash
npm run account -- <username>
```

### 4.5 Re-discover slots (ถ้าเว็บเปลี่ยน UI)

```bash
npm run discover
npm run discover -- --account=1
```

Output: `screenshots/discover-*.png` + `reports/slots-discovered.json`

---

## 5. How to Run — Telegram Bot

```bash
npm run bot
```

Bot start → register handlers → listen ผ่าน long polling

ใน Telegram คุยกับบอท:

| Command | ใครใช้ได้ | ทำอะไร |
|---------|-----------|--------|
| `/start` | ทุกคน | ลงทะเบียนเริ่มต้น + ดูสถานะ |
| `/help` | ทุกคน | รายการคำสั่งทั้งหมด |
| `/book` | ทุกคน | จองทันที (ข้ามรอบเที่ยง) |
| `/cancel` | ทุกคน | ยกเลิกการจองที่กำลังจะรัน |
| `/status` | ทุกคน | ดูสถานะ cron + ผลล่าสุด |
| `/cron on` | ทุกคน | เปิดจองอัตโนมัติ 12:00 ทุกวัน |
| `/cron off` | ทุกคน | ปิดจองอัตโนมัติ (ข้ามรอบเที่ยง) |
| `/cron status` | ทุกคน | ดูสถานะ cron |
| `/user` | owner | ดูรายการ user ทั้งหมด |
| `/add` | owner | wizard เพิ่ม account ใหม่ให้ user |
| `/useredit` | owner | wizard แก้ court/slot ของ account |

### 5.1 Deep prewarm (T-5min)

ตั้ง `DEEP_PREWARM=1` ใน `.env` → บอทจะ login + select court/slot ไว้ตอน **11:55** (5 นาทีก่อนเที่ยง) แล้ว submit ตอนเที่ยงพร้อมกันทั้งหมด

รอบเที่ยงใช้ local OS clock ที่ `12:00:00.000` โดยตรง และ fast-confirm จะไม่ query/re-select ก่อน submit

ถ้า invariant check พบว่า **slot ของบาง account ถูกจองครบทุกสนาม** (priority + safety net) → ABORT:
- console: `⛔ DEEP PREWARM ABORTED (T-5min) — N account(s) ไม่มีสนามว่าง`
- Telegram DM ส่งหา owner (best-effort; ถ้า fail จะ log error ไม่ทิ้งรอบ)
- account ที่ stuck ถูก mark `failed` → dispatch เปลี่ยนเป็น standard mode ตอนเที่ยง

ค่าเริ่มต้น (`DEEP_PREWARM=0`) → ใช้ light prewarm ตอน T-30s แทน (proven baseline)

---

## 6. CLI Flags

| Flag | Effect |
|------|--------|
| `--now` | ข้าม scheduler wait; ยิงทันที |
| `--tomorrow` | บังคับ target = 12:00 ของวันถัดไป |
| `--dry-run` | ข้ามการกด submit (ไม่กิน slot) |
| `--account=USERNAME` | รันแค่ account นี้ (ข้าม scheduler) |

Compose: `npm start -- --dry-run` (รอเที่ยง → dry-run)

---

## 7. Output

ทุกครั้งที่รัน:

- **`screenshots/{username}.png`** — full-page screenshot ปลายทางของทุก account (PASS และ FAIL)
- **`reports/run-{timestamp}.json`** — combined report
- **Telegram DM** — สรุปผลส่งหา user ที่เกี่ยวข้อง (owner เห็นทุกคน, friend เห็นแค่ตัวเอง)

### Per-account result

```json
{
  "username": "650910088",
  "triggered_at": "2026-07-07T12:00:00.123Z",
  "court_attempted": "แบดมินตัน2",
  "court_booked": "แบดมินตัน2",
  "slot": "17:30_18:30",
  "status": "PASS",
  "fail_reason": null,
  "screenshot": "/path/to/screenshots/650910088.png",
  "duration_ms": 4321
}
```

### Combined run summary

```json
{
  "started_at": "2026-07-07T12:00:00.000Z",
  "finished_at": "2026-07-07T12:00:11.500Z",
  "total_ms": 11500,
  "counts": { "PASS": 7, "FAIL": 1, "ERROR": 0, "DRY-RUN": 0 },
  "accounts": [ /* 9 per-account results */ ]
}
```

---

## 8. Project Structure

```
.
├── config/
│   ├── accounts.json              ← สำหรับ local CLI: COURT_PRIORITY + accounts (no court field)
│   └── users.json                 ← สำหรับ Telegram bot: users[] (owner + friends) + accounts
├── src/
│   ├── scheduler.ts               ← waitUntilNoonThenRun + CLI flags
│   ├── runner.ts                  ← Promise.all() parallel release
│   ├── bookingFlow.ts             ← per-account: login → court → slot → submit
│   ├── discoverSlots.ts           ← one-off slot discovery (debug aid)
│   ├── localClock.ts              ← local 12:00:00.000 wait (SC-01/SC-04)
│   └── server/
│       ├── bot.ts                 ← Telegraf bot: handlers + wizards + cron
│       ├── bookingEngine.ts       ← runWithDeepPrewarm / runWithPrewarm / runStandard
│       ├── userStore.ts           ← load/save/reload config/users.json + helpers
│       ├── configLoader.ts        ← load config/accounts.json + COURT_PRIORITY export
│       ├── telegramSend.ts        ← fetch wrapper for Telegram API (15s timeout)
│       ├── sendDryRunMessages.ts  ← dry-run DM builder
│       ├── testPrewarmNotice.ts   ← one-off test: prewarm DM message format
│       ├── testResultsNotices.ts  ← one-off test: results DM message format
│       ├── testWizardHelpers.ts   ← one-off test: /add + /useredit wizard wiring
│       └── testFastConfirm.ts     ← regression: local tick + click-only deep prewarm
├── reports/                       ← auto-generated, gitignored
├── screenshots/                   ← auto-generated, gitignored
├── bot.stdout.log / bot.stderr.log ← launchd-managed logs
├── package.json
├── tsconfig.json
├── requirements.md                ← source of truth
├── CLAUDE.md                      ← project rules for Claude Code
└── README.md                      ← this file
```

---

## 9. Hard Rules (from requirements)

อย่าละเมิด:

1. **12:00:00 trigger ตรงเป๊ะ ไม่มี tolerance** (SC-04)
2. **BrowserContext แยกกันทุก account** — `browser.newContext({ storageState: undefined })` (BR-01/02/03)
3. **`context.close()` ทุก exit path** — ทั้ง PASS และ FAIL (BR-04)
4. **Parallel release** — ทุก context เริ่มใน tick เดียวผ่าน `Promise.all` (SC-05)
5. **Screenshot ทุก account** ทั้ง PASS และ FAIL
6. **Court priority = slot-first** — ทุก account ใช้ slot ของตัวเองเท่านั้น, ไม่มี per-court slot fallback (§3.4)
7. **COURT_PRIORITY lives in config** — top-level ของ `config/accounts.json`, ไม่ hardcode ใน code
8. **Deep prewarm abort → DM owner** — ถ้า invariant fail ที่ T-5min ต้องส่ง alert
9. **อย่า fabricate slot times** — ถ้ายังไม่รู้ ให้รัน `npm run discover` ก่อน

---

## 10. Auto-Respawn (launchd)

Production: บอทรันผ่าน launchd ที่ `~/Library/LaunchAgents/com.toon.court-booking-bot.plist`:

```bash
# โหลด plist (ครั้งแรก)
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.toon.court-booking-bot.plist

# เช็คสถานะ
launchctl print gui/$UID/com.toon.court-booking-bot

# Restart ทันที (เช่น หลังแก้ code แล้วต้องการให้บอทรันบน code ชุดใหม่)
launchctl kickstart -k gui/$UID/com.toon.court-booking-bot

# ดู logs
tail -f /Users/narawich/Documents/GitHub/automation-qa-suth/bot.stdout.log
```

**Alias ที่แนะนำ** (ใส่ใน `~/.zshrc`):

```bash
alias rb='launchctl kickstart -k gui/$UID/com.toon.court-booking-bot'
alias bot-logs='tail -f /Users/narawich/Documents/GitHub/automation-qa-suth/bot.stdout.log'
```

หลังแก้ code → `rb` (kickstart -k ฆ่า process เก่า + spawn ใหม่ทันที)

---

## 10.1 อัปเดตอัตโนมัติจาก GitHub Release (macOS)

ติดตั้งครั้งเดียวบน **แต่ละเครื่อง** หลังนำโค้ดชุดนี้ไปไว้ใน clone แล้ว:

```bash
cd ~/Documents/GitHub/automation-qa-suth
git pull --ff-only origin main
npm run update:install
npm run update:check
```

เปลี่ยน path ใน `cd` ให้ตรงกับ clone ของเครื่องนั้น คำสั่งนี้ใช้กับเครื่องที่ติดตั้งโปรเจคและ Node ไว้แล้ว
ถ้า Git แจ้งว่า local changes ชนกัน ให้เก็บงานก่อนแล้วลองใหม่ ไม่ต้องลบ `.env` หรือ config
ผลจาก `update:check` ควรเป็น `Latest published release: v0.2.0` (หรือ release ใหม่กว่า)
ดูเวอร์ชันที่เผยแพร่ได้ที่ [Latest release](https://github.com/ToonRz/automation-qa-suth/releases/latest)

`setup-new-machine.sh` ติดตั้ง updater ให้ด้วย เครื่องเดิมต้องรันคำสั่งด้านบนเองหนึ่งครั้ง
ตัว checker เป็น launchd agent `com.toon.court-booking-updater` แยกจาก bot ใช้ Node path ของเครื่องตอนติดตั้ง
ตรวจทุกชั่วโมงและตอนโหลด agent แต่ทำงานกับ release เฉพาะ **01:00–05:59 น. Asia/Bangkok**;
นอกช่วงนี้จะเลื่อนโดยไม่เรียก GitHub. `update:check` ตรวจ release ได้ทุกเวลาและไม่สลับโค้ด
เครื่องต้องเปิดและ user ต้อง login อยู่; หากหลับข้ามช่วงนี้จะรอช่วงปลอดภัยวันถัดไป

เมื่อมี release ใหม่ ตัวอัปเดตจะ fetch tag, เตรียม source และ `npm ci` ในโฟลเดอร์ชั่วคราว แล้วตรวจ TypeScript
ก่อนหยุด bot เพื่อสลับ source/dependencies และเริ่มใหม่ เครื่องสำรองที่ bot หยุดอยู่จะยังหยุดอยู่
ไม่แก้ `.env`, `config/users.json`, `config/accounts.json`, run-state, reports หรือ screenshots;
`config/court-ids.json` เก็บ cache ของเครื่องเดิม แม้ไฟล์นี้มีการแก้ระหว่างใช้งาน
ถ้ามี source อื่นแก้ค้างหรือ untracked files จะข้ามการอัปเดต ให้ commit/stash งานนั้นเองก่อน
หากติดตั้ง dependency / typecheck ไม่ผ่าน จะยังใช้ runtime เดิม; หากสลับหรือสั่ง launchd เริ่มไม่สำเร็จจะพยายาม rollback
การเริ่มผ่าน launchd สำเร็จไม่ได้ตรวจสุขภาพ Telegram หรือรับประกันว่า process ใหม่จะไม่ crash ภายหลัง

**ตรวจเวอร์ชัน** ใช้ `cat VERSION` ที่ root ของโปรเจกต์ตั้งแต่ v0.3.2 เป็นต้นไป
ไฟล์นี้มากับโค้ดทุกเครื่อง รวมถึงเครื่องสำรอง เมื่อย้อนกลับ Git จะคืนไฟล์ตาม commit เดิม
รุ่นก่อน v0.3.2 ไม่มีไฟล์นี้ ให้ดูเลขจาก `package.json` แทน

**สร้าง release ให้เครื่องอื่นตาม** หลังทดสอบและ commit โค้ดแล้ว ใช้ `npm version patch`
(หรือ `minor` / `major`) เพื่อสร้าง commit และ tag พร้อมอัปเดต `VERSION`, `package.json` และ `package-lock.json`
จากนั้น push branch และ tag เช่น `git push --atomic origin main v1.0.0`
และ Publish release ใน [GitHub Releases](https://github.com/ToonRz/automation-qa-suth/releases/new)
โดยตั้งเป็น Latest release. ใช้ tag `vMAJOR.MINOR.PATCH`, ไม่เลือก prerelease/draft
ตาม [GitHub API](https://docs.github.com/en/rest/releases/releases#get-the-latest-release) tag อย่างเดียวที่ยังไม่ publish release จะไม่ถูกเลือก
release ต้องมี `package-lock.json` และ commit ต้องต่อจาก HEAD ของเครื่องปลายทาง; updater จะไม่ downgrade หรือทับ local commits
หลังอัปเดต clone จะอยู่แบบ detached HEAD ที่ release commit — เครื่องพัฒนาที่จะทำงานต่อให้หยุด updater ก่อนแล้วค่อย switch branch

Private repo ต้องมีสิทธิ์อ่านทั้ง Git และ GitHub Releases API ใน session ที่ไม่ต้องตอบ prompt
ตัว updater ใช้ `GITHUB_TOKEN` / `GH_TOKEN` จาก environment ของ launchd หรือ HTTPS credential helper ของ Git (เช่น macOS Keychain)
หากใช้ GitHub CLI อยู่แล้ว ใช้ `gh auth setup-git` เพื่อให้ Git credential helper ใช้บัญชีที่ login ไว้ได้
SSH key อย่างเดียวไม่ยืนยันตัวตนให้ Releases API; `404` อาจหมายถึงไม่มี published release หรือไม่มีสิทธิ์อ่าน
ไม่ต้องใส่ GitHub token ลง source หรือ bot config

ตรวจสถานะและปิด updater:

```bash
launchctl print gui/$UID/com.toon.court-booking-updater
tail -50 updater.log
launchctl bootout gui/$UID/com.toon.court-booking-updater
```

ตัว checker จะรับโค้ดใหม่ตาม release หลัง activation สำเร็จด้วย
เมื่อเปลี่ยน Node path ให้รัน `npm run update:install` อีกครั้ง
เปิดใหม่ด้วยคำสั่งเดียวกัน; ต้องการปิดถาวรให้ลบ
`~/Library/LaunchAgents/com.toon.court-booking-updater.plist` หลัง bootout

**Recovery**: หากเครื่องดับ/process ถูก kill กลาง update จะมี `.git/court-auto-update.lock`
ตัว updater จะไม่ทำงานซ้อนจนกว่าจะตรวจสอบและลบ lock เอง
ให้ bootout updater ก่อน ตรวจ `git status`, `git reflog` และ `updater.log`
หากมีโฟลเดอร์ `.court-release-*` ข้าง repo ให้เก็บไว้ก่อน โดย `previous-node_modules` คือ dependency เดิม
หยุด bot ก่อนคืน checkout/dependencies, เก็บ runtime cache ไว้, แล้วค่อย bootstrap bot อีกครั้งเมื่อพร้อม
เมื่อตรวจแล้วว่าไม่มี updater ค้างอยู่ ให้ใช้ `rmdir .git/court-auto-update.lock` แล้วติดตั้ง updater ใหม่
ไม่มีการใช้ `git reset --hard` / `git clean` หรือ stash งานของผู้ใช้โดยอัตโนมัติ

ทดสอบเฉพาะ updater: `npm run test:auto-update` — ใช้ Git repo ชั่วคราวและจำลอง GitHub/npm/launchd ไม่แตะบอทจริง

## ทดสอบประสิทธิภาพกับเว็บจำลอง

รันทีละชุดบนเครื่องที่ไม่มีงาน Chrome หนัก ๆ ซ้อนอยู่ แต่ละชุดใช้ Chrome จริงกับเว็บจำลองในเครื่อง
ไม่ส่ง Telegram และไม่จองสนามจริง การรันหลายชุดพร้อมกันทำให้เวลา POST และการเก็บภาพ 21 บัญชีรวมภาระของชุดอื่นด้วย

```bash
npm run test:perf
npm run test:perf -- closed
npm run test:perf -- matrix
```

สองชุดแรกวัดการจองหลังเว็บล้างรายการและกรณีมีสนามปิด ส่วน `matrix` ตรวจผล 7 สถานการณ์โดยไม่วัดความเร็ว
ค่า `postP95Ms` รวมการตรวจรายการเมื่อผล POST ไม่ชัดเจน และ `finalMs` วัดจากจบช่วงเฝ้าระวังจนบัญชีสุดท้ายได้ผลพร้อมภาพ
เวลารอ Chrome ปิดหลังได้ผลแล้วแยกจากสองค่านี้

## 11. Troubleshooting

| อาการ | สาเหตุ / แก้ |
|-------|--------------|
| Login ล้มเหลวทุก account | เช็ค password ใน `config/accounts.json` / `config/users.json` |
| `slot "..." ไม่ว่างในทุกสนาม` | ทุก court (priority + safety net) slot นั้นถูกจองหมดแล้ว — เลือก slot ใหม่ |
| Time dropdown ว่างเปล่า | AJAX ยังไม่ทำงาน หรือ slot ถูกจองหมดแล้ว |
| `submit result unclear` | ตรวจ screenshot — เว็บอาจ redirect ไป URL ที่เราไม่รู้จัก |
| All accounts fail พร้อมกัน | Network issue หรือ site ล่ม — เช็ค `https://susport.sc.su.ac.th/login.php` ใน browser |
| Chrome not found | ติดตั้ง Chrome หรือเปลี่ยน `bookingFlow.ts` เป็น chromium ล้วน + รัน `npx playwright install chromium` |
| Bot ไม่ตอบใน Telegram | เช็ค `TELEGRAM_BOT_TOKEN` ใน `.env` + `tail -f bot.stderr.log` |
| Bot จองแล้วไม่มี DM ส่งกลับ | `TELEGRAM_BOT_TOKEN` ผิด, network ตอนส่ง fail, หรือ user ยังไม่ได้ `/start` |
| launchd plist ไม่ respawn หลัง crash | เช็ค `KeepAlive` + `ThrottleInterval` ใน plist (≥10s) |
| Bot process ค้าง (manual `nohup`) | ฆ่า manual PID ก่อน แล้ว `launchctl bootstrap` ใหม่ |

---

## 12. Reset / Cleanup

```bash
# ลบ screenshots เก่า
rm -rf screenshots/*.png

# ลบ reports เก่า
rm -rf reports/run-*.json
```

> ไม่ลบ `reports/slots-discovered.json` — เก็บไว้เป็น reference ของ dropdown structure

---

## 13. Security

**ไฟล์ที่มี credentials จริง:**

| ไฟล์ | สถานะ |
|------|-------|
| `config/accounts.json` | ⚠️ อยู่ใน git — commit เฉพาะ placeholders |
| `config/users.json` | ⚠️ อยู่ใน git — commit เฉพาะ placeholders |
| `requirements.md` §2 | ⚠️ อยู่ใน git — พิจารณาลบ credentials ออกก่อน push |
| `.env` | ✅ gitignored (มี `TELEGRAM_BOT_TOKEN`) |
| `reports/run-*.json` | ✅ gitignored |
| `screenshots/*.png` | ✅ gitignored |
| `bot.stdout.log` | ✅ gitignored (อาจมี username ใน error context) |

**ก่อน push:**

1. เช็คว่า `accounts.json` / `users.json` ไม่มี credentials จริง — ใช้ placeholders หรือ gitignore
2. อย่า commit `reports/` หรือ `screenshots/` — มี username
3. ถ้า credentials รั่วไหล → เปลี่ยน password ทันทีที่ `susport.sc.su.ac.th`
4. ถ้า `TELEGRAM_BOT_TOKEN` รั่วไหล → revoke ผ่าน @BotFather → `/revoke`
