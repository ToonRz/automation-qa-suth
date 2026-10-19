# Config patterns and migration

ใช้คู่มือนี้เมื่ออัปเดตโค้ดบนเครื่องเดิม ตรวจ config เก่า หรือสั่ง agent อีกเครื่องปรับโครงสร้าง config
`requirements.md` เป็นสัญญาของพฤติกรรมระบบ ส่วน `.example` แสดงโครงสร้างเท่านั้น
ค่าตัวอย่างและ `COPY_EXISTING_*` ใช้รันจริงไม่ได้ ต้องรักษาค่าของเครื่องปลายทาง

## ไฟล์และโครงสร้าง

| ไฟล์จริง | ตัวอย่าง | หน้าที่ / ฟิลด์ |
|---|---|---|
| `.env` | [../.env.example](../.env.example) | token, timezone, paths, kill-switches |
| `config/accounts.json` | [accounts.example.json](accounts.example.json) | `COURT_PRIORITY: string[]` ไม่ว่าง; `accounts: Account[]` สำหรับ CLI; bot อ่านลำดับสนามจากไฟล์นี้ด้วย |
| `config/users.json` | [users.example.json](users.example.json) | `{ users: User[] }` บัญชีของ Telegram bot |
| `config/court-ids.json` | [court-ids.example.json](court-ids.example.json) | runtime cache: `{ "court label": "dropdown id" }`; ระบบเติมเองจากเว็บ |
| `config/run-state.json` | [run-state.example.json](run-state.example.json) | runtime state ของ watchdog; ระบบสร้างเอง |

`Account` ต้องมี `username`, `password`, `slot` เป็น string ที่ไม่ว่าง
เก็บ slot เดิมแบบ `HH:MM_HH:MM` และลำดับ accounts เดิม (ลำดับมีผลต่อการหมุนสนามของบัญชีที่ใช้ slot เดียวกัน)
`court?: string` เป็น legacy field ที่ยังเก็บไว้ได้ แต่ไม่ได้กำหนดสนามที่โค้ดใหม่เลือก

`User` ต้องมี `telegram_id`, `chat_id` เป็นตัวเลข, `display_name` เป็น string,
`role` เป็น `owner` หรือ `friend`, `accounts` เป็น array; bot ต้องมี owner หนึ่งคน
เก็บลำดับ users เดิมด้วย เพราะมีผลต่อลำดับบัญชีใน batch

ฟิลด์ optional ใน users:

- `cron_enabled?: boolean`: ไม่มี field = เปิด cron; เก็บการไม่มี field ไว้ตามเดิม
  ค่า `false` ใน example ปิดการจองเพื่อให้ตัวอย่างไม่พร้อมจองทันที ไม่ใช่ค่า default สำหรับ migration
- `pending_booking?: boolean`: เก็บค่าปัจจุบัน/การไม่มี field; ไม่เพิ่มการจองหรือเคลียร์คำขอเดิม
- `last_result?`: เก็บข้อมูลเดิมทั้ง object; bot เขียนเอง ไม่เติมประวัติจากตัวอย่าง
  โครงสร้างคือ `{ triggered_at: string, accounts: AccountResult[] }`;
  `AccountResult` มี `username`, `court`, `slot`, `status` (`PASS`/`FAIL`/`ERROR`/`DRY-RUN`),
  `fail_reason: string | null`, `court_booked: string | null`, `duration_ms: number`

`run-state.json` มีฟิลด์ optional `last_cron_fired_date`, `last_dispatch_date`, `missed_alert_date`
เป็นวันที่ `YYYY-MM-DD` ตาม Bangkok; example ว่างเพราะไม่ควรสร้างประวัติปลอม
เก็บไฟล์จริงเดิม; ถ้าไม่มีให้ระบบสร้างเอง อย่าคัดลอก `{}` ไปสร้างหรือรีเซ็ต state
เช่นเดียวกัน `court-ids.example.json` ว่างเพราะ dropdown id เปลี่ยนได้: เก็บ cache เดิม ไม่แทนด้วย example

## ขั้นตอนสำหรับ agent บนเครื่องปลายทาง

ถ้า clone เก่ายังไม่มีคู่มือนี้ ให้ fetch แล้วอ่านเอกสารจาก remote โดยยังไม่สลับ working tree:

```bash
git fetch origin
git show origin/main:config/README.md
```

1. **สำรวจโดยไม่แก้ไฟล์**: อ่าน `requirements.md`, คู่มือนี้, `.example` และ config จริงเฉพาะในเครื่อง
   ตรวจรูปแบบโดยไม่พิมพ์ token, password, username, chat id หรือเนื้อหาไฟล์ลับลงแชท/log
   จบขั้นนี้เมื่อทราบครบว่าไฟล์ใดมีอยู่, schema ใดขาด, bot/updater ทำงานอยู่หรือไม่ และใช้สนามรูปแบบใด
2. **สำรองและหยุดการเขียนพร้อมกัน**: ทำงานนอกช่วง 11:55–12:05 Asia/Bangkok และรอรอบจองที่ยังทำงานให้จบ
   บันทึกสถานะ bot/updater เดิม แล้วหยุด updater และหยุด bot ก่อนสำรอง/แก้ config
   เก็บ `.env` และ config ทั้งโฟลเดอร์ในโฟลเดอร์ส่วนตัวนอก repo ที่ permission `700`; ไฟล์ลับ `600`
   จบขั้นนี้เมื่อมีสำรองที่อ่านกลับได้ และไม่มี bot/updater เขียนหรือสลับโค้ดระหว่าง migration
3. **ตรวจกรณีสนามเก่า**:
   - ถ้ามี `COURT_PRIORITY` เดิม ให้เก็บค่าทุกตัวและลำดับเดิมทั้งหมด
   - ถ้ามีเพียง `court` ราย account หรือผู้ใช้ต้องการล็อกสนามราย account ให้หยุดและถามผู้ใช้
     ก่อนแก้ config หรือสลับโค้ด: โค้ดใหม่ใช้ priority กลาง, หมุนตาม slot และมี safety net
     การรวม `court` หลาย account เป็น priority กลางไม่รับประกันพฤติกรรมเดิม แม้ชื่อสนามเหมือนกัน
   - ถ้าขาด slot, credentials, owner/chat id หรือมีข้อมูลกำกวม ให้ถามเฉพาะข้อมูลที่ขาดผ่านช่องทางส่วนตัวบนเครื่องนั้น
     จบขั้นนี้เมื่อไม่มีการเดาค่าและทราบว่าพฤติกรรมเลือกสนามตรงกับที่ผู้ใช้ต้องการ
4. **ปรับเฉพาะโครงสร้างที่จำเป็น**: merge ฟิลด์ที่จำเป็นเข้าไฟล์จริงอย่างจำกัด ไม่คัดลอก example ทับไฟล์เดิม
   เก็บ token, credentials, account/user identity, จำนวนและลำดับ users/accounts, slot, COURT_PRIORITY,
   legacy court, cron flags, pending state, last_result, runtime files และ unknown fields ตามเดิม
   คง paths/kill-switches ใน `.env` ของเครื่องนั้น; ถ้า path ใช้ไม่ได้ให้รายงานก่อนแก้
   ถ้า config เข้ารูปแบบอยู่แล้วให้คงไฟล์เดิม ไม่เขียนใหม่เพียงเพื่อจัด format
   จบขั้นนี้เมื่อ JSON parse ได้และฟิลด์ที่จำเป็นครบ โดยทุกการเปลี่ยนค่าที่จำเป็นได้รับคำตอบผู้ใช้แล้ว
5. **เทียบกับสำรองในเครื่อง**: เปรียบเทียบค่าทั้งหมดและลำดับในข้อ 4 แบบไม่แสดงค่าลับ
   รายงานเฉพาะผ่าน/ไม่ผ่านและชื่อฟิลด์ที่ต้องแก้ ยืนยันว่าไม่มี `COPY_EXISTING_*` หรือค่าตัวอย่างหลงอยู่
   เตรียมโค้ด release เป้าหมายในโฟลเดอร์ชั่วคราวแยกจาก bot และติดตั้งด้วย `npm ci`
   โดยไม่คัดลอกไฟล์ลับไปด้วย จากนั้นตรวจด้วย `npx tsc --noEmit` และ `npm run test:auto-update` ในโฟลเดอร์นั้น
   ทั้งสองคำสั่งไม่จองจริง; ไม่ใช้ rehearsal/discover/booking หรือส่ง Telegram เป็นการตรวจ config
   จบขั้นนี้เมื่อการเทียบข้อมูลและ checks ผ่านครบ ถ้าไม่ผ่านให้คืนไฟล์จากสำรองและรายงานสาเหตุ
6. **คืนสถานะบริการ**: เริ่ม bot ใหม่เฉพาะถ้าเปิดอยู่เดิม และติดตั้ง/เปิด updater เมื่อ schema และพฤติกรรมสนามผ่านแล้ว
   เครื่องสำรองยังหยุด bot; ปรับการเปิด cron เฉพาะตามค่าที่มีอยู่เดิม
   รายงานเวอร์ชันโค้ด, ไฟล์ที่ปรับ, ผลตรวจ, ตำแหน่งสำรอง, สถานะบริการ และประเด็นที่ยังต้องถาม โดยไม่เปิดเผยค่าลับ

## ข้อความสำหรับสั่ง agent อีกเครื่อง

```text
ตรวจ config ก่อนอัปเดตตาม release โดยอ่าน config/README.md และไฟล์ .example ทุกอัน
เก็บ bot token, credentials, users/accounts และลำดับเดิม, slot, ลำดับ COURT_PRIORITY,
legacy court และ runtime state ของเครื่องนี้ทั้งหมด สำรองก่อนแก้และปรับเฉพาะโครงสร้างที่จำเป็น
ถ้า config เข้ารูปแบบอยู่แล้วไม่ต้องเขียนใหม่ ถ้าใช้ court ราย account แบบเก่าโดยไม่มี
COURT_PRIORITY หรือยังยืนยันไม่ได้ว่าพฤติกรรมเลือกสนามเดิมตรงกับโค้ดใหม่ ให้หยุดถามก่อนสลับโค้ด
ไม่เดาสนามหรือ slot และไม่ส่งค่าลับออกแชท
หลังเทียบกับสำรองและตรวจผ่านแล้ว ค่อยอัปเดตโค้ดตาม release และเปิด auto-updater
เริ่ม bot ใหม่เฉพาะถ้าเดิมเปิดอยู่ พร้อมรายงานผลตรวจโดยไม่จองจริงหรือส่ง Telegram
```
