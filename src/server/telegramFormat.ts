import type { Account, User } from './userStore';

export const divider = '\n\n───────────────\n\n';
export const html = { parse_mode: 'HTML' } as const;

export function escapeHtml(value: unknown): string {
  const text = String(value);
  if (!/[&<>]/.test(text)) return text;
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export const code = (value: unknown) => `<code>${escapeHtml(value)}</code>`;
export const timeRange = (slot: string) => escapeHtml(slot.replace('_', ' – '));
// Only court labels are shared between messages. Keep the cache bounded.
const courtLabels = new Map<string, string>();
export function courtName(court?: string): string {
  if (!court) return 'ตามลำดับสนามกลาง';
  let label = courtLabels.get(court);
  if (!label) {
    label = escapeHtml(court.replace(/^แบดมินตัน\s*/, 'สนาม '));
    if (courtLabels.size < 32) courtLabels.set(court, label);
  }
  return label;
}

type Entry = { username: string; slot: string };

// Sort copies for display only. The original order determines court rotation.
export function bySlot<T extends Entry>(accounts: T[], line: (a: T) => string, showCount = false): string {
  const groups = new Map<string, T[]>();
  for (const a of accounts) {
    const group = groups.get(a.slot);
    if (group) group.push(a);
    else groups.set(a.slot, [a]);
  }
  let text = '';
  for (const slot of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
    const list = groups.get(slot)!;
    list.sort((a, b) => a.username.localeCompare(b.username));
    if (text) text += '\n\n';
    text += '🕒 <b>' + timeRange(slot) + '</b>';
    if (showCount) text += ' · ' + list.length + ' บัญชี';
    for (let i = 0; i < list.length; i++) {
      text += (i === list.length - 1 ? '\n└ ' : '\n├ ') + line(list[i]);
    }
  }
  return text;
}

export function prewarm(name: string, accounts: Entry[], fire: Date, start: Date): string {
  const minutes = Math.round((fire.getTime() - start.getTime()) / 60_000);
  return `🏸 <b>กำลังเตรียมจองสนาม</b>\n\nสวัสดีครับ ${escapeHtml(name)} 👋\n` +
    `ระบบกำลังเตรียมจองให้คุณทั้ง <b>${accounts.length} บัญชี</b>\n\n` +
    `🕛 <b>เริ่มจองเวลา ${fire.toTimeString().slice(0, 5)} น.</b>\n⏳ อีก ${minutes} นาที` +
    divider + '🗓 <b>แผนการจองวันนี้</b>\n\n' + bySlot(accounts, a => code(a.username), true) +
    divider + '💬 จองเสร็จแล้วจะแจ้งผลในแชตนี้';
}

export function welcome(user: User): string {
  const greeting = `🏸 <b>SU Badminton Booking</b>\n\nสวัสดีครับ ${escapeHtml(user.display_name)} 👋\n`;
  const admin = user.role === 'owner' ? '\n\n👑 <b>สำหรับเจ้าของบอต</b>\n/user — จัดการผู้ใช้' : '';
  const body = user.accounts.length
    ? `คุณมีบัญชีทั้งหมด <b>${user.accounts.length} บัญชี</b>` + divider +
      '📋 <b>บัญชีของฉัน</b>\n\n' + bySlot(user.accounts, a => `${code(a.username)} · ${courtName(a.court)}`) +
      divider + '🏸 <b>การจอง</b>\n/book — จองรอบถัดไป\n/cancel — ยกเลิกคำขอจอง\n/status — ดูผลล่าสุด\n' +
      '/cron — ตั้งค่าจองอัตโนมัติ\n\n⚙️ <b>จัดการบัญชี</b>\n/add — เพิ่มบัญชี\n/useredit — แก้ไขบัญชี'
    : '\n📭 คุณยังไม่มีบัญชีสำหรับจองสนาม\n\n➕ /add — เพิ่มบัญชีแรก';
  return greeting + body + admin + '\n\n/help — ดูคำสั่งทั้งหมด';
}

export function register(id: number): string {
  return '🏸 <b>ยินดีต้อนรับ</b>\n\nคุณยังไม่ได้ลงทะเบียนใช้งานบอต\n\n' +
    `🔑 <b>Telegram Chat ID</b>\n${code(id)}\n\nส่ง ID นี้ให้เจ้าของบอตเพื่อลงทะเบียน\n` +
    'เมื่อลงทะเบียนแล้ว พิมพ์ /start เพื่อเริ่มใช้งาน';
}

export function help(owner: boolean): string {
  return '📖 <b>คู่มือการใช้งาน</b>\n\n🏸 <b>การจองสนาม</b>\n' +
    '/book — จองทุกบัญชีในรอบ 12:00 น. ถัดไป\n/cancel — ยกเลิกคำขอที่รอดำเนินการ\n/status — ดูผลล่าสุด' +
    divider + cronMenu + divider + '👤 <b>จัดการบัญชี</b>\n/start — ดูบัญชีทั้งหมด\n/add — เพิ่มบัญชีใหม่\n' +
    '/useredit — แก้ไขสนามหรือเวลา\n/help — ดูคู่มือ' + (owner ? divider + userMenu : '') +
    divider + '💡 ระบบเริ่มจองเวลา 12:00 น. และแจ้งผลในแชตนี้';
}

export const cronMenu = '⏰ <b>จองอัตโนมัติ</b>\n/cron on — เปิดใช้งาน\n/cron off — ปิดใช้งาน\n/cron status — ดูสถานะ';
export const userMenu = '👑 <b>จัดการผู้ใช้</b>\n\n👥 /user list — ดูผู้ใช้ทั้งหมด\n➕ /user add — เพิ่มผู้ใช้ใหม่';
export const skipped = '⏭ <b>ข้ามการจองรอบ 12:00 น.</b>\n\nคุณปิดจองอัตโนมัติไว้\n\n/cron on — เปิดใช้งานอีกครั้ง';
export const unregistered = '🔒 คุณยังไม่ได้ลงทะเบียน พิมพ์ /start เพื่อดูวิธีลงทะเบียน';

export function cronStatus(on: boolean, owner: boolean): string {
  return '⏰ <b>ตั้งค่าจองอัตโนมัติ</b>\n\n' + (on
    ? '🟢 <b>เปิดใช้งาน</b>\n\n📅 ทุกวัน เวลา 12:00 น.\nไม่ต้องส่ง /book ทุกวัน\n\n/cron off — ปิดใช้งาน'
    : '⚪ <b>ปิดใช้งาน</b>\n\n' + (owner
      ? 'ระบบจะข้ามบัญชีของคุณในรอบ 12:00 น. และแจ้งเมื่อข้ามรอบ'
      : 'เลือกจองเฉพาะวันที่ต้องการได้\n/book — จองรอบถัดไป') + '\n\n/cron on — เปิดจองอัตโนมัติ');
}

export function users(all: User[]): string {
  const count = all.reduce((sum, u) => sum + u.accounts.length, 0);
  return `👥 <b>รายชื่อผู้ใช้</b>\n\n${all.length} คน · ${count} บัญชี` + divider +
    all.map(u => `${u.role === 'owner' ? '👑' : '👤'} <b>${escapeHtml(u.display_name)}</b>\n` +
      `${code(u.chat_id)} · ${u.role === 'owner' ? 'Owner' : 'Friend'}\n🏸 ${u.accounts.length} บัญชี` +
      (u.pending_booking ? '\n⏳ รอจองรอบถัดไป' : '')).join('\n\n') + divider + '➕ /user add — เพิ่มผู้ใช้';
}

export const cancel = '\n\n/cancel — ยกเลิก';
export const confirm = divider + 'พิมพ์ <b>ยืนยัน</b> หรือ <b>y</b> เพื่อบันทึก\nข้อความอื่นจะยกเลิกรายการ';
export function step(title: string, n: number, total = 4): string {
  const dots = Array.from({ length: total }, (_, i) => i < n ? '●' : '○').join(' ');
  return `<b>${title}</b>\n${code(dots)}　${n}/${total}\n\n`;
}
export const add = (n: number) => step('➕ เพิ่มบัญชีใหม่', n, 5);
export const addUser = (n: number) => step('👥 เพิ่มผู้ใช้ใหม่', n);
export const edit = (n: number) => step('✏️ แก้ไขบัญชี', n);

export function choices(items: string[], current?: string): string {
  return items.map((item, i) => `${code(i + 1)}　${timeRange(item).replace(/^แบดมินตัน\s*/, 'แบดมินตัน ')}` +
    (item === current ? '　← ปัจจุบัน' : '')).join('\n') +
    `\n\nส่งหมายเลข 1–${items.length} เพื่อเลือก` + cancel;
}

export function accountChoices(accounts: Account[]): string {
  return accounts.map((a, i) => `${code(i + 1)}　${code(a.username)}\n　 ${courtName(a.court)} · ${timeRange(a.slot)}`)
    .join('\n\n') + '\n\nส่งหมายเลขบัญชีเพื่อเลือก' + cancel;
}

export function account(username: string, court: string | undefined, slot: string, password = false): string {
  return `👤 ${code(username)}\n` + (password ? '🔒 รหัสผ่าน　••••••••\n' : '') +
    `🏸 ${courtName(court)}\n🕒 ${timeRange(slot)}`;
}

export function saveError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const translations: [RegExp, string][] = [
    [/^user with chat_id=.* already exists/, 'Chat ID นี้ลงทะเบียนแล้ว'],
    [/^user with telegram_id=.* already exists/, 'บัญชี Telegram นี้ลงทะเบียนแล้ว'],
    [/^owner already exists/, 'ระบบมีเจ้าของบอตแล้ว และรองรับเพียงคนเดียว'],
    [/^account with username=.* already exists/, 'เพิ่มบัญชีนี้ไว้แล้ว กรุณาเลือกบัญชีอื่น'],
    [/^user with chat_id=.* not found/, 'ไม่พบผู้ใช้ในระบบ'],
    [/^account with username=.* not found/, 'ไม่พบบัญชีนี้ในระบบ'],
  ];
  return '❌ <b>บันทึกข้อมูลไม่สำเร็จ</b>\n\n' +
    (translations.find(([pattern]) => pattern.test(message))?.[1] ?? 'กรุณาตรวจสอบข้อมูลแล้วลองใหม่อีกครั้ง');
}
