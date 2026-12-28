// src/server/testResultsNotices.ts
//
// One-off test: build the post-run DM formats the same way runScheduledBooking()
// does in bot.ts and actually send them to the owner via Telegram. The cron
// only fires these messages at 12:00 (and per-user results depend on a real
// booking run), so without this test we'd never know if the format broke until
// noon.
//
// Verifies:
//   - .env loads (TELEGRAM_BOT_TOKEN present)
//   - users.json loads and the owner can be resolved
//   - sendTelegramMessage() works from this host (IPv4, timeouts OK)
//   - formatResultsForUser() renders correctly (per-user DM)
//   - formatSummaryForOwner() renders correctly (cross-user owner DM)
//   - only a verified PASS gets a green check, including in /status
//
// Run:  npm run bot:test-results
//
// Does NOT touch the cron, does NOT touch the booking engine.

import * as dotenv from 'dotenv';
import * as dns from 'dns';
import assert from 'node:assert/strict';
import { formatAccountResults, formatResultsForUser, formatSummaryForOwner, toAccountResult } from './resultNotices';

// Force IPv4 for Telegram — same workaround as bot.ts. Without this the
// outbound fetch may hang for 15s on IPv6 SYN timeout before falling back.
dns.setDefaultResultOrder('ipv4first');

import { getOwner } from './userStore';
import type { AccountResult } from './userStore';
import { sendTelegramMessage } from './telegramSend';

dotenv.config();

/** Build synthetic results that exercise confirmed and unconfirmed PASS, FAIL and ERROR. */
function fakeResults(): AccountResult[] {
  return [
    {
      username: '670910088',
      court: 'แบดมินตัน1',
      slot: '17:30_18:30',
      status: 'PASS',
      verified: true,
      fail_reason: null,
      court_booked: 'แบดมินตัน1',
      duration_ms: 1234,
    },
    {
      username: '670910321',
      court: 'แบดมินตัน1',
      slot: '18:30_19:30',
      status: 'FAIL',
      fail_reason: 'ทั้ง 2 สนามเต็ม',
      court_booked: null,
      duration_ms: 2100,
    },
    {
      username: '670910478',
      court: 'แบดมินตัน4',
      slot: '19:30_20:30',
      status: 'PASS',
      verified: false,
      fail_reason: null,
      court_booked: 'แบดมินตัน4',
      duration_ms: 1450,
    },
    {
      username: '670911373',
      court: 'แบดมินตัน1',
      slot: '21:30_22:30',
      status: 'ERROR',
      fail_reason: 'page.goto timeout 20000ms',
      court_booked: null,
      duration_ms: 20000,
    },
  ];
}

async function main(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error('❌ TELEGRAM_BOT_TOKEN missing in .env');
    process.exit(1);
  }
  console.log(`Token: ${token.slice(0, 10)}... (len=${token.length})`);

  const owner = getOwner();
  if (!owner) {
    console.error('❌ No owner (role="owner") found in config/users.json');
    process.exit(1);
  }
  console.log(
    `Owner: ${owner.display_name}  chat_id=${owner.chat_id}  ` +
      `accounts=${owner.accounts.length}`
  );

  // --- Notification 1: per-user results DM (formatResultsForUser) ---
  const userResults = fakeResults();
  const userText = formatResultsForUser(owner.display_name, userResults, 'prewarm', 6789);
  console.log('--- per-user results DM ---');
  console.log(userText);
  console.log('---------------------------');
  if (userText.length < 100 || userText.length > 1500) {
    console.error(`❌ user results length ${userText.length} outside expected [100, 1500]`);
    process.exit(1);
  }
  console.log(`  ✅ length = ${userText.length} chars`);

  // --- Notification 2: cross-user owner summary DM (formatSummaryForOwner) ---
  const allResults: { user: string; accounts: AccountResult[]; owner?: boolean }[] = [
    { user: owner.display_name, accounts: userResults, owner: true },
    {
      user: 'Friend',
      accounts: [
        {
          username: 'friend_acct_1',
          court: 'แบดมินตัน2',
          slot: '16:30_17:30',
          status: 'PASS',
          verified: true,
          fail_reason: null,
          court_booked: 'แบดมินตัน2',
          duration_ms: 900,
        } as AccountResult,
      ],
    },
  ];
  const summaryText = formatSummaryForOwner(allResults);
  console.log('--- owner summary DM ---');
  console.log(summaryText);
  console.log('------------------------');
  if (summaryText.length < 100 || summaryText.length > 1500) {
    console.error(`❌ summary length ${summaryText.length} outside expected [100, 1500]`);
    process.exit(1);
  }
  console.log(`  ✅ length = ${summaryText.length} chars`);

  const statusText = formatAccountResults(JSON.parse(JSON.stringify(userResults)));
  for (const text of [userText, statusText, summaryText]) {
    assert.match(text, /<code>670910088<\/code>/);
    assert.match(text, /🟡.*ยังไม่ยืนยัน.*670910478/s);
    assert.ok(!text.includes('สนาม 4'), 'unverified PASS must not claim a court');
    assert.match(text, /จองไม่สำเร็จ(?: ·)? 1/);
    assert.match(text, /เกิดข้อผิดพลาด(?: ·)? 1/);
  }
  assert.ok(userText.includes('ยืนยันแล้ว 1/4'));
  assert.ok(summaryText.includes('ยืนยันแล้ว 2/5'));
  assert.ok(summaryText.includes('40%'));
  assert.ok(formatSummaryForOwner([{ user: 'A&B', accounts: [userResults[0]] }]).includes('A&amp;B'));
  assert.ok(formatResultsForUser('name', [userResults[0]], 'standard', 11000).includes('จองสนามสำเร็จ'));
  assert.ok(formatAccountResults([{ ...userResults[1], fail_reason: '<err>&' }]).includes('&lt;err&gt;&amp;'));
  const allVerified = formatSummaryForOwner([{ user: 'Owner', owner: true, accounts: [userResults[0]] }]);
  assert.match(allVerified, /100%/);
  assert.ok(!allVerified.includes(userResults[0].username), 'compact summary for a fully verified batch');
  const dry = { ...userResults[0], status: 'DRY-RUN' as const };
  assert.match(formatResultsForUser('name', [dry], 'standard', 0), /◉ .*สนาม 1/);
  assert.doesNotMatch(formatSummaryForOwner([{ user: 'name', accounts: [dry] }]), /✅|100%/);
  const pass = {
    ...userResults[0], status: 'PASS' as const, triggered_at: '2026-12-27T05:00:00Z',
    court_attempted: userResults[0].court, screenshot: '', attempts: [],
  };
  const verification = {
    checked_at: '2026-12-27T05:00:10Z', wipe_detected_at: null,
    first_wave_status: 'FAIL' as const, hold_submits: 1,
    row: { court: pass.court, slot: pass.slot, no: '1' },
  };
  assert.equal(toAccountResult({ ...pass, verification }).verified, true);
  assert.equal(toAccountResult({ ...pass, verification: { ...verification, row: null } }).verified, false);
  assert.equal(toAccountResult({ ...pass, verification: { ...verification, checked_at: null } }).verified, false);
  assert.equal(toAccountResult(pass).verified, false);
  assert.ok(formatAccountResults([{ ...userResults[0], verified: undefined }]).includes('🟡'));

  // --- Send both to Telegram (each as a separate DM, labeled for the test) ---
  try {
    await sendTelegramMessage(
      owner.chat_id,
      '🧪 <b>ทดสอบผลการจอง</b>\n\n' + userText, { parseMode: 'HTML' }
    );
    console.log('✅ Per-user results DM delivered');
    await sendTelegramMessage(
      owner.chat_id,
      '🧪 <b>ทดสอบสรุปผลรวม</b>\n\n' + summaryText, { parseMode: 'HTML' }
    );
    console.log('✅ Owner summary DM delivered');
  } catch (err) {
    console.error(`❌ Send failed: ${err}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`❌ Unhandled error: ${err}`);
  process.exit(1);
});
