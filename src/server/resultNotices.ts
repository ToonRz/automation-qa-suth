import { bySlot, code, courtName, divider, escapeHtml, timeRange } from './telegramFormat';
import type { BookingResult } from '../bookingFlow';
import type { AccountResult } from './userStore';

/** Keep the engine status intact. Only a final list read with this account's
 * row is evidence for a green check, including after a successful re-book. */
export function toAccountResult(r: BookingResult): AccountResult {
  return {
    username: r.username,
    court: r.court_attempted,
    slot: r.slot,
    status: r.status,
    verified: r.status === 'PASS' ? !!(r.verification?.checked_at && r.verification.row) : undefined,
    fail_reason: r.fail_reason,
    court_booked: r.court_booked,
    duration_ms: r.duration_ms,
  };
}

function category(a: AccountResult) {
  return a.status === 'PASS' ? (a.verified === true ? 'confirmed' : 'unknown') : a.status;
}

function group(accounts: AccountResult[]) {
  const groups: Record<ReturnType<typeof category>, AccountResult[]> = {
    confirmed: [], unknown: [], FAIL: [], ERROR: [], 'DRY-RUN': [],
  };
  for (const a of accounts) groups[category(a)].push(a);
  return groups;
}

const icons = { confirmed: '✅', unknown: '🟡', FAIL: '❌', ERROR: '⚠️', 'DRY-RUN': '◉' };

function reason(a: AccountResult): string {
  const raw = a.fail_reason ?? '';
  if (a.status === 'DRY-RUN') return a.court ? courtName(a.court) : 'จำลองเท่านั้น';
  if (/^no available \(court, slot\) within/.test(raw)) return 'ไม่พบสนามว่างภายในเวลาที่กำหนด';
  if (/^deep-prewarm:/.test(raw)) return 'เตรียมหน้าจองไม่สำเร็จ กรุณาตรวจสอบหน้าเว็บ';
  if (/already booked today/i.test(raw)) return 'มีรายการจองวันนี้อยู่แล้ว';
  if (/^slot .* ไม่ว่างในทุกสนาม/.test(raw)) return 'เต็มทุกสนาม';
  if (/^login failed/.test(raw)) return 'เข้าสู่ระบบไม่สำเร็จ';
  const timeout = raw.match(/^timeout: ไม่จบภายใน (\d+)s/);
  if (timeout) return `เกินเวลารอ ${timeout[1]} วินาที ยังไม่ทราบผล กรุณาตรวจสอบหน้าเว็บ`;
  const late = raw.match(/^missed-deadline: dispatch started (\d+)ms/);
  if (late) return `เริ่มช้า ${(+late[1] / 1000).toFixed(2)} วินาที ข้ามรอบโดยไม่จองย้อนหลัง`;
  if (/timeout/i.test(raw)) return 'หมดเวลารอการตอบกลับ กรุณาตรวจสอบหน้าเว็บ';
  return escapeHtml(raw.split('\n')[0].slice(0, 120)) || 'ไม่ทราบสาเหตุ';
}

function booked(a: AccountResult): string {
  return a.court_booked ? courtName(a.court_booked) : 'ยืนยันแล้ว';
}

export function formatAccountResults(accounts: AccountResult[]): string {
  return formatGroups(group(accounts), accounts.length);
}

function formatGroups(g: ReturnType<typeof group>, total: number): string {
  const sections: string[] = [];
  if (g.confirmed.length) {
    sections.push(`✅ <b>จองสำเร็จ · ${g.confirmed.length}</b>\n\n` +
      bySlot(g.confirmed, a => `<b>${booked(a)}</b> · ${code(a.username)}`));
  }
  const labels = { unknown: 'ยังไม่ยืนยัน', FAIL: 'จองไม่สำเร็จ', ERROR: 'เกิดข้อผิดพลาด', 'DRY-RUN': 'จำลองการจอง' };
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    const list = g[key];
    if (!list.length) continue;
    sections.push(`${icons[key]} <b>${labels[key]} · ${list.length}</b>\n\n` +
      list.map(a => `${code(a.username)} · ${timeRange(a.slot)}` +
        (key === 'unknown' ? '' : `\n↳ ${reason(a)}`)).join('\n\n'));
  }
  if (g.confirmed.length && g.FAIL.length && !g.unknown.length && !g.ERROR.length) {
    sections.push(`✅ สำเร็จ ${g.confirmed.length}　❌ ไม่สำเร็จ ${g.FAIL.length}`);
  }
  if (g.unknown.length || g.ERROR.length) {
    sections.push('🔍 กรุณาตรวจสอบรายการที่ยังไม่ยืนยันหรือเกิดข้อผิดพลาดในหน้าเว็บจองสนาม');
  } else if (g.FAIL.length === total && total) {
    sections.push('💡 เปลี่ยนช่วงเวลาจองได้ที่ /useredit');
  }
  return sections.join('\n\n');
}

export function formatResultsForUser(
  displayName: string,
  accounts: AccountResult[],
  _mode: 'prewarm' | 'standard',
  totalMs: number
): string {
  const g = group(accounts);
  const n = accounts.length;
  const duration = `⏱ ${(totalMs / 1000).toFixed(2)} วินาที`;
  if (n === 1) {
    const a = accounts[0];
    const details = `👤 ${code(a.username)}\n🕒 <b>${timeRange(a.slot)} น.</b>`;
    if (g.confirmed.length) return `🎉 <b>จองสนามสำเร็จ</b>\n\n🏸 <b>${booked(a)}</b>\n${details}\n${duration}\n\n✅ ตรวจสอบรายการจองแล้ว`;
    if (g.FAIL.length) return `❌ <b>จองสนามไม่สำเร็จ</b>\n\n${details}\n\n<b>สาเหตุ</b>\n${reason(a)}\n\n💡 เปลี่ยนช่วงเวลาได้ที่ /useredit`;
  }
  if (n && g['DRY-RUN'].length === n) {
    return `👤 ${escapeHtml(displayName)}\n\n` +
      accounts.map(a => `◉ ${code(a.username)} · ${reason(a)} · ${timeRange(a.slot)}`).join('\n') +
      `\n\n🏸 จำลองการจอง ${n} บัญชี`;
  }
  const all = n > 0 && g.confirmed.length === n;
  const title = all ? '🎉 จองสำเร็จครบทุกบัญชี' : n && g.FAIL.length === n ? '😔 วันนี้จองไม่สำเร็จ' : '🏸 ผลการจองสนาม';
  const count = g['DRY-RUN'].length ? `${n} บัญชี` : `ยืนยันแล้ว ${g.confirmed.length}/${n} บัญชี`;
  return `<b>${title}</b>\n\n👤 ${escapeHtml(displayName)}\n<b>${count}</b> · ${duration}` +
    divider + formatGroups(g, n) + (all ? divider + '🏸 ยืนยันรายการจองครบแล้ว เจอกันที่สนามครับ!' : '');
}

export function formatSummaryForOwner(allResults: { user: string; accounts: AccountResult[]; owner?: boolean }[]): string {
  const accounts = allResults.length === 1 ? allResults[0].accounts : allResults.flatMap(r => r.accounts);
  const n = accounts.length;
  const g = group(accounts);
  const ok = g.confirmed.length;
  const all = n > 0 && ok === n;
  const pct = n ? Math.round(100 * ok / n) : 0;
  const bars = Math.round(pct / 10);
  const title = g['DRY-RUN'].length ? '🧪 สรุปการจำลอง' : all ? '🏆 จองสำเร็จครบทุกบัญชี' : '📊 สรุปการจองรอบ 12:00 น.';
  const progress = g['DRY-RUN'].length ? `◉ จำลองการจอง ${g['DRY-RUN'].length} บัญชี` :
    `<b>ยืนยันแล้ว ${ok}/${n} บัญชี</b>\n${code('█'.repeat(bars) + '░'.repeat(10 - bars))} <b>${pct}%</b>`;
  const counts = all || (n && g['DRY-RUN'].length === n) ? '' : `\n\n🟡 ยังไม่ยืนยัน ${g.unknown.length}\n❌ จองไม่สำเร็จ ${g.FAIL.length}\n⚠️ เกิดข้อผิดพลาด ${g.ERROR.length}`;
  const users = allResults.map(r => {
    const count = all ? r.accounts.length : r.accounts.filter(a => category(a) === 'confirmed').length;
    const score = g['DRY-RUN'].length ? `${r.accounts.length} บัญชี` : `${count}/${r.accounts.length}`;
    const label = `${r.owner ? '👑' : '👤'} <b>${escapeHtml(r.user)}</b> · ${score}`;
    if (all) return label + ' ✅';
    return label + '\n' + r.accounts.map(a => {
      const key = category(a);
      const detail = key === 'confirmed' ? booked(a) : key === 'unknown' ? 'ยังไม่ยืนยัน' : reason(a);
      return `${icons[key]} ${code(a.username)} · ${detail}`;
    }).join('\n');
  });
  const check = [...g.unknown, ...g.ERROR];
  const footer = check.length ? divider + `🔍 <b>ต้องตรวจสอบเพิ่มเติม ${check.length} บัญชี</b>\n` +
    check.map(a => code(a.username)).join(' · ') : '';
  return `<b>${title}</b>\n\n👥 ${allResults.length} ผู้ใช้ · ${n} บัญชี\n\n` +
    progress + counts + divider + users.join(all ? '\n' : '\n\n') + footer;
}
