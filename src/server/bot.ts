// src/server/bot.ts
// Telegram bot entry point. Long-polling — no domain/HTTPS required.
// Commands:
//
//   /start   — show registered accounts + commands
//   /add     — multi-step wizard to add a new account to the user
//   /book    — queue booking for next 12:00 (default: book ALL of user's accounts)
//   /cancel  — clear pending booking
//   /status  — show last run result for this user
//   /help    — show commands
//
// On launch, the bot also starts the noon scheduler (src/server/scheduler.ts).
// When the scheduler fires, it calls back into the bot to DM each user with
// results.

import { Telegraf, Context } from 'telegraf';
import type { Update } from 'telegraf/typings/core/types/typegram';
import * as dotenv from 'dotenv';
import * as cron from 'node-cron';
import * as path from 'path';
import * as dns from 'dns';

// Force IPv4 for all outgoing Telegram API calls.
//
// Why: api.telegram.org returns both A and AAAA records. From this network
// the IPv6 path hangs (TCP SYN never completes), so telegraf's long-poll
// request sits there forever and no updates are ever received. Verified:
//   curl -4 getMe  → 200 in ~600ms
//   curl -6 getMe  → timeout 5s
//
// Pinning to IPv4 first makes long-polling work reliably. Apply this before
// constructing the Telegraf instance so its internal http agent resolves the
// same way.
dns.setDefaultResultOrder('ipv4first');
import {
  getUserByChatId,
  getOwner,
  getAllUsers,
  markPending,
  setCronEnabled,
  isCronEnabled,
  setLastResult,
  addAccountToUser,
  addUser,
  updateAccountInUser,
  AccountResult,
  User,
} from './userStore';
import { isBookableAccount } from './configLoader';
import { runPrewarmedBatch, runStandard } from './bookingEngine';
import type { EngineResult } from './bookingEngine';
import type { BookingResult } from '../bookingFlow';
import { createRunReporter, formatResultLine } from './runReport';
import { checkMissedNoon, recordCronFired, recordDispatch } from './runState';
import { openAppendLog } from './botLog';
import { waitUntilLocalTimestamp } from '../localClock';
import * as ui from './telegramFormat';
import { sendTelegramMessage } from './telegramSend';
import { formatAccountResults, formatResultsForUser, formatSummaryForOwner, toAccountResult } from './resultNotices';

dotenv.config();

// Also write to a log file — ts-node buffers stdout when not a TTY,
// which hides the "Bot started" line and any handler errors. The file
// flushes synchronously so we can always see what the bot is doing.
const LOG_PATH = process.env.BOT_LOG_PATH ?? path.resolve(__dirname, '..', '..', 'bot.log');
// Appended across restarts — a crash-loop must not erase its own evidence —
// and rotated to bot.log.1 past 5MB (see botLog.ts).
const appendLog = openAppendLog(LOG_PATH);
function logToFile(line: string): void {
  const stamped = `[${new Date().toISOString()}] ${line}\n`;
  process.stdout.write(stamped);
  appendLog(stamped);
}
// Redirect all console.* through our logger so we don't miss anything.
console.log = (...args) => logToFile(args.map(String).join(' '));
console.warn = (...args) => logToFile('[WARN] ' + args.map(String).join(' '));
console.error = (...args) => logToFile('[ERROR] ' + args.map(String).join(' '));

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN is not set. Copy .env.example to .env and fill in.');
  process.exit(1);
}

const bot = new Telegraf(TOKEN);

// Notify owner when the bot fails to deliver a reply to a user. Fire-and-forget
// so reply paths never block on it. Rate-limited to once per 5 min to avoid
// spam during outages. Best-effort: if Telegram is down, the alert itself
// fails and we log — the file log remains the source of truth.
const ALERT_COOLDOWN_MS = 5 * 60_000;
let lastReplyFailAlertAt = 0;
function alertOwnerAboutReplyFail(tag: string, err: unknown): void {
  const now = Date.now();
  if (now - lastReplyFailAlertAt < ALERT_COOLDOWN_MS) return;
  let owner;
  try {
    owner = getOwner();
  } catch {
    return;
  }
  if (!owner) return;
  const text = `⚠️ <b>ส่งข้อความตอบกลับไม่สำเร็จ</b>\n\n${ui.code(tag)}\n${ui.code(err)}\n${new Date().toISOString()}`;
  bot.telegram
    .sendMessage(owner.chat_id, text, ui.html)
    .then(() => {
      lastReplyFailAlertAt = Date.now();
    })
    .catch((alertErr) => {
      console.error('[alert] sendMessage to owner FAILED:', alertErr);
    });
}

function nextNoon(from = new Date()): Date {
  let target = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 12, 0, 0, 0);
  if (target.getTime() <= from.getTime()) {
    target = new Date(
      from.getFullYear(),
      from.getMonth(),
      from.getDate() + 1,
      12,
      0,
      0,
      0
    );
  }
  return target;
}

function formatDuration(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  if (h > 0) return `${h} ชม. ${m} นาที`;
  if (m > 0) return `${m} นาที ${s} วิ`;
  return `${s} วิ`;
}


// ---- /add wizard (multi-step account registration) ----

// Courts available in the booking dropdown. Per user spec (2026-07-05):
// only แบดมินตัน1-6 — football/basketball/volleyball were dropped because
// the bot only books badminton. Tennis remains excluded.
const COURTS_AVAILABLE = [
  'แบดมินตัน1',
  'แบดมินตัน2',
  'แบดมินตัน3',
  'แบดมินตัน4',
  'แบดมินตัน5',
  'แบดมินตัน6',
];

// Offer only the evening slots that can be booked.
const SLOTS_AVAILABLE = [
  '18:30_19:30',
  '19:30_20:30',
  '20:30_21:30',
  '21:30_22:30',
];

const PASSWORD_DELETE_MS = 60_000;

interface AddWizardState {
  step: 'username' | 'password' | 'court' | 'slot' | 'confirm';
  username?: string;
  password?: string;
  court?: string;
  slot?: string;
  startedAt: number;
}

const addWizards = new Map<number, AddWizardState>();

// ---- /user add wizard (owner-only: register a new Telegram user) ----

interface UserAddWizardState {
  step: 'chat_id' | 'display_name' | 'role' | 'confirm';
  chat_id?: number;
  display_name?: string;
  role?: 'owner' | 'friend';
  startedAt: number;
}

const userAddWizards = new Map<number, UserAddWizardState>();

// ---- /useredit wizard (owner + friend: edit court or slot of an existing account) ----

interface UserEditWizardState {
  step: 'pick_account' | 'pick_field' | 'edit_court' | 'edit_slot' | 'confirm';
  username?: string;
  field?: 'court' | 'slot';
  oldCourt?: string;
  oldSlot?: string;
  newCourt?: string;
  newSlot?: string;
  startedAt: number;
}

const userEditWizards = new Map<number, UserEditWizardState>();

/** Drives a chat through the /add wizard. Caller must guarantee an active
 *  wizard state exists for `chatId`. Returns nothing — all output is via
 *  ctx.reply. We take chatId explicitly because `ctx.chat` is typed as
 *  optional on telegraf's base Context, and the wizard is invoked from the
 *  text handler where chat is guaranteed non-null. */
async function handleAddWizardStep(
  ctx: Context,
  chatId: number,
  text: string,
  user: ReturnType<typeof getUserByChatId>
): Promise<void> {
  if (!user) {
    addWizards.delete(chatId);
    return;
  }
  const wiz = addWizards.get(chatId);
  if (!wiz) return;

  async function reply(text: string): Promise<void> {
    try {
      const m = await ctx.reply(text, ui.html);
      console.log(`[wizard] → reply ok msg_id=${m.message_id} (${text.length} chars)`);
    } catch (err) {
      console.error(`[wizard] → reply FAILED: ${err}`);
      alertOwnerAboutReplyFail('wizard', err);
    }
  }

  const cancelRe = /^\/?(cancel|ยกเลิก)$/i;
  const confirmRe = /^(y|yes|ใช่|ยืนยัน)$/i;

  // /cancel works at every step.
  if (cancelRe.test(text)) {
    addWizards.delete(chatId);
    await reply('↩️ <b>ยกเลิกการเพิ่มบัญชีแล้ว</b>\n\nยังไม่มีการบันทึกข้อมูล\n/add — เริ่มใหม่');
    return;
  }

  switch (wiz.step) {
    case 'username': {
      const username = text.trim();
      if (!username) {
        await reply('⚠️ กรุณาส่งชื่อผู้ใช้' + ui.cancel);
        return;
      }
      if (user.accounts.some((a) => a.username === username)) {
        await reply(`⚠️ คุณเพิ่มบัญชี ${ui.code(username)} ไว้แล้ว กรุณาส่งบัญชีอื่น` + ui.cancel);
        return;
      }
      wiz.username = username;
      wiz.step = 'password';
      await reply(ui.add(2) + `👤 ${ui.code(username)}\n\n<b>รหัสผ่าน</b>\nกรุณาส่งรหัสผ่านของบัญชีนี้\n\n🔒 บอตจะพยายามลบข้อความรหัสผ่านภายใน ${PASSWORD_DELETE_MS / 1000} วินาที` + ui.cancel);
      return;
    }

    case 'password': {
      if (!text) {
        await reply('⚠️ กรุณาส่งรหัสผ่านอีกครั้ง' + ui.cancel);
        return;
      }
      wiz.password = text;
      // Schedule auto-delete of the user's password message.
      const userMsgId = ctx.message?.message_id;
      if (userMsgId) {
        setTimeout(() => {
          ctx.telegram
            .deleteMessage(chatId, userMsgId)
            .catch((err) =>
              console.warn(`[wizard] failed to delete password msg ${userMsgId}: ${err}`)
            );
        }, PASSWORD_DELETE_MS);
      }
      wiz.step = 'court';
      await reply(ui.add(3) + '🏸 <b>เลือกสนาม</b>\n\n' + ui.choices(COURTS_AVAILABLE));
      return;
    }

    case 'court': {
      const input = text.trim();
      let court: string | undefined;
      const num = parseInt(input, 10);
      if (!isNaN(num) && num >= 1 && num <= COURTS_AVAILABLE.length) {
        court = COURTS_AVAILABLE[num - 1];
      } else if (COURTS_AVAILABLE.includes(input)) {
        court = input;
      } else {
        await reply('⚠️ ไม่พบสนามที่เลือก\n\n' + ui.choices(COURTS_AVAILABLE));
        return;
      }
      wiz.court = court;
      wiz.step = 'slot';
      await reply(ui.add(4) + '🕒 <b>เลือกช่วงเวลา</b>\n\n' + ui.choices(SLOTS_AVAILABLE));
      return;
    }

    case 'slot': {
      const input = text.trim();
      let slot: string | undefined;
      const num = parseInt(input, 10);
      if (!isNaN(num) && num >= 1 && num <= SLOTS_AVAILABLE.length) {
        slot = SLOTS_AVAILABLE[num - 1];
      } else if (SLOTS_AVAILABLE.includes(input)) {
        slot = input;
      } else {
        await reply('⚠️ ไม่พบช่วงเวลาที่เลือก\n\n' + ui.choices(SLOTS_AVAILABLE));
        return;
      }
      wiz.slot = slot;
      wiz.step = 'confirm';
      await reply(ui.add(5) + '<b>ตรวจสอบข้อมูลก่อนบันทึก</b>\n\n' + ui.account(wiz.username!, wiz.court, slot, true) + ui.confirm);
      return;
    }

    case 'confirm': {
      if (confirmRe.test(text)) {
        try {
          addAccountToUser(chatId, {
            username: wiz.username!,
            password: wiz.password!,
            court: wiz.court!,
            slot: wiz.slot!,
          });
          addWizards.delete(chatId);
          await reply('✅ <b>เพิ่มบัญชีสำเร็จ</b>\n\n' + ui.account(wiz.username!, wiz.court, wiz.slot!) + '\n\n/start — ดูบัญชีทั้งหมด\n/add — เพิ่มอีกบัญชี');
          console.log(`[wizard] added account "${wiz.username}" for chat=${chatId}`);
        } catch (err) {
          addWizards.delete(chatId);
          await reply(ui.saveError(err));
        }
      } else {
        addWizards.delete(chatId);
        await reply('↩️ <b>ยกเลิกการเพิ่มบัญชีแล้ว</b>\n\nยังไม่มีการบันทึกข้อมูล\n/add — เริ่มใหม่');
      }
      return;
    }
  }
}

// ---- /user add wizard (owner-only) ----
//
// Drives the owner through registering a new Telegram user. Mirrors the
// structure of handleAddWizardStep above so any future maintainer can read
// one and know the other. Returns nothing — all output is via ctx.reply.
async function handleUserAddWizardStep(
  ctx: Context,
  chatId: number,
  text: string,
  owner: ReturnType<typeof getUserByChatId>
): Promise<void> {
  if (!owner || owner.role !== 'owner') {
    // Should never happen — wizard entry is gated by the /user command
    // owner check — but bail safely if state gets corrupted.
    userAddWizards.delete(chatId);
    return;
  }
  const wiz = userAddWizards.get(chatId);
  if (!wiz) return;

  async function reply(text: string): Promise<void> {
    try {
      const m = await ctx.reply(text, ui.html);
      console.log(`[user-wizard] → reply ok msg_id=${m.message_id} (${text.length} chars)`);
    } catch (err) {
      console.error(`[user-wizard] → reply FAILED: ${err}`);
      alertOwnerAboutReplyFail('user-wizard', err);
    }
  }

  const cancelRe = /^\/?(cancel|ยกเลิก)$/i;
  const confirmRe = /^(y|yes|ใช่|ยืนยัน)$/i;

  if (cancelRe.test(text)) {
    userAddWizards.delete(chatId);
    await reply('↩️ <b>ยกเลิกการเพิ่มผู้ใช้แล้ว</b>\n\n/user add — เริ่มใหม่');
    return;
  }

  switch (wiz.step) {
    case 'chat_id': {
      const trimmed = text.trim();
      // Allow the owner to forward/reference themselves by typing the literal
      // string "me" — fills chat_id with the owner's own chat_id. Convenient
      // when re-onboarding the owner's own account on a new device.
      let n: number;
      if (trimmed.toLowerCase() === 'me') {
        n = owner.chat_id;
      } else {
        n = parseInt(trimmed, 10);
      }
      if (!Number.isFinite(n) || n <= 0) {
        await reply('⚠️ กรุณาส่ง Chat ID เป็นจำนวนเต็มบวก หรือพิมพ์ <code>me</code>' + ui.cancel);
        return;
      }
      wiz.chat_id = n;
      wiz.step = 'display_name';
      await reply(ui.addUser(2) + `🆔 ${ui.code(n)}\n\n<b>ชื่อที่แสดง</b>\nกรุณาส่งชื่อที่ต้องการใช้ในระบบ ไม่เกิน 64 ตัวอักษร` + ui.cancel);
      return;
    }

    case 'display_name': {
      const name = text.trim();
      if (!name) {
        await reply('⚠️ กรุณาส่งชื่อที่ต้องการแสดง' + ui.cancel);
        return;
      }
      if (name.length > 64) {
        await reply('⚠️ กรุณาใช้ชื่อไม่เกิน 64 ตัวอักษร' + ui.cancel);
        return;
      }
      wiz.display_name = name;
      wiz.step = 'role';
      await reply(ui.addUser(3) + `👤 ${ui.escapeHtml(wiz.display_name)}\n\n<b>เลือกสิทธิ์การใช้งาน</b>\n\n` +
        '<code>1</code> 👤 <b>Friend</b>\nผู้ใช้ทั่วไป จองอัตโนมัติหรือจองรายรอบ\n\n' +
        '<code>2</code> 👑 <b>Owner</b>\nเจ้าของบอต มีได้เพียงคนเดียว\n\nส่งหมายเลข 1 หรือ 2' + ui.cancel);
      return;
    }

    case 'role': {
      const input = text.trim().toLowerCase();
      let role: 'owner' | 'friend' | undefined;
      if (input === '1' || input === 'friend' || input === 'เพื่อน') {
        role = 'friend';
      } else if (input === '2' || input === 'owner' || input === 'เจ้าของ') {
        role = 'owner';
      } else {
        await reply('⚠️ ส่ง 1 สำหรับ Friend หรือ 2 สำหรับ Owner' + ui.cancel);
        return;
      }
      wiz.role = role;
      wiz.step = 'confirm';
      await reply(ui.addUser(4) + `<b>ตรวจสอบข้อมูล</b>\n\n👤 ${ui.escapeHtml(wiz.display_name)}\n🆔 ${ui.code(wiz.chat_id)}\n` +
        `🔑 ${role === 'owner' ? 'Owner' : 'Friend'}\n🏸 0 บัญชี\n\nผู้ใช้สามารถเพิ่มบัญชีเองผ่าน /add` + ui.confirm);
      return;
    }

    case 'confirm': {
      if (confirmRe.test(text)) {
        try {
          addUser({
            telegram_id: wiz.chat_id!,
            chat_id: wiz.chat_id!,
            display_name: wiz.display_name!,
            role: wiz.role!,
          });
          userAddWizards.delete(chatId);
          await reply(`✅ <b>เพิ่มผู้ใช้สำเร็จ</b>\n\n👤 ${ui.escapeHtml(wiz.display_name)} · ${wiz.role === 'owner' ? 'Owner' : 'Friend'}\n🆔 ${ui.code(wiz.chat_id)}\n\n/user list — ดูผู้ใช้ทั้งหมด`);
          console.log(
            `[user-wizard] added user "${wiz.display_name}" chat_id=${wiz.chat_id} role=${wiz.role} by owner chat=${chatId}`
          );
        } catch (err) {
          userAddWizards.delete(chatId);
          await reply(ui.saveError(err));
        }
      } else {
        userAddWizards.delete(chatId);
        await reply('↩️ <b>ยกเลิกการเพิ่มผู้ใช้แล้ว</b>\n\n/user add — เริ่มใหม่');
      }
      return;
    }
  }
}

// ---- /useredit wizard (owner + friend: edit court or slot of an existing account) ----
//
// Drives the user through picking an existing account, choosing what to edit
// (court or slot — one at a time per wizard run; rerun /useredit to edit the
// other), entering the new value, and confirming. Username/password are not
// editable through this wizard — if those need to change, delete via a future
// /userremove and re-add. Mirrors the structure of handleAddWizardStep so a
// maintainer who reads one can read the other.
async function handleUserEditWizardStep(
  ctx: Context,
  chatId: number,
  text: string,
  user: ReturnType<typeof getUserByChatId>
): Promise<void> {
  if (!user) {
    userEditWizards.delete(chatId);
    return;
  }
  const wiz = userEditWizards.get(chatId);
  if (!wiz) return;

  async function reply(text: string): Promise<void> {
    try {
      const m = await ctx.reply(text, ui.html);
      console.log(`[useredit-wizard] → reply ok msg_id=${m.message_id} (${text.length} chars)`);
    } catch (err) {
      console.error(`[useredit-wizard] → reply FAILED: ${err}`);
      alertOwnerAboutReplyFail('useredit-wizard', err);
    }
  }

  const cancelRe = /^\/?(cancel|ยกเลิก)$/i;
  const confirmRe = /^(y|yes|ใช่|ยืนยัน)$/i;

  if (cancelRe.test(text)) {
    userEditWizards.delete(chatId);
    await reply('↩️ <b>ยกเลิกการแก้ไขแล้ว</b>\n\nข้อมูลบัญชียังคงเหมือนเดิม\n/useredit — เริ่มใหม่');
    return;
  }

  switch (wiz.step) {
    case 'pick_account': {
      const input = text.trim();
      const num = parseInt(input, 10);
      if (isNaN(num) || num < 1 || num > user.accounts.length) {
        await reply('⚠️ ไม่พบบัญชีนี้ กรุณาเลือกจากรายการ\n\n' + ui.accountChoices(user.accounts));
        return;
      }
      const acc = user.accounts[num - 1];
      wiz.username = acc.username;
      wiz.oldCourt = acc.court;
      wiz.oldSlot = acc.slot;
      wiz.step = 'pick_field';
      await reply(ui.edit(2) + '<b>ข้อมูลปัจจุบัน</b>\n\n' + ui.account(acc.username, acc.court, acc.slot) +
        '\n\n<b>ต้องการแก้ไขอะไร?</b>\n<code>1</code> เปลี่ยนสนาม\n<code>2</code> เปลี่ยนช่วงเวลา' + ui.cancel);
      return;
    }

    case 'pick_field': {
      const input = text.trim();
      if (input === '1' || input.toLowerCase() === 'court' || input === 'สนาม') {
        wiz.field = 'court';
        wiz.step = 'edit_court';
        await reply(ui.edit(3) + '<b>🏸 เปลี่ยนสนาม</b>\n\n' + ui.choices(COURTS_AVAILABLE, wiz.oldCourt));
        return;
      }
      if (input === '2' || input.toLowerCase() === 'slot' || input === 'เวลา') {
        wiz.field = 'slot';
        wiz.step = 'edit_slot';
        await reply(ui.edit(3) + '<b>🕒 เปลี่ยนช่วงเวลา</b>\n\n' + ui.choices(SLOTS_AVAILABLE, wiz.oldSlot));
        return;
      }
      await reply('⚠️ ส่ง 1 เพื่อเปลี่ยนสนาม หรือ 2 เพื่อเปลี่ยนเวลา' + ui.cancel);
      return;
    }

    case 'edit_court': {
      const input = text.trim();
      let court: string | undefined;
      const num = parseInt(input, 10);
      if (!isNaN(num) && num >= 1 && num <= COURTS_AVAILABLE.length) {
        court = COURTS_AVAILABLE[num - 1];
      } else if (COURTS_AVAILABLE.includes(input)) {
        court = input;
      } else {
        await reply(ui.edit(3) + '<b>⚠️ ไม่พบสนามที่เลือก</b>\n\n' + ui.choices(COURTS_AVAILABLE, wiz.oldCourt));
        return;
      }
      if (court === wiz.oldCourt) {
        await reply(ui.edit(3) + '<b>ℹ️ เป็นสนามเดิม กรุณาเลือกสนามอื่น</b>\n\n' + ui.choices(COURTS_AVAILABLE, wiz.oldCourt));
        return;
      }
      wiz.newCourt = court;
      wiz.step = 'confirm';
      await reply(ui.step('✏️ ยืนยันการแก้ไข', 4) + `👤 ${ui.code(wiz.username)}\n\n🏸 <b>เปลี่ยนสนาม</b>\n` +
        `เดิม　${ui.courtName(wiz.oldCourt)}\nใหม่　<b>${ui.courtName(court)}</b>\n\n🕒 ${ui.timeRange(wiz.oldSlot!)} · คงเดิม` + ui.confirm);
      return;
    }

    case 'edit_slot': {
      const input = text.trim();
      let slot: string | undefined;
      const num = parseInt(input, 10);
      if (!isNaN(num) && num >= 1 && num <= SLOTS_AVAILABLE.length) {
        slot = SLOTS_AVAILABLE[num - 1];
      } else if (SLOTS_AVAILABLE.includes(input)) {
        slot = input;
      } else {
        await reply(ui.edit(3) + '<b>⚠️ ไม่พบช่วงเวลาที่เลือก</b>\n\n' + ui.choices(SLOTS_AVAILABLE, wiz.oldSlot));
        return;
      }
      if (slot === wiz.oldSlot) {
        await reply(ui.edit(3) + '<b>ℹ️ เป็นเวลาเดิม กรุณาเลือกเวลาอื่น</b>\n\n' + ui.choices(SLOTS_AVAILABLE, wiz.oldSlot));
        return;
      }
      wiz.newSlot = slot;
      wiz.step = 'confirm';
      await reply(ui.step('✏️ ยืนยันการแก้ไข', 4) + `👤 ${ui.code(wiz.username)}\n\n🕒 <b>เปลี่ยนช่วงเวลา</b>\n` +
        `เดิม　${ui.timeRange(wiz.oldSlot!)}\nใหม่　<b>${ui.timeRange(slot)}</b>\n\n🏸 ${ui.courtName(wiz.oldCourt)} · คงเดิม` + ui.confirm);
      return;
    }

    case 'confirm': {
      if (!confirmRe.test(text)) {
        userEditWizards.delete(chatId);
        await reply('↩️ <b>ยกเลิกการแก้ไขแล้ว</b>\n\nข้อมูลบัญชียังคงเหมือนเดิม\n/useredit — เริ่มใหม่');
        return;
      }
      try {
        updateAccountInUser(
          chatId,
          wiz.username!,
          wiz.field === 'court' ? { court: wiz.newCourt! } : { slot: wiz.newSlot! }
        );
        const finalCourt = wiz.field === 'court' ? wiz.newCourt! : wiz.oldCourt!;
        const finalSlot = wiz.field === 'slot' ? wiz.newSlot! : wiz.oldSlot!;
        userEditWizards.delete(chatId);
        await reply('✅ <b>บันทึกการแก้ไขแล้ว</b>\n\n' + ui.account(wiz.username!, finalCourt, finalSlot) + '\n\n/start — ดูบัญชีทั้งหมด');
        console.log(
          `[useredit-wizard] edited account "${wiz.username}" field=${wiz.field} chat=${chatId}`
        );
      } catch (err) {
        userEditWizards.delete(chatId);
        await reply(ui.saveError(err));
      }
      return;
    }
  }
}

// ---- Handlers ----

// Global catch — log any unhandled errors so they're visible in journalctl.
bot.catch((err, ctx) => {
  console.error(`[bot] handler error for ${ctx?.update?.update_id ?? '?'}:`, err);
});

// Single text handler that dispatches by command. We do this in `bot.on('text')`
// rather than using `bot.start` / `bot.command(...)` because, in telegraf 4.x,
// the bot.start / bot.command handlers did not fire for this bot in our setup
// (verified empirically — handlers were registered, but messages routed only
// through bot.on('text')). Routing all commands through one handler eliminates
// the dependency on telegraf's command dispatching and makes the bot work
// reliably.
bot.on('text', async (ctx) => {
  const text = (ctx.message?.text ?? '').trim();
  const cmd = text.split(/\s+/)[0]?.toLowerCase() ?? '';
  console.log(`[bot] cmd="${cmd}" chat=${ctx.chat.id}`);

  const user = getUserByChatId(ctx.chat.id);

  // /add wizard takes precedence over the command switch while active for
  // this chat. Plain-text messages from a chat that is mid-wizard flow into
  // the wizard step instead of hitting the default case.
  if (user && addWizards.has(ctx.chat.id)) {
    await handleAddWizardStep(ctx, ctx.chat.id, text, user);
    return;
  }

  // /user add wizard — same pattern as /add above. Only owner can have an
  // active wizard (entry is gated by the /user command owner check).
  if (user && user.role === 'owner' && userAddWizards.has(ctx.chat.id)) {
    await handleUserAddWizardStep(ctx, ctx.chat.id, text, user);
    return;
  }

  // /useredit wizard — both owner and friend can have an active wizard
  // (entry is gated only on registration, not role).
  if (user && userEditWizards.has(ctx.chat.id)) {
    await handleUserEditWizardStep(ctx, ctx.chat.id, text, user);
    return;
  }

  // Reply wrapper — sends and logs the message_id so we can prove the reply
  // actually hit Telegram (not just that the handler ran).
  async function reply(text: string): Promise<void> {
    try {
      const m = await ctx.reply(text, ui.html);
      console.log(`[bot] → reply ok msg_id=${m.message_id} (${text.length} chars)`);
    } catch (err) {
      console.error(`[bot] → reply FAILED: ${err}`);
      alertOwnerAboutReplyFail('bot', err);
    }
  }

  switch (cmd) {
    case '/start': {
      if (!user) {
        // Unregistered user — show their chat_id so they can share it with
        // the owner, who will use /user add to register them. This is the
        // only practical way to learn a Telegram chat_id without the user
        // inspecting client-side debug info themselves.
        await reply(ui.register(ctx.chat.id));
        return;
      }
      await reply(ui.welcome(user));
      return;
    }

    case '/help': {
      await reply(ui.help(user?.role === 'owner'));
      return;
    }

    case '/book': {
      if (!user) {
        await reply(ui.unregistered);
        return;
      }
      if (user.accounts.length === 0) {
        await reply('📭 <b>ยังไม่มีบัญชีสำหรับจอง</b>\n\n➕ /add — เพิ่มบัญชี');
        return;
      }
      const accountCount = user.accounts.filter(isBookableAccount).length;
      if (!accountCount) {
        await reply('⚠️ <b>ไม่มีบัญชีที่จองได้</b>\n\nช่วงเวลาที่ตั้งไว้ไม่อยู่ในช่วงที่เปิดจอง\n\n✏️ /useredit — เปลี่ยนช่วงเวลา');
        return;
      }
      // cron=on friend is auto-booked at noon — /book is redundant. Tell them
      // instead of silently setting a flag the scheduler will ignore.
      // Owner is unaffected (always auto-booked).
      if (user.role === 'friend' && isCronEnabled(ctx.chat.id)) {
        await reply('🟢 <b>เปิดจองอัตโนมัติอยู่แล้ว</b>\n\nระบบจะจองทุกวันเวลา <b>12:00 น.</b>\nไม่ต้องส่ง /book ซ้ำครับ\n\n/cron off — ปิดจองอัตโนมัติ');
        return;
      }
      markPending(ctx.chat.id, true);
      const target = nextNoon();
      const diff = target.getTime() - Date.now();
      await reply(`✅ <b>รับคำขอจองแล้ว</b>\n\n🏸 จำนวน <b>${accountCount} บัญชี</b>\n🕛 รอบจอง <b>${target.toTimeString().slice(0, 5)} น.</b>\n` +
        `⏳ อีก ${formatDuration(diff)}\n\nระบบจะแจ้งผลในแชตนี้\n\n/cancel — ยกเลิกคำขอ`);
      return;
    }

    case '/cancel': {
      if (!user) {
        await reply(ui.unregistered);
        return;
      }
      if (!user.pending_booking) {
        await reply('ℹ️ <b>ไม่มีคำขอจองที่รอดำเนินการ</b>\n\n/book — จองรอบถัดไป');
        return;
      }
      markPending(ctx.chat.id, false);
      await reply('✅ <b>ยกเลิกคำขอจองแล้ว</b>\n\n/book — ส่งคำขอใหม่');
      return;
    }

    case '/status': {
      if (!user) {
        await reply(ui.unregistered);
        return;
      }
      if (!user.last_result) {
        await reply('📭 <b>ยังไม่มีประวัติการจอง</b>\n\n🏸 /book — จองรอบถัดไป');
        return;
      }
      const r = user.last_result;
      await reply(`📋 <b>ผลการจองล่าสุด</b>\n\n👤 ${ui.escapeHtml(user.display_name)}\n` +
        `📅 ${new Date(r.triggered_at).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short' })}\n\n` +
        `<b>ยืนยันแล้ว ${r.accounts.filter(a => a.status === 'PASS' && a.verified === true).length}/${r.accounts.length} บัญชี</b>` +
        ui.divider + formatAccountResults(r.accounts));
      return;
    }

    case '/cron': {
      if (!user) {
        await reply(ui.unregistered);
        return;
      }
      const parts = text.split(/\s+/);
      const sub = (parts[1] ?? '').toLowerCase();

      // /cron status — show current state. Available to any user (mirror
      // /book's pattern: read-only is safe; the toggle itself is gated below).
      if (sub === 'status' || sub === '') {
        const on = isCronEnabled(ctx.chat.id);
        await reply(ui.cronStatus(on, user.role === 'owner'));
        return;
      }

      if (sub === 'on') {
        setCronEnabled(ctx.chat.id, true);
        await reply('🟢 <b>เปิดจองอัตโนมัติแล้ว</b>\n\nระบบจะจองทุกวันเวลา <b>12:00 น.</b>\n\n/cron off — หยุดจองอัตโนมัติ');
        return;
      }

      if (sub === 'off') {
        setCronEnabled(ctx.chat.id, false);
        await reply('⚪ <b>ปิดจองอัตโนมัติแล้ว</b>\n\nระบบจะหยุดจองอัตโนมัติให้คุณ\n\n/cron on — เปิดใช้งานอีกครั้ง');
        return;
      }

      await reply(ui.cronMenu);
      return;
    }

    case '/user': {
      if (!user) {
        await reply(ui.unregistered);
        return;
      }
      if (user.role !== 'owner') {
        await reply('🔒 คำสั่งนี้สำหรับเจ้าของบอตเท่านั้น');
        return;
      }
      const parts = text.split(/\s+/);
      const sub = (parts[1] ?? '').toLowerCase();

      if (sub === 'list') {
        const all = getAllUsers();
        if (all.length === 0) {
          await reply('📭 <b>ยังไม่มีผู้ใช้ในระบบ</b>\n\n/user add — เพิ่มผู้ใช้ใหม่');
          return;
        }
        await reply(ui.users(all));
        return;
      }

      if (sub === 'add') {
        if (userAddWizards.has(ctx.chat.id)) {
          await reply('ℹ️ คุณกำลังเพิ่มผู้ใช้อยู่ พิมพ์ /cancel หากต้องการเริ่มใหม่');
          return;
        }
        userAddWizards.set(ctx.chat.id, { step: 'chat_id', startedAt: Date.now() });
        await reply(ui.addUser(1) + '<b>Telegram Chat ID</b>\n\nกรุณาส่ง Chat ID ของผู้ใช้ที่ต้องการเพิ่ม\n\n💡 ให้ผู้ใช้พิมพ์ /start เพื่อดู ID หรือพิมพ์ <code>me</code> เพื่อใช้ ID ของคุณ' + ui.cancel);
        return;
      }

      // /user with no subcommand — show help
      await reply(ui.userMenu);
      return;
    }

    case '/add': {
      if (!user) {
        await reply(ui.unregistered);
        return;
      }
      if (user.role !== 'owner' && user.role !== 'friend') {
        await reply('🔒 คุณไม่มีสิทธิ์เพิ่มบัญชี กรุณาติดต่อเจ้าของบอต');
        return;
      }
      if (addWizards.has(ctx.chat.id)) {
        await reply('ℹ️ คุณกำลังเพิ่มบัญชีอยู่ พิมพ์ /cancel หากต้องการเริ่มใหม่');
        return;
      }
      addWizards.set(ctx.chat.id, { step: 'username', startedAt: Date.now() });
      await reply(ui.add(1) + '<b>ชื่อผู้ใช้</b>\n\nกรุณาส่งชื่อผู้ใช้ที่ใช้เข้าสู่เว็บไซต์จองสนาม' + ui.cancel);
      return;
    }

    case '/useredit': {
      if (!user) {
        await reply(ui.unregistered);
        return;
      }
      if (user.accounts.length === 0) {
        await reply('📭 ยังไม่มีบัญชีให้แก้ไข เพิ่มบัญชีได้ที่ /add');
        return;
      }
      if (userEditWizards.has(ctx.chat.id)) {
        await reply('ℹ️ คุณกำลังแก้ไขบัญชีอยู่ พิมพ์ /cancel หากต้องการเริ่มใหม่');
        return;
      }
      userEditWizards.set(ctx.chat.id, { step: 'pick_account', startedAt: Date.now() });
      await reply(ui.edit(1) + '<b>เลือกบัญชีที่ต้องการแก้ไข</b>\n\n' + ui.accountChoices(user.accounts));
      return;
    }

    default: {
      if (!user) {
        // Unregistered user typed something other than /start. Tell them
        // their chat_id anyway — they may not know to type /start first.
        await reply(`🤔 ไม่พบคำสั่ง ${ui.code(cmd)}\n\n` + ui.register(ctx.chat.id));
        return;
      }
      await reply(`🤔 ไม่พบคำสั่ง ${ui.code(cmd)}\n\n/help — ดูคำสั่งทั้งหมด`);
      return;
    }
  }
});

// ---- Scheduler wiring ----

/** Send a prewarm DM with 1 retry (maxAttempts=2) on transient network
 *  blips. 5s backoff between attempts — the prewarm window is 5 minutes
 *  wide so this overhead is negligible. We retry only the prewarm path
 *  because (a) it's the path most exposed to api.telegram.org flakiness
 *  (3.5-minute cold loop, no warm pool), and (b) losing this DM silently
 *  leaves the user blind to what's about to run on their behalf. The
 *  results DM after the booking uses plain sendTelegramMessage — that
 *  runs after a booking cycle, not in a tight window, so a retry delay
 *  there would just slow down the user-facing report.
 *  Re-throws the final error so the caller's per-user try/catch still
 *  observes a single, clear failure after both attempts failed. */
async function sendNoticeWithRetry(
  chatId: number,
  text: string,
  maxAttempts = 2,
  backoffMs = 5_000
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await sendTelegramMessage(chatId, text, { parseMode: 'HTML' });
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        console.warn(
          `[cron] prewarm DM attempt ${attempt}/${maxAttempts} failed for ` +
            `chat=${chatId}, retrying in ${backoffMs}ms: ${err}`
        );
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
  }
  throw lastErr;
}

/** DM each user that the pre-warm window has opened. Fire-and-forget —
 *  failure is logged but must never block the booking run or crash the bot
 *  process. One user failing to receive the DM must not stop the others.
 *  Per user spec: sent to every user the scheduler is about to book (owner
 *  + cron=on friends with accounts), so they all see what is about to run
 *  on their behalf. Users who opted out (cron=off) get a skip notice after
 *  the run, not a prewarm.
 *
 *  Times and lead duration in the message are derived from `fireTime` (the
 *  planned noon tick) and `cronFireAt` (the actual cron-fire time), so the
 *  message stays accurate if the cron expression in main() changes. */
async function sendPrewarmNoticesForBooking(
  users: User[],
  fireTime: Date,
  cronFireAt: Date
): Promise<void> {
  // Whole body inside try — anything that throws synchronously (malformed
  // users.json → getAllUsers() throws SyntaxError, etc.) must not become an
  // unhandled rejection, since the caller uses `void` (fire-and-forget).
  try {
    if (users.length === 0) {
      console.log('[cron] no users to prewarm — skipping prewarm notice');
      return;
    }

    for (const user of users) {
      // Per-user try/catch: one Telegram send failing must NOT block the
      // rest. Each user gets their own sendTelegramMessage() call and their
      // own log line.
      try {
        const text = ui.prewarm(user.display_name, user.accounts, fireTime, cronFireAt);

        await sendNoticeWithRetry(user.chat_id, text);
        console.log(`[cron] prewarm notice sent to ${user.display_name} (${user.accounts.length} accts)`);
      } catch (userErr) {
        console.warn(`[cron] prewarm notice failed for ${user.display_name}: ${userErr}`);
      }
    }
  } catch (err) {
    console.warn(`[cron] prewarm notice run failed: ${err}`);
  }
}

async function runScheduledBooking(): Promise<void> {
  // Cron fires at 11:55 (5-min lead) so runPrewarmedBatch has time to login +
  // pre-select before the noon tick. fireTime is the PLANNED noon, not "now" —
  // the engine computes prewarmFireAt = fireTime - prewarmLeadMs().
  const fireTime = nextNoon();
  console.log(
    `\n[scheduler] cron fired at ${new Date().toISOString()}, ` +
      `firing at ${fireTime.toISOString()} ` +
      `(prewarm window opens at ${new Date(fireTime.getTime() - 5 * 60_000).toISOString()})`
  );

  // Collect candidates:
  //   owner: always considered (if cron ON).
  //   friends split into two pools:
  //     autoFriends   — cron ON  → booked every day automatically
  //     optInFriends  — cron OFF → booked only if they sent /book (pending_booking=true)
  // Skip-with-DM applied to whichever user disabled cron between filter and fire.
  // DEEP_PREWARM env var picks the run-mode for BOTH owner and friend uniformly.
  // Filter before notices, group offsets and rotations. Leave /useredit and
  // the original account data intact, including users with only excluded slots.
  const users = getAllUsers().map((u) => ({ ...u, accounts: u.accounts.filter(isBookableAccount) }));
  const owner = users.find((u) => u.role === 'owner');
  const autoFriends = users.filter(
    (u) => u.role === 'friend' && isCronEnabled(u.chat_id) && u.accounts.length > 0
  );
  const optInFriends = users.filter(
    (u) =>
      u.role === 'friend' &&
      !isCronEnabled(u.chat_id) &&
      u.pending_booking &&
      u.accounts.length > 0
  );

  // Build the prewarm recipient list: every user we expect to book right now
  // (owner-if-cron-on + cron=on friends with accounts). These are the same
  // users who will get a results DM after 12:00, so they see the lead message
  // first. Users in optInFriends do NOT get a prewarm — they're per-round
  // opted in, not on the routine schedule, and the skip-notice path is a
  // better signal for them.
  // `new Date()` is the actual cron-fire moment, used by the helper to derive
  // the lead duration in the message — keeps the message accurate even if the
  // cron expression in main() changes.
  const prewarmRecipients: User[] = [];
  if (owner && owner.accounts.length > 0 && isCronEnabled(owner.chat_id)) {
    prewarmRecipients.push(owner);
  }
  for (const friend of autoFriends) {
    prewarmRecipients.push(friend);
  }
  void sendPrewarmNoticesForBooking(prewarmRecipients, fireTime, new Date());

  // Collect the users to book this round (skip-with-DM for anyone who turned
  // cron off between filter and fire — same semantics as before).
  const bookUsers: User[] = [];
  if (owner && owner.accounts.length > 0) {
    if (!isCronEnabled(owner.chat_id)) {
      console.log(`[scheduler] skipping owner ${owner.display_name} (cron disabled)`);
      try {
        await sendTelegramMessage(owner.chat_id, ui.skipped, { parseMode: 'HTML' });
      } catch (err) {
        console.warn(`[scheduler] failed to send skip notice to owner: ${err}`);
      }
    } else {
      bookUsers.push(owner);
    }
  }
  for (const friend of autoFriends) {
    if (!isCronEnabled(friend.chat_id)) {
      console.log(`[scheduler] skipping friend ${friend.display_name} (cron disabled since filter)`);
      try {
        await sendTelegramMessage(friend.chat_id, ui.skipped, { parseMode: 'HTML' });
      } catch (err) {
        console.warn(`[scheduler] failed to send skip notice to ${friend.display_name}: ${err}`);
      }
      continue;
    }
    bookUsers.push(friend);
  }
  // Opt-in friends — they /book'd while cron was off. setLastResult after the
  // run clears pending_booking, so future rounds rely on cron state alone.
  for (const friend of optInFriends) {
    bookUsers.push(friend);
  }

  if (bookUsers.length === 0) {
    console.log('[scheduler] no users to book — nothing to do');
    return;
  }

  // ---- ONE batch across every user ----
  // Single browser, one isolated context per account, ONE Promise.all dispatch
  // at the tick — every account races fairly (the old per-user engines gave
  // the second user's group a 45-280ms structural handicap because its timer
  // ran after the first group's dispatch). Promise.all preserves input order,
  // so results map back to users by index slices — no reliance on username
  // uniqueness across users.
  interface Group {
    user: User;
    start: number;
    count: number;
    settled: number;
    results: AccountResult[];
  }
  const groups: Group[] = [];
  const flat: User['accounts'] = [];
  const indexToGroup: Group[] = [];
  for (const u of bookUsers) {
    const g: Group = {
      user: u,
      start: flat.length,
      count: u.accounts.length,
      settled: 0,
      results: new Array<AccountResult>(u.accounts.length),
    };
    groups.push(g);
    for (const acc of u.accounts) {
      flat.push(acc);
      indexToGroup.push(g);
    }
  }

  // DEEP_PREWARM semantics: '0' is the kill-switch (skip prewarm entirely,
  // full logins at noon). Anything else — including unset — runs the prewarmed
  // batch. (The old shallow-prewarm middle mode was removed; login-ready
  // inside the engine strictly dominates it.)
  const usePrewarm = process.env.DEEP_PREWARM !== '0';
  const modeLabel: 'prewarm' | 'standard' = usePrewarm ? 'prewarm' : 'standard';
  const dmPromises: Promise<void>[] = [];
  // §7 JSON report — fed per account as results settle, so even a batch
  // that throws leaves a report of whatever finished.
  const reporter = createRunReporter({ fireTime, mode: modeLabel, count: flat.length });

  // DM each user the moment THEIR accounts are all settled — one slow account
  // in another group no longer delays this user's report.
  const dmGroup = (g: Group): void => {
    const accts = g.results;
    setLastResult(g.user.chat_id, { triggered_at: fireTime.toISOString(), accounts: accts });
    const totalMs = Math.max(0, Date.now() - fireTime.getTime());
    dmPromises.push(
      sendTelegramMessage(
        g.user.chat_id,
        formatResultsForUser(g.user.display_name, accts, modeLabel, totalMs),
        { parseMode: 'HTML' }
      ).catch((err) =>
        console.warn(`[scheduler] failed to DM ${g.user.display_name}: ${err}`)
      )
    );
  };

  // Account that blew the settle budget: already DM'd as ERROR — its real
  // result only goes into the report.
  const onAccountLate = (index: number, result: BookingResult): void =>
    reporter.late(index, result);

  const onAccountSettled = (index: number, result: BookingResult): void => {
    console.log(formatResultLine(result));
    reporter.settle(index, result);
    const g = indexToGroup[index];
    if (!g) return;
    g.results[index - g.start] = toAccountResult(result);
    g.settled += 1;
    if (g.settled === g.count) {
      try {
        dmGroup(g);
      } catch (err) {
        console.warn(`[scheduler] result handling failed for ${g.user.display_name}: ${err}`);
      }
    }
  };

  let engine: EngineResult;
  try {
    if (usePrewarm) {
      engine = await runPrewarmedBatch(flat, fireTime, {
        onAccountSettled,
        onAccountLate,
        onDispatched: () => recordDispatch(),
      });
    } else {
      console.log('[scheduler] DEEP_PREWARM=0 — standard mode (no prewarm), waiting for tick');
      await waitUntilLocalTimestamp(fireTime.getTime());
      engine = await runStandard(flat, {
        onAccountSettled,
        onAccountLate,
        onDispatched: () => recordDispatch(),
      });
    }
  } catch (err) {
    console.error(`[scheduler] booking batch failed: ${err}`);
    reporter.write(undefined, err);
    for (const g of groups) {
      if (g.settled < g.count) {
        try {
          await sendTelegramMessage(g.user.chat_id, `🚨 <b>เกิดข้อผิดพลาดระหว่างจอง</b>\n\n${ui.code(err)}\n\nกรุณาตรวจสอบรายการจองในเว็บไซต์`, { parseMode: 'HTML' });
        } catch {
          /* ignore */
        }
      }
    }
    return;
  }
  reporter.write(engine);

  // Let in-flight per-group DMs land before the summary.
  await Promise.allSettled(dmPromises);

  // DM owner with the cross-user summary (in addition to their own results).
  if (owner) {
    try {
      await sendTelegramMessage(
        owner.chat_id,
        formatSummaryForOwner(
          groups.map((g) => ({ user: g.user.display_name, accounts: g.results, owner: g.user.role === 'owner' }))
        ),
        { parseMode: 'HTML' }
      );
    } catch (err) {
      console.warn(`[scheduler] failed to DM owner summary: ${err}`);
    }
  }
}

// ---- Missed-noon watchdog (see runState.ts) ----

const WATCHDOG_INTERVAL_MS = 60_000;
/** True from the 11:55 cron fire until runScheduledBooking returns. A run
 *  that is late but alive (e.g. the Mac woke at 12:10 and the drift guard is
 *  about to SKIP) must not be reported as missed. */
let runInProgress = false;
let watchdogBusy = false;

async function watchdogTick(): Promise<void> {
  if (runInProgress || watchdogBusy) return;
  watchdogBusy = true;
  try {
    await checkMissedNoon({
      shouldRunToday: () =>
        getAllUsers().some((u) => isCronEnabled(u.chat_id) && u.accounts.some(isBookableAccount)),
      send: async (text) => {
        const owner = getOwner();
        if (!owner) {
          console.warn('[watchdog] no owner to alert');
          return;
        }
        await sendTelegramMessage(owner.chat_id, text, { parseMode: 'HTML' });
      },
    });
  } catch (err) {
    console.warn(`[watchdog] check failed (retrying next minute): ${err}`);
  } finally {
    watchdogBusy = false;
  }
}

/** Check at start (the Mac may just have woken up) and every minute after. */
function startMissedRunWatchdog(): void {
  void watchdogTick();
  setInterval(() => void watchdogTick(), WATCHDOG_INTERVAL_MS);
}

// ---- Launch ----

async function main() {
  console.log('=== Court Booking Bot ===');
  console.log(`Telegram token: ${TOKEN!.slice(0, 10)}...`);
  console.log(`Registered users: ${getAllUsers().length}`);

  // The noon cron and the missed-run watchdog come FIRST and do not depend on
  // Telegram — booking never needs it. A failed getMe used to exit(1) right
  // here: launchd then restarted the bot in a loop (2026-09-01, 09-16), and a
  // network/DNS blip at 11:55 would have meant no cron that day at all.

  // Schedule noon trigger (local time, every day).
  // node-cron uses local time by default. We want 12:00 local — set
  // TZ=Asia/Bangkok in .env so the cron fires on Thai noon.
  // Cron wakes at 11:55 (5-min lead) so the deep-prewarm engine has time to
  // login + pre-select court/slot before the noon tick. See runScheduledBooking.
  // Limitation: if the bot restarts between 11:55 and 12:00, today's prewarm
  // window is missed (cron already fired). Mitigation: keep restart MTTR low.
  cron.schedule('55 11 * * *', () => {
    console.log('[cron] noon trigger (prewarm window opened)');
    recordCronFired();
    runInProgress = true;
    runScheduledBooking()
      .catch((err) => console.error(`[cron] run failed: ${err}`))
      .finally(() => {
        runInProgress = false;
      });
  });
  console.log('✓ Noon cron scheduled (11:55 daily, fires at 12:00)');
  startMissedRunWatchdog();

  // Graceful shutdown — our custom poll loop doesn't need bot.stop() (it just
  // exits on signal), but we still wire the handler so the process can be
  // killed by systemd / Ctrl-C cleanly.
  let shuttingDown = false;
  const onSignal = (sig: string) => () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[main] received ${sig}, exiting`);
    process.exit(0);
  };
  process.once('SIGINT', onSignal('SIGINT'));
  process.once('SIGTERM', onSignal('SIGTERM'));

  void connectTelegramThenPoll();

  // Keep the process alive.
  await new Promise<void>(() => {
    /* never resolves — runs until SIGINT/SIGTERM */
  });
}

/** getMe retry schedule: 5s, 10s, 30s, then every 60s until it answers. */
const GETME_RETRY_DELAYS_MS = [5_000, 10_000, 30_000, 60_000];

/** Eager reachability check (a useful log line when this host can't reach
 *  Telegram, e.g. IPv6-only paths blocked), retried with backoff instead of
 *  exiting, then the long-poll loop. Cron is already scheduled by now. */
async function connectTelegramThenPoll(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      const me = await bot.telegram.getMe();
      console.log(`✓ Telegram reachable as @${me.username} (id=${me.id})`);
      break;
    } catch (err) {
      const delay =
        GETME_RETRY_DELAYS_MS[Math.min(attempt - 1, GETME_RETRY_DELAYS_MS.length - 1)];
      console.error(
        `✗ Telegram getMe failed (attempt ${attempt}, retrying in ${delay / 1000}s — ` +
          `network? IPv6 vs IPv4?):`,
        err
      );
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }

  // bot.launch() in telegraf 4.x hangs on long-poll (we observed: it opens
  // a polling socket that monopolises the http.Agent, so even outbound
  // sendMessage calls queue behind it for 30+ seconds, and after the first
  // batch the polling loop stops re-issuing getUpdates). Workaround: bypass
  // telegraf's startPolling entirely and feed updates into the public
  // bot.handleUpdate() ourselves via raw fetch.
  console.log('Starting bot (custom long-poll loop)...');
  startPollingLoop().catch((err) => console.error('[poll] fatal:', err));
}

/** Custom long-polling loop using fetch.
 *
 * Why not bot.launch(): telegraf 4.x's built-in polling in this environment
 *   - sometimes drains the first batch then never re-polls,
 *   - and even when it does poll, shares its http.Agent with outbound
 *     sendMessage, blocking our own DM replies for ~30s each.
 *
 * Instead: call getUpdates with our own fetch, parse JSON, and feed each
 * update through bot.handleUpdate — which routes through all our `bot.on(...)`
 * handlers exactly as if telegraf had received it.
 */
async function startPollingLoop(): Promise<void> {
  const apiBase = `https://api.telegram.org/bot${TOKEN}`;
  let offset = 0;
  // Backoff state for transient errors
  let errorBackoffMs = 1000;
  // Sanity log: prove the loop is alive once a minute
  let lastHeartbeat = Date.now();

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      // Shorter long-poll around the noon fire window (11:55-12:01) so the
      // undici in-flight request frees the event loop faster — the cron
      // fires at 11:55 and runScheduledBooking launches browser contexts at
      // 12:00 sharp. A 25s long-poll could hold a connection from the wrong
      // tick and slow outbound sendMessage calls just as results need to DM
      // users. Outside that window we use the normal 25s timeout to reduce
      // idle getUpdates traffic.
      const nowMs = Date.now();
      const noonMs = nextNoon(new Date(nowMs)).getTime();
      const msToNoon = noonMs - nowMs;
      const pollTimeout = msToNoon > 0 && msToNoon <= 6 * 60_000 ? 5 : 25;
      const url = `${apiBase}/getUpdates?timeout=${pollTimeout}&offset=${offset}`;
      // Hard client-side ceiling on the request: the server holds the long-poll
      // for `pollTimeout` seconds, so anything past that + a network margin is a
      // stuck connection. Without this, a half-open socket (seen as
      // UND_ERR_CONNECT_TIMEOUT / silent hangs on this network) can wedge the
      // loop and stop the bot from ever seeing new updates. AbortController
      // guarantees the fetch is torn down and the loop re-issues getUpdates.
      const pollController = new AbortController();
      const pollAbort = setTimeout(() => pollController.abort(), (pollTimeout + 15) * 1000);
      pollAbort.unref?.();
      let res: Response;
      try {
        res = await fetch(url, { method: 'GET', signal: pollController.signal });
      } finally {
        clearTimeout(pollAbort);
      }
      if (!res.ok) {
        throw new Error(`getUpdates HTTP ${res.status}`);
      }
      const text = await res.text();
      const data = JSON.parse(text) as {
        ok: boolean;
        result?: Update[];
        description?: string;
      };
      if (!data.ok) {
        throw new Error(`getUpdates !ok: ${data.description ?? 'unknown'}`);
      }
      errorBackoffMs = 1000; // reset on success
      const updates = data.result ?? [];
      if (updates.length > 0) {
        // Log only non-empty cycles — keeps journalctl quiet during idle periods
        // but tells us exactly when a message arrived.
        console.log(`[poll] received ${updates.length} update(s)`);
      }
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          // bot.handleUpdate is the public API to inject an update.
          await bot.handleUpdate(update);
        } catch (err) {
          console.error(`[poll] handleUpdate failed for ${update.update_id}:`, err);
        }
      }
      // Heartbeat: log every minute even if idle so we can prove the loop is alive.
      const now = Date.now();
      if (now - lastHeartbeat > 60_000) {
        console.log(`[poll] heartbeat (offset=${offset})`);
        lastHeartbeat = now;
      }
    } catch (err) {
      // Surface the underlying cause (undici often hides it behind "fetch failed").
      const e = err as Error & { cause?: { code?: string; message?: string; errors?: unknown[] } };
      const cause = e.cause;
      const detail = cause
        ? ` cause=${cause.code ?? '?'} "${cause.message ?? ''}" errors=${JSON.stringify(cause.errors ?? [])}`
        : '';
      console.error(`[poll] error: ${err}${detail}. Backing off ${errorBackoffMs}ms`);
      await new Promise<void>((r) => setTimeout(r, errorBackoffMs));
      errorBackoffMs = Math.min(errorBackoffMs * 2, 30_000);
    }
  }
}

main().catch((err) => {
  console.error(`❌ Bot failed to start: ${err}`);
  process.exit(1);
});
