// src/server/bookingEngine.ts
// The bot's booking engine. ONE batch run covers every user's accounts (single
// browser, one isolated context per account, one Promise.all dispatch at the
// tick — fair race for everyone; BR-01/02 only forbid reusing a *context*).
//
// Per-account prewarm state, degraded gracefully:
//
//   page-ready   — logged in + (court, slot) pre-selected at T-lead. Noon
//                  fires the submit immediately (~50ms in fetch mode).
//   login-ready  — logged in, parked on booking.php, but pre-select was
//                  impossible (the 11:55 dropdown still reflects YESTERDAY's
//                  bookings — the server resets at 12:00 — so fully-booked
//                  courts have no <option>). Noon injects the cached court id
//                  and POSTs, or reloads once when no id is cached.
//   needs-standard — login redirected to reservations.php (account already
//                  holds a booking). Standard path at noon reports it.
//   failed       — login/navigation broke. Retried every RETRY_INTERVAL_MS
//                  until T-RETRY_STOP_BEFORE_MS; whatever is still failed
//                  falls back to the standard full-login path at noon.
//
// Modes (bot.ts picks): DEEP_PREWARM=0 → skip prewarm entirely, runStandard at
// noon (kill-switch). Anything else → runPrewarmedBatch. The old shallow
// prewarm (fill login form, don't submit) was removed — login-ready strictly
// dominates it.
//
// Cleanup (contexts + browser) is DETACHED: it starts after the results are
// returned, with per-step timing logs and a 30s hang watchdog
// (closeWithTiming). On 2026-08-22 the teardown was where ~11 minutes
// disappeared between "all bookings done" and "results DM'd" — it can no
// longer block reporting, and the logs will name the culprit if it recurs.

import { Browser, BrowserContext, Page, chromium } from 'playwright';
import {
  bookOneAccount,
  closeWithTiming,
  submitVia,
  Account,
  BookingResult,
  FlowOptions,
  getBadmintonCourts,
  fetchAllReservedTimes,
  buildCourtPriority,
} from '../bookingFlow';
import { getCourtId, updateCourtIds } from '../courtIdCache';
import { waitUntilLocalTimestamp } from '../localClock';
import { WipeGuard, fetchReservationSnapshot, wipeGuardEnabled } from '../wipeGuard';
import { COURTS } from './configLoader';
import { bangkokDate, formatResultLine, screenshotsBaseDir } from './runReport';
import { bySlot, code } from './telegramFormat';
import { sendTelegramMessage } from './telegramSend';
import { getOwner } from './userStore';
import * as path from 'path';

const LOGIN_URL = 'https://susport.sc.su.ac.th/login.php';

/** How many ms BEFORE targetTime the prewarm fires. Read lazily so callers
 *  (rehearse) can set PREWARM_LEAD_SEC before the first call, not before
 *  module load. Default 300s = 11:55 for a 12:00 target. */
export function prewarmLeadMs(): number {
  return Number(process.env.PREWARM_LEAD_SEC ?? '300') * 1000;
}

// Transient-failure retry cadence inside the prewarm window.
const RETRY_INTERVAL_MS = 30_000;
const RETRY_STOP_BEFORE_MS = 40_000; // no retry starts after T-40s
/** Share of the REMAINING prewarm window one round (the initial pass or a
 *  retry) may consume before it is abandoned.
 *
 *  The per-step Playwright timeouts do NOT bound a round: on 2026-08-31 every
 *  goto capped out at 20s as designed, yet Phase 1 still ran 10m11s, because
 *  tearing down 17 dead contexts serialized on the single CDP pipe. The round
 *  ended 5m past noon, so the retry loop below found its deadline long gone and
 *  never ran once.
 *
 *  A fraction, not a fixed budget, because the two things it trades off both
 *  scale with the window: leave enough for at least one retry, but stay far
 *  clear of a healthy round (17 accounts took 10.9s / 12.1s / 16.5s / 21.4s on
 *  2026-08-23..27). At the production 300s lead a round gets ~130s — 6x the
 *  worst good run — and each retry takes half of whatever is left after it. */
const PREWARM_ROUND_BUDGET_FRACTION = 0.5;
/** Floor for the above, so a short rehearsal lead still gets a usable round. */
const PREWARM_ROUND_MIN_MS = 30_000;

/** Deadline for the round starting now, never past `retryDeadline` (T-40s). */
function roundDeadline(retryDeadline: number): number {
  const now = Date.now();
  const remaining = retryDeadline - now;
  if (remaining <= 0) return now;
  const budget = Math.max(
    PREWARM_ROUND_MIN_MS,
    Math.floor(remaining * PREWARM_ROUND_BUDGET_FRACTION)
  );
  return Math.min(now + budget, retryDeadline);
}
/** Launch ceiling for the fresh browser that replaces the prewarm one after
 *  a total outage (B3). Never allowed to run past the tick either. */
const FRESH_BROWSER_LAUNCH_TIMEOUT_MS = 20_000;
/** How far before targetTime the total-outage DM fires. Armed on the WALL CLOCK
 *  rather than after Phase 1 — the run where this alert matters most is exactly
 *  the run where Phase 1 does not return in time to send it. */
const OUTAGE_ALERT_BEFORE_MS = 240_000; // T-4m

// ---------- same-slot de-confliction (2026-08-23 incident) ----------
//
// On the first live run, every account independently targeted "first priority
// court with my slot open" — so ALL same-slot accounts fired at แบดมินตัน3.
// 10/17 first POSTs were wasted racing our own siblings, and the server
// ACCEPTED two duplicate (court, slot) rows and later deleted one of each
// pair — and it deleted the EARLIER order number (#278/#277 gone, #286/#288
// kept), i.e. duplicate resolution is a coin flip we cannot rely on.
//
// Fix: accounts sharing the same slot each get the court-priority list ROTATED
// by their position in the group — member 0 starts at priority[0], member 1 at
// priority[1], … wrapping. One mechanism drives everything: the prewarm
// pre-select, the noon fast submit, the login-ready cached-id pick, and the
// retry loop order (so retries spread instead of re-colliding too). Every list
// is still the full court set, so §3.4 coverage is unchanged — only the
// STARTING POINT differs per account.

/** Preserve input order within each slot, assigning accounts that still
 *  need a fresh login last. Results always use the original account indices. */
export function computeSlotRotations(accounts: Account[], deferred: ReadonlySet<number> = new Set()): number[] {
  const nextInGroup = new Map<string, number>();
  const rotations = new Array<number>(accounts.length);
  for (const late of [false, true]) {
    accounts.forEach(({ slot }, i) => {
      if (deferred.has(i) !== late) return;
      const k = nextInGroup.get(slot) ?? 0;
      rotations[i] = k;
      nextInGroup.set(slot, k + 1);
    });
  }
  return rotations;
}

/** The full priority list rotated to start at index k (mod length). */
export function rotateCourts(priority: string[], k: number): string[] {
  const n = priority.length;
  if (n === 0) return [];
  const r = ((k % n) + n) % n;
  return [...priority.slice(r), ...priority.slice(0, r)];
}

// If the engine wakes up this far past the tick, the slot race is already
// lost — surface a clear FAIL instead of probing for 30s per account.
const DRIFT_SKIP_MS = 30_000;

/** Ceiling on one account's booking after dispatch (Phase 3 and runStandard).
 *  A healthy run settles every account in ≤ 8s; 90s leaves room for a full
 *  standard-path login against a slow server (user-approved, Q-A1). On
 *  2026-09-11/15 Chrome stopped answering and results trailed noon by 12 and
 *  51 minutes — with this the DM goes out at T+90s at the latest. */
export const ACCOUNT_SETTLE_BUDGET_MS = 90_000;

type PrewarmStatus = 'page-ready' | 'login-ready' | 'needs-standard' | 'failed';

interface PrewarmedAccount {
  account: Account;
  context: BrowserContext | null;
  page: Page | null;
  status: PrewarmStatus;
  courtLabel?: string;
  courtValue?: string;
  /** From the prewarm availability probe (PRE-reset data): is the account's
   *  slot open on at least one priority/safety-net court? Informational only —
   *  see the heads-up below. undefined when the probe didn't run. */
  slotOpenSomewhere?: boolean;
  error?: string;
}

/** Prewarm state the dispatch was built from (§7 report). */
export interface PrewarmTallies {
  page_ready: number;
  login_ready: number;
  needs_standard: number;
  failed: number;
  retry_rounds: number;
}

export interface EngineResult {
  results: BookingResult[];
  mode: 'prewarm' | 'standard';
  total_ms: number;
  /** When the dispatch started (the tick, or the drift-guard SKIP decision). */
  fired_at: string;
  /** fired_at − target; null when the engine was given no target (runStandard). */
  drift_ms: number | null;
  /** Prewarm tallies at dispatch; null for runStandard. */
  prewarm: PrewarmTallies | null;
}

export interface BatchOptions {
  dryRun?: boolean;
  /** Called once per account, in dispatch order, the moment its booking
   *  settles — lets bot.ts DM each user as soon as THEIR slice completes
   *  instead of waiting for the whole batch. Never throws into the engine. */
  onAccountSettled?: (index: number, result: BookingResult) => void;
  /** Rehearsal: suppress the Telegram heads-up DM. */
  suppressAlerts?: boolean;
  /** An account that blew ACCOUNT_SETTLE_BUDGET_MS was already reported as
   *  ERROR via onAccountSettled; this receives its real result once the
   *  booking finally finishes (report only — no second DM). */
  onAccountLate?: (index: number, result: BookingResult) => void;
  /** Called once the dispatch has happened — right after every submit is in
   *  flight, or at the drift-guard SKIP (which counts as dispatched: the
   *  users get a missed-deadline result). Never before a submit. */
  onDispatched?: (info: { fired_at: string; drift_ms: number | null; skipped: boolean }) => void;
}

function notifyDispatched(
  opts: BatchOptions,
  info: { fired_at: string; drift_ms: number | null; skipped: boolean }
): void {
  try {
    opts.onDispatched?.(info);
  } catch {
    /* callback errors must not affect the batch */
  }
}

/**
 * Race one account's booking against ACCOUNT_SETTLE_BUDGET_MS. If the budget
 * wins, the account settles NOW as ERROR ("outcome unknown") so its DM is not
 * held hostage; the booking keeps running detached — its own finally still
 * closes its context (BR-04) — and its real result is logged as
 * `[result-late]` and handed to `onLate`. Called right after bookOneAccount()
 * has dispatched its submit, so it adds nothing before the POST.
 */
function settleWithinBudget(
  work: Promise<BookingResult>,
  account: Account,
  courtAttempted: string,
  onLate: (result: BookingResult) => void
): Promise<BookingResult> {
  const startedAt = new Date();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const budget = new Promise<BookingResult>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      const secs = ACCOUNT_SETTLE_BUDGET_MS / 1000;
      console.warn(
        `[bookingEngine] ${account.username} did not settle within ${secs}s — ` +
          `reporting ERROR (real outcome unknown)`
      );
      resolve({
        username: account.username,
        triggered_at: startedAt.toISOString(),
        court_attempted: courtAttempted,
        court_booked: null,
        slot: account.slot,
        status: 'ERROR',
        fail_reason: `timeout: ไม่จบภายใน ${secs}s — ผลจริงไม่ทราบ ให้เช็ค reservations.php`,
        screenshot: '',
        duration_ms: ACCOUNT_SETTLE_BUDGET_MS,
        attempts: [],
      });
    }, ACCOUNT_SETTLE_BUDGET_MS);
  });
  work.then(
    (r) => {
      if (timer) clearTimeout(timer);
      if (!timedOut) return;
      console.log(formatResultLine(r, '[result-late]'));
      try {
        onLate(r);
      } catch {
        /* callback errors must not affect the batch */
      }
    },
    () => {
      if (timer) clearTimeout(timer);
    }
  );
  return Promise.race([work, budget]);
}

/**
 * Run `teardown` once every dispatched booking has really finished. After a
 * healthy run they all have, so this is immediate. When the settle budget
 * cut some accounts loose, closing their pages/browser now would kill the
 * very work whose real outcome `[result-late]` is waiting for — the teardown
 * waits for it instead (the batch's results were already returned).
 */
function afterInFlight(inFlight: Promise<unknown>[], teardown: () => void): void {
  void Promise.allSettled(inFlight).then(() => teardown());
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The batch's post-noon wipe guard (src/wipeGuard.ts), or undefined for dry
 * runs and WIPE_GUARD=0. Built BEFORE the tick — its first poll is at FIRE+1s,
 * so nothing new sits between 12:00:00.000 and the submits.
 */
function makeWipeGuard(
  accounts: Account[],
  rotations: number[],
  fireAt: number,
  opts: BatchOptions
): WipeGuard | undefined {
  if (opts.dryRun || !wipeGuardEnabled()) return undefined;
  return new WipeGuard({
    fireAt,
    courtOrder: COURTS,
    members: accounts.map((a, i) => ({ username: a.username, slot: a.slot, rotation: rotations[i] })),
  });
}

/** Rehearsal only: read the live reservations list once through a prewarmed
 *  page, so a dry run proves the wipe guard can parse today's layout. */
async function probeReservationsList(entries: PrewarmedAccount[]): Promise<void> {
  if (!wipeGuardEnabled()) return;
  const page = entries.find((e) => e.page && !e.page.isClosed())?.page;
  if (!page) return;
  const snap = await fetchReservationSnapshot(page);
  if (snap) {
    console.log(
      `[wipe] rehearsal probe: reservations.php readable — ${snap.rows.length} row(s) ` +
        `in ${snap.receivedAt - snap.issuedAt}ms`
    );
  } else {
    console.warn(
      '[wipe] rehearsal probe: reservations.php NOT readable — the noon guard would see no list'
    );
  }
}

/** Screenshots go to `<SCREENSHOTS_DIR>/<YYYY-MM-DD>/` (Bangkok date of
 *  `runDate`), so one day's `<username>.png` no longer overwrites the last. */
function baseFlowOptions(browser: Browser, opts: BatchOptions, runDate: Date): FlowOptions {
  return {
    browser,
    courtPriority: COURTS,
    screenshotsDir: path.join(screenshotsBaseDir(), bangkokDate(runDate)),
    dryRun: opts.dryRun,
  };
}

/**
 * One account's in-flight prewarm, shared with prewarmRound so a round that
 * is CUT can close the context right away. On 2026-09-15 cut rounds only
 * dropped their results: 51 prewarm contexts kept running (or hanging) inside
 * the one Chrome that Phase 3 then had to use, and took 18 minutes to close.
 */
interface PrewarmTicket {
  username: string;
  context: BrowserContext | null;
  cancelled: boolean;
  closeIssued: boolean;
}

/** Close a ticket's context — detached, timed, at most once. */
function closeTicket(t: PrewarmTicket): void {
  if (t.closeIssued || !t.context) return;
  t.closeIssued = true;
  const ctx = t.context;
  void closeWithTiming(`prewarm ctx ${t.username}`, () => ctx.close());
}

/**
 * Prewarm ONE account: fresh context → login → booking.php → try to
 * pre-select (court, slot). Never throws; failures are encoded in `status`.
 *
 * `priority` is this account's ROTATED court list (de-confliction) — the
 * pre-select targets its first open entry, so same-slot accounts pre-select
 * different courts whenever the stale data allows it.
 *
 * The context is registered on `ticket` the moment it exists. If the round
 * is cut, prewarmRound closes it, and whatever this function is awaiting
 * throws into the catch below (the result is dropped anyway).
 */
async function prewarmOne(
  browser: Browser,
  account: Account,
  priority: string[],
  ticket: PrewarmTicket
): Promise<PrewarmedAccount> {
  let context: BrowserContext | null = null;
  try {
    context = await browser.newContext({ storageState: undefined });
    ticket.context = context;
    // Round cut while newContext was still pending — close it on arrival.
    if (ticket.cancelled) throw new Error('prewarm round cut before the context opened');
    const page = await context.newPage();
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.locator('input[name="username"]').fill(account.username);
    await page.locator('input[name="password"]').fill(account.password);
    await page.locator('input[type="submit"]').click();
    await page.waitForURL(/booking\.php|reservations\.php/, { timeout: 10000 });
    if (page.url().includes('reservations.php')) {
      // Already holds a booking — the standard path at noon reports it.
      return { account, context, page, status: 'needs-standard', error: 'reservations.php after login' };
    }

    // ---- Pre-select (may legitimately fail on stale-dropdown days) ----
    try {
      const courts = await getBadmintonCourts(page);
      updateCourtIds(courts); // teach the login-ready fast path its ids
      const courtValues = courts.map((c) => c.value);
      const reservedMap = await fetchAllReservedTimes(page, courtValues);
      const prioritized = buildCourtPriority(priority, courts);
      const slotOpenSomewhere = prioritized.some(
        (c) => !(reservedMap.get(c.value) ?? []).includes(account.slot)
      );
      const alt =
        prioritized.find((c) => !(reservedMap.get(c.value) ?? []).includes(account.slot)) ??
        prioritized[0];
      if (!alt) throw new Error('no badminton court in dropdown (stale pre-reset data)');
      await page.locator('select#court').selectOption({ label: alt.label }, { timeout: 5000 });
      await page.waitForFunction(
        () => {
          const s = document.querySelector('select#time');
          return !!s && s.children.length > 1;
        },
        // waitForFunction is (fn, arg, options) — options must be param 3. With
        // { timeout } in the arg slot Playwright silently used its 30s default,
        // which ate the prewarm window (16/17 pre-selects, 2026-08-26 rehearsal).
        undefined,
        { timeout: 5000 }
      );
      await page.locator('select#time').selectOption({ value: account.slot }, { timeout: 5000 });
      return {
        account,
        context,
        page,
        status: 'page-ready',
        courtLabel: alt.label,
        courtValue: alt.value,
        slotOpenSomewhere,
      };
    } catch (preSelectErr) {
      // Login worked — KEEP the live context/page and finish selection at
      // noon (inject from the court-id cache, or reload once).
      const message =
        preSelectErr instanceof Error ? preSelectErr.message : String(preSelectErr);
      return {
        account,
        context,
        page,
        status: 'login-ready',
        error: `pre-select failed: ${message.split('\n')[0]}`,
      };
    }
  } catch (err) {
    // Login/navigation broke — transient candidates (goto timeout, network).
    const message = err instanceof Error ? err.message : String(err);
    // DETACHED close. On a dead network context.close() hangs just like
    // browser.close() does (2026-08-26: 17 unbounded closes turned a 20s goto
    // timeout into a 12m24s prewarm). Bounding each close at 30s was still not
    // enough — on 2026-08-31 the 17 bounded closes serialized on the one CDP
    // pipe and cost ~10 minutes anyway, because this path AWAITED them. The
    // context is dead and this account's outcome is already decided, so nothing
    // here needs the close to finish: fire it and return. (No-op when a round
    // cut already closed it.)
    closeTicket(ticket);
    return { account, context: null, page: null, status: 'failed', error: message.split('\n')[0] };
  }
}

function tallies(entries: PrewarmedAccount[]): string {
  const count = (s: PrewarmStatus): number => entries.filter((e) => e.status === s).length;
  return (
    `${count('page-ready')} page-ready / ${count('login-ready')} login-ready / ` +
    `${count('needs-standard')} needs-standard / ${count('failed')} failed`
  );
}

function tallyCounts(entries: PrewarmedAccount[], retryRounds: number): PrewarmTallies {
  const count = (s: PrewarmStatus): number => entries.filter((e) => e.status === s).length;
  return {
    page_ready: count('page-ready'),
    login_ready: count('login-ready'),
    needs_standard: count('needs-standard'),
    failed: count('failed'),
    retry_rounds: retryRounds,
  };
}

/** One entry per account, all 'failed', created BEFORE any prewarm runs.
 *  Two things depend on this: the outage timer can read real partial state
 *  while a round is still in flight, and an account whose round never returns
 *  keeps an honest status — 'failed' routes it to the standard full-login path
 *  at noon, which is exactly what an unfinished prewarm deserves. */
function pendingEntries(accounts: Account[]): PrewarmedAccount[] {
  return accounts.map((account) => ({
    account,
    context: null,
    page: null,
    status: 'failed' as PrewarmStatus,
    error: 'prewarm did not finish before the round deadline',
  }));
}

/**
 * Prewarm the accounts at `idx` into `entries`, abandoning whatever has not
 * landed by `deadline`. Results are written per-account as they settle, so a
 * concurrent reader (the outage timer) sees progress rather than all-or-nothing.
 *
 * Late arrivals are DROPPED, not merged: once the round is sealed the dispatch
 * plan may already be built from `entries`, and swapping a live page in behind
 * it would race the tick.
 *
 * Sealing a cut round closes every unsettled account's context immediately
 * (detached) — before this returns, so the next retry round never starts
 * while the previous one's contexts are still open. A context whose
 * newContext() is still pending is closed the moment it arrives.
 *
 * Returns true when every account settled inside the budget.
 */
async function prewarmRound(
  browser: Browser,
  entries: PrewarmedAccount[],
  priorities: string[][],
  idx: number[],
  deadline: number
): Promise<boolean> {
  let sealed = false;
  let settled = 0;
  const done = idx.map(() => false);
  const tickets: PrewarmTicket[] = idx.map((i) => ({
    username: entries[i].account.username,
    context: null,
    cancelled: false,
    closeIssued: false,
  }));
  const tasks = idx.map((i, k) =>
    prewarmOne(browser, entries[i].account, priorities[i], tickets[k]).then((r) => {
      if (sealed) {
        closeTicket(tickets[k]); // late arrival — its context is closed (once)
        return;
      }
      entries[i] = r;
      settled += 1;
      done[k] = true;
    })
  );
  const complete = await Promise.race([
    Promise.all(tasks).then(() => true),
    sleep(Math.max(0, deadline - Date.now())).then(() => false),
  ]);
  sealed = true;
  if (!complete) {
    console.warn(
      `[bookingEngine] prewarm round CUT at deadline — ${settled}/${idx.length} settled, ` +
        `${idx.length - settled} left failed for the standard path`
    );
    let cancelled = 0;
    let opening = 0;
    tickets.forEach((t, k) => {
      if (done[k]) return;
      t.cancelled = true;
      if (t.context) {
        closeTicket(t);
        cancelled += 1;
      } else {
        opening += 1;
      }
    });
    console.warn(
      `[bookingEngine] prewarm round CUT — cancelled ${cancelled} in-flight context(s)` +
        (opening > 0 ? `, ${opening} still opening (closed on arrival)` : '')
    );
  }
  return complete;
}

/**
 * Best-effort informational DM to the owner when the PRE-reset data says some
 * accounts' slots are taken on every court. Since 12:00 wipes the data this
 * is a "today is contested" signal, NOT a prediction — the engine changes
 * nothing based on it (the old version demoted accounts to standard mode,
 * which acted on yesterday's data; that behavior was removed).
 */
async function sendPrewarmHeadsUp(stuck: { username: string; slot: string }[]): Promise<void> {
  const owner = getOwner();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!owner || !token) return;
  const text =
    `🟡 <b>แจ้งเตือนก่อนเปิดจอง</b>\n\nพบ <b>${stuck.length} บัญชี</b> ที่ช่วงเวลาเต็มทุกสนามก่อนรีเซ็ต\n\n` +
    bySlot(stuck, a => code(a.username)) +
    '\n\nℹ️ ข้อมูลรอบก่อนจะถูกรีเซ็ตเวลา 12:00 น.\n<b>ระบบจะจองทุกบัญชีตามปกติ</b>';

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: owner.chat_id, text, parse_mode: 'HTML' }),
      signal: ctrl.signal,
    });
    if (!res.ok) console.warn(`[bookingEngine] heads-up DM ${res.status}`);
  } finally {
    clearTimeout(t);
  }
}

/**
 * DM the owner the moment prewarm fails for EVERY account.
 *
 * Distinct from sendPrewarmHeadsUp: that one reports contested slots from
 * pre-reset data and changes nothing. This one means no account reached the
 * site at all — the run is in danger, and the owner still has the retry
 * window (~4.5 min) to react. Never awaited by the engine.
 */
async function sendPrewarmOutageAlert(
  entries: PrewarmedAccount[],
  targetTime: Date
): Promise<void> {
  const owner = getOwner();
  if (!owner) return;

  const n = entries.length;
  const sample = entries.find((e) => e.error)?.error ?? 'no error recorded';
  const retryUntil = new Date(targetTime.getTime() - RETRY_STOP_BEFORE_MS);
  const hhmm = (d: Date): string =>
    d.toLocaleTimeString('en-GB', { hour12: false, timeZone: 'Asia/Bangkok' });

  const text =
    `🚨 <b>เตรียมจองไม่สำเร็จ</b>\n\n🔴 เตรียมบัญชีไม่ได้ <b>${n}/${n} บัญชี</b>\n` +
    `เครือข่ายหรือเว็บไซต์อาจขัดข้อง\n\n<b>รายละเอียด</b>\n${code(sample)}\n\n` +
    `🔄 ลองใหม่ทุก ${RETRY_INTERVAL_MS / 1000} วินาที\n⏳ จนถึงเวลา ${hhmm(retryUntil)} น.\n\n` +
    `หากเริ่มจองช้ากว่ากำหนดเกิน ${DRIFT_SKIP_MS / 1000} วินาที ระบบจะข้ามรอบ`;

  await sendTelegramMessage(owner.chat_id, text, { parseMode: 'HTML' });
}

/** Detached teardown with per-step timing. Never awaited by callers.
 *  Closes every browser the batch launched — the prewarm one and, after a
 *  total outage, the fresh one Phase 3 used. */
async function cleanupBatch(entries: PrewarmedAccount[], browsers: Browser[]): Promise<void> {
  const t0 = Date.now();
  for (const e of entries) {
    if (!e.context) continue;
    const ctx = e.context;
    await closeWithTiming(`ctx ${e.account.username}`, () => ctx.close());
    e.context = null;
    e.page = null;
  }
  await Promise.all(
    browsers.map((b, i) =>
      closeWithTiming(i === 0 ? 'browser (batch)' : 'browser (fresh)', () => b.close())
    )
  );
  console.log(`[cleanup] batch teardown total=${Date.now() - t0}ms`);
}

/**
 * Launch a replacement browser for Phase 3, bounded by `budgetMs`. Returns
 * null (caller keeps the old browser) on failure or timeout; a browser that
 * finishes launching after we gave up is closed on arrival.
 */
async function launchFreshBrowser(budgetMs: number): Promise<Browser | null> {
  const t0 = Date.now();
  const launching = chromium.launch({ channel: 'chrome', headless: true });
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    const fresh = await Promise.race([launching, timedOut]);
    if (fresh) {
      console.log(`[bookingEngine] fresh browser for standard path (launch=${Date.now() - t0}ms)`);
      return fresh;
    }
    console.warn(
      `[bookingEngine] fresh browser launch did not finish in ${budgetMs}ms — keeping the old browser`
    );
    launching.then(
      (late) => void closeWithTiming('browser (late fresh)', () => late.close()),
      () => {}
    );
    return null;
  } catch (err) {
    console.warn(`[bookingEngine] fresh browser launch failed (${err}) — keeping the old browser`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Standard parallel run — full login per account at call time, no prewarm.
 *  The kill-switch path (DEEP_PREWARM=0) and the engine's own fallback. */
export async function runStandard(
  accounts: Account[],
  opts: BatchOptions = {}
): Promise<EngineResult> {
  const start = Date.now();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  // Same-slot de-confliction applies here too: each account walks the court
  // list from its own rotated starting point.
  const rotations = computeSlotRotations(accounts);
  const priorities = rotations.map((k) => rotateCourts(COURTS, k));
  const flowBase = baseFlowOptions(browser, opts, new Date());
  let dispatched: Promise<BookingResult>[] = [];
  let guard: WipeGuard | undefined;
  try {
    const firedAt = new Date();
    // Every account logs in first on this path, so building the guard here
    // delays no submit.
    guard = makeWipeGuard(accounts, rotations, firedAt.getTime(), opts);
    dispatched = accounts.map((account, i) =>
      bookOneAccount(account, { ...flowBase, wipeGuard: guard, courtPriority: priorities[i] })
    );
    notifyDispatched(opts, { fired_at: firedAt.toISOString(), drift_ms: null, skipped: false });
    const results = await Promise.all(
      dispatched.map((p, i) =>
        settleWithinBudget(p, accounts[i], priorities[i][0] ?? '', (late) =>
          opts.onAccountLate?.(i, late)
        ).then((r) => {
          try {
            opts.onAccountSettled?.(i, r);
          } catch {
            /* callback errors must not affect the batch */
          }
          return r;
        })
      )
    );
    guard?.stop('all accounts settled');
    return {
      results,
      mode: 'standard',
      total_ms: Date.now() - start,
      fired_at: firedAt.toISOString(),
      drift_ms: null,
      prewarm: null,
    };
  } finally {
    guard?.stop('batch ended');
    // Accounts closed their own contexts (they own them on the standard
    // path); only the shared browser remains — detached, timed, and only
    // after any account still running past its settle budget has finished.
    afterInFlight(dispatched, () =>
      void closeWithTiming('browser (standard)', () => browser.close())
    );
  }
}

/**
 * The main engine: prewarm every account at T-lead (with transient-failure
 * retries), wait for the exact local tick, then dispatch ALL accounts in one
 * synchronous map — page-ready and login-ready fire their submits in the same
 * JavaScript tick; needs-standard/failed take the full-login path.
 */
export async function runPrewarmedBatch(
  accounts: Account[],
  targetTime: Date,
  opts: BatchOptions = {}
): Promise<EngineResult> {
  const start = Date.now();
  // Entries exist before the browser does, so the outage timer below reads
  // real partial state even while the launch or Phase 1 is still in flight.
  const entries: PrewarmedAccount[] = pendingEntries(accounts);

  // Phase 0a: arm the total-outage DM on the wall clock. EVERY account
  // failing at once is an infrastructure signal (site down, network down)
  // rather than per-account trouble, and it is actionable only while the
  // retry window is still open. Previously this check ran after Phase 1 —
  // which meant that on 2026-08-31, the one run that needed it, it fired at
  // 12:05 alongside the results instead of at 11:56 with 4 minutes still on
  // the clock. A timer does not care whether Phase 1 came back.
  //
  // Armed BEFORE chromium.launch(): on 2026-09-11 the launch alone took ~2
  // minutes, so by the time the old code reached this point T-4m was already
  // gone and the timer was never set — no 🚨 at all. Whatever arrives late
  // (cron, launch) is caught by the after-first-round check further down.
  const alertAt = targetTime.getTime() - OUTAGE_ALERT_BEFORE_MS;
  let outageAlerted = false;
  const alertIfTotalOutage = (when: string): void => {
    if (outageAlerted) return;
    if (entries.length === 0 || !entries.every((e) => e.status === 'failed')) return;
    outageAlerted = true;
    console.warn(
      `[bookingEngine] total outage at ${when} ` +
        `(${entries.length}/${entries.length} failed) — DMing owner`
    );
    void sendPrewarmOutageAlert(entries, targetTime).catch((err) =>
      console.error(`[bookingEngine] outage DM failed: ${err}`)
    );
  };
  let outageTimer: NodeJS.Timeout | undefined;
  if (!opts.suppressAlerts && alertAt > Date.now()) {
    outageTimer = setTimeout(
      () => alertIfTotalOutage(`T-${OUTAGE_ALERT_BEFORE_MS / 1000}s`),
      alertAt - Date.now()
    );
    outageTimer.unref?.();
  }

  const browsers: Browser[] = []; // every browser this batch launched
  let dispatched: Promise<BookingResult>[] = [];
  let guard: WipeGuard | undefined;
  try {
    const tLaunch = Date.now();
    let browser = await chromium.launch({ channel: 'chrome', headless: true });
    browsers.push(browser);
    console.log(`[perf] browser launch=${Date.now() - tLaunch}ms`);

    // Phase 0: sleep until the prewarm window opens.
    const prewarmFireAt = targetTime.getTime() - prewarmLeadMs();
    if (Date.now() < prewarmFireAt) {
      const waitMs = prewarmFireAt - Date.now();
      console.log(`[bookingEngine] prewarm sleeping ${Math.round(waitMs / 1000)}s until window`);
      await sleep(waitMs);
    }

    // Initial rotation for prewarm and its retries.
    const priorities = computeSlotRotations(accounts).map((k) => rotateCourts(COURTS, k));

    // Phase 1: prewarm all accounts in parallel, bounded by the round budget
    // so a stalled site cannot eat the retry window (or noon itself).
    const retryDeadline = targetTime.getTime() - RETRY_STOP_BEFORE_MS;
    await prewarmRound(
      browser,
      entries,
      priorities,
      accounts.map((_, i) => i),
      roundDeadline(retryDeadline)
    );
    console.log(`[bookingEngine] prewarm: ${tallies(entries)}`);
    for (const e of entries) {
      if (e.status !== 'page-ready') {
        console.log(`[bookingEngine]   ${e.account.username}: ${e.status} (${e.error ?? 'no error'})`);
      }
    }
    // T-4m already passed (cron late, slow launch, long first round) — the
    // timer either never armed or fired before this round's results existed.
    // Check once now instead of skipping the alert.
    if (!opts.suppressAlerts && Date.now() >= alertAt) {
      alertIfTotalOutage('after first round (T-4m already passed)');
    }

    // Phase 1b: retry transient failures until T-RETRY_STOP_BEFORE_MS.
    // Only 'failed' retries — login-ready/needs-standard are deterministic
    // states, not errors (retrying them re-does work for the same answer).
    let retryRounds = 0;
    while (entries.some((e) => e.status === 'failed') && Date.now() < retryDeadline) {
      const wait = Math.min(RETRY_INTERVAL_MS, retryDeadline - Date.now());
      if (wait <= 0) break;
      await sleep(wait);
      if (Date.now() >= retryDeadline) break;
      const failedIdx = entries
        .map((e, i) => (e.status === 'failed' ? i : -1))
        .filter((i) => i >= 0);
      console.log(`[bookingEngine] prewarm retry for ${failedIdx.length} failed account(s)`);
      retryRounds += 1;
      await prewarmRound(browser, entries, priorities, failedIdx, roundDeadline(retryDeadline));
      console.log(`[bookingEngine] prewarm after retry: ${tallies(entries)}`);
    }

    // Phase 1b': still a total outage after the retry window (T-40s). The
    // prewarm browser may be the thing that is broken (2026-09-15: Phase 3
    // ran in the same Chrome as 68 stuck contexts), and every account is
    // going to the standard path anyway — give Phase 3 a fresh browser. The
    // old one is closed with the batch (detached). Bounded so it can never
    // push the dispatch past the tick; on failure the old browser is used.
    if (entries.length > 0 && entries.every((e) => e.status === 'failed')) {
      const budgetMs = Math.min(FRESH_BROWSER_LAUNCH_TIMEOUT_MS, targetTime.getTime() - Date.now());
      if (budgetMs <= 0) {
        console.warn(
          '[bookingEngine] total outage but no time left before the tick — keeping the old browser'
        );
      } else {
        const fresh = await launchFreshBrowser(budgetMs);
        if (fresh) {
          browsers.push(fresh);
          browser = fresh;
        }
      }
    }

    // Phase 1c: informational heads-up (pre-reset data — changes NOTHING).
    const stuck = entries
      .filter((e) => e.slotOpenSomewhere === false)
      .map((e) => ({ username: e.account.username, slot: e.account.slot }));
    if (stuck.length > 0) {
      console.warn(
        `[bookingEngine] heads-up: ${stuck.length} account slot(s) full everywhere in PRE-reset data — ` +
          `booking proceeds normally at noon`
      );
      if (!opts.suppressAlerts) {
        await sendPrewarmHeadsUp(stuck).catch((err) =>
          console.error(`[bookingEngine] heads-up DM failed: ${err}`)
        );
      }
    }

    // Phase 1d: nudge pages so idle renderers don't drift into throttling.
    for (const e of entries) {
      if (e.page) await e.page.evaluate(() => 1).catch(() => null);
    }

    // Phase 1e: resolve each account's noon target BEFORE the tick — nothing
    // but the dispatch itself may sit between 12:00:00.000 and the submits.
    //
    // page-ready + fetch mode: if the prewarm pre-selected a court that is NOT
    // this account's assigned rotation head (stale data forced an alt), and
    // the assigned court's id is cached (refreshed minutes ago by every
    // prewarm dropdown read), RETARGET the submit to the assigned court — the
    // fetch path injects the value at submit time, no DOM re-select needed.
    // Post-reset the assigned court is normally open; if not, the server
    // rejects and the ROTATED retry loop recovers. Click mode never retargets
    // (it would need the option present in the stale dropdown).
    // Only fetch can retarget a preselected page. Keep the same rotation
    // for the initial POST, retries and wipe guard, without reordering results.
    const deferred = new Set<number>();
    if (submitVia() === 'fetch') {
      entries.forEach((e, i) => {
        if (e.status === 'failed' || e.status === 'needs-standard') deferred.add(i);
      });
    }
    const rotations = computeSlotRotations(accounts, deferred);
    const dispatchPlan = entries.map((e, i) => {
      const priority = rotateCourts(COURTS, rotations[i]);
      let courtLabel = e.courtLabel;
      let courtValue = e.courtValue;
      const assigned = priority[0];
      if (
        e.status === 'page-ready' &&
        submitVia() === 'fetch' &&
        assigned !== undefined &&
        assigned !== e.courtLabel
      ) {
        const cachedId = getCourtId(assigned);
        if (cachedId !== undefined) {
          courtLabel = assigned;
          courtValue = cachedId;
        }
      }
      return { courtLabel, courtValue, priority };
    });
    console.log(
      `[bookingEngine] targets: ` +
        entries
          .map((e, i) => {
            const plan = dispatchPlan[i];
            const retargeted = e.status === 'page-ready' && plan.courtLabel !== e.courtLabel;
            return `${e.account.username}→${plan.courtLabel ?? plan.priority[0] ?? '?'}/${e.account.slot}${retargeted ? '*' : ''}`;
          })
          .join(' ')
    );
    // Shared flow options (incl. the dated screenshot folder and the wipe
    // guard) — built before the tick so the dispatch loop does no extra work.
    guard = makeWipeGuard(accounts, rotations, targetTime.getTime(), opts);
    const flowBase: FlowOptions = { ...baseFlowOptions(browser, opts, targetTime), wipeGuard: guard };

    // Phase 2: the exact local tick (SC-01/SC-04).
    await waitUntilLocalTimestamp(targetTime.getTime());
    const firedAt = new Date();
    const driftMs = firedAt.getTime() - targetTime.getTime();

    if (driftMs > DRIFT_SKIP_MS) {
      console.warn(
        `[bookingEngine] dispatch SKIPPED (drift ${driftMs}ms > ${DRIFT_SKIP_MS}ms — race already lost)`
      );
      guard?.stop('dispatch skipped');
      const missResults: BookingResult[] = accounts.map((account) => ({
        username: account.username,
        triggered_at: firedAt.toISOString(),
        court_attempted: COURTS[0] ?? account.court ?? '',
        court_booked: null,
        slot: account.slot,
        status: 'FAIL',
        fail_reason: `missed-deadline: dispatch started ${driftMs}ms past fire time`,
        screenshot: '',
        duration_ms: 0,
        attempts: [],
      }));
      notifyDispatched(opts, { fired_at: firedAt.toISOString(), drift_ms: driftMs, skipped: true });
      missResults.forEach((r, i) => {
        try {
          opts.onAccountSettled?.(i, r);
        } catch {
          /* ignore */
        }
      });
      return {
        results: missResults,
        mode: 'prewarm',
        total_ms: Date.now() - start,
        fired_at: firedAt.toISOString(),
        drift_ms: driftMs,
        prewarm: tallyCounts(entries, retryRounds),
      };
    }

    console.log(
      `[bookingEngine] FIRE at ${firedAt.toISOString()} ` +
        `(target ${targetTime.toISOString()}, drift ${driftMs}ms) — ${tallies(entries)}`
    );

    // Phase 3: single synchronous dispatch across ALL accounts.
    dispatched = entries.map((e, i) => {
      const plan = dispatchPlan[i];
      const base = { ...flowBase, courtPriority: plan.priority };
      if (e.status === 'page-ready' && e.page) {
        return bookOneAccount(e.account, {
          ...base,
          prewarmedBookingPage: e.page,
          prewarmedCourtLabel: plan.courtLabel,
          prewarmedCourtValue: plan.courtValue,
        });
      } else if (e.status === 'login-ready' && e.page) {
        return bookOneAccount(e.account, { ...base, loginReadyPage: e.page });
      }
      return bookOneAccount(e.account, base);
    });
    // Every submit is in flight — only now record the dispatch and arm the
    // per-account budgets.
    notifyDispatched(opts, { fired_at: firedAt.toISOString(), drift_ms: driftMs, skipped: false });
    const results = await Promise.all(
      dispatched.map((p, i) =>
        settleWithinBudget(p, entries[i].account, dispatchPlan[i].priority[0] ?? '', (late) =>
          opts.onAccountLate?.(i, late)
        ).then((r) => {
          try {
            opts.onAccountSettled?.(i, r);
          } catch {
            /* callback errors must not affect the batch */
          }
          return r;
        })
      )
    );
    guard?.stop('all accounts settled');
    if (opts.dryRun) await probeReservationsList(entries);

    return {
      results,
      mode: 'prewarm',
      total_ms: Date.now() - start,
      fired_at: firedAt.toISOString(),
      drift_ms: driftMs,
      prewarm: tallyCounts(entries, retryRounds),
    };
  } finally {
    guard?.stop('batch ended');
    if (outageTimer) clearTimeout(outageTimer);
    // Detached teardown — results/DMs never wait on Chrome shutdown.
    if (browsers.length > 0) {
      afterInFlight(dispatched, () =>
        void cleanupBatch(entries, browsers).catch((err) =>
          console.warn(`[bookingEngine] detached cleanup error: ${err}`)
        )
      );
    }
  }
}
