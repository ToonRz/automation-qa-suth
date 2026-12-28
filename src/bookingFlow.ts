// src/bookingFlow.ts
// Per-account booking flow with retry-with-fallback loop + parallel court discovery.
//
// Performance: 6 badminton courts are queried in PARALLEL via fetch() in the page
// context (~500ms) instead of sequentially via selectOption + AJAX wait (~2.7s).
// Parallel fetch returns BOTH the per-court availability filter AND the per-court
// slot list (computed as ALL_SLOTS − reserved), so we skip the redundant dropdown
// read that the page's onchange handler would force us into. Combined with short
// (3s) timeouts on selectOption/submit, this drops per-account cost to ~2-3s even
// when falling back to multiple courts.
//
// Flow:
//   1. Login (fresh BrowserContext per call — BR-01/02)
//   2. Parallel-fetch reserved times for all 6 badminton courts in one page.evaluate
//      (must include `date` — server returns [] without it)
//   3. Compute available slots per court from parallel-fetch data
//   4. Iterate priority queue (config-driven COURT_PRIORITY → remaining badminton)
//      trying ONLY the account's own slot per court
//   5. For each "has-my-slot" court: selectOption(court) → selectOption(slot) → submit
//      (race-loss with another parallel account is caught by short timeout)
//   6. Bail out on success / "already booked today" / 30s deadline
//
// Spec note: this implements requirements §3.4 (slot-time-first, court-priority-second).
// The court priority list comes from `COURT_PRIORITY` in config/accounts.json (see
// src/server/configLoader.ts). Per-court slot fallback is intentionally disabled —
// every account tries ONLY its own slot across the priority list.

import { Browser, BrowserContext, Dialog, Locator, Page, chromium } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import { getCourtId, updateCourtIds } from './courtIdCache';
import { WipeGuard, failKind, finalReservationSnapshot } from './wipeGuard';

export interface Account {
  username: string;
  password: string;
  /** @deprecated Use COURT_PRIORITY in config/accounts.json (see
   *  src/server/configLoader.ts). Kept for backward compat with running
   *  accounts that still have the field set; the booking flow no longer
   *  consults it — court selection is config-driven via `FlowOptions.courtPriority`. */
  court?: string;
  slot: string;  // e.g. "17:30_18:30"
}

export interface AttemptRecord {
  court: string;
  slot: string;
  /** 'wiped' = a booking we held disappeared from reservations.php (the
   *  site's post-noon wipe — src/wipeGuard.ts). */
  outcome:
    | 'success'
    | 'slot-not-available'
    | 'submit-fail'
    | 'dry-run-would-book'
    | 'no-slots-on-court'
    | 'wiped';
  reason?: string;
}

/** How the final status was checked against reservations.php (wipe guard). */
export interface BookingVerification {
  /** When the reservations list behind the verdict was requested (after the
   *  hold window); null = it could not be read, the status is unverified. */
  checked_at: string | null;
  /** Our row in that list, or null. */
  row: { court: string; slot: string; no: string } | null;
  /** When the guard first saw the site wipe the list; null = not seen. */
  wipe_detected_at: string | null;
  /** What the first wave reported before the hold. */
  first_wave_status: 'PASS' | 'FAIL' | 'ERROR' | 'DRY-RUN';
  /** Re-book submits made during the hold. */
  hold_submits: number;
}

export interface BookingResult {
  username: string;
  triggered_at: string;
  court_attempted: string;
  court_booked: string | null;
  slot: string;
  status: 'PASS' | 'FAIL' | 'ERROR' | 'DRY-RUN';
  fail_reason: string | null;
  screenshot: string;
  duration_ms: number;
  /** Full trail of (court, slot) attempts — useful for post-mortem and tuning. */
  attempts: AttemptRecord[];
  /** Set when the wipe guard decided the final status. */
  verification?: BookingVerification;
}

export interface FlowOptions {
  dryRun?: boolean;        // skip the final submit click
  screenshotsDir?: string; // override default screenshot directory
  browser?: Browser;       // reuse an existing browser (single launch across N contexts)
  retryDeadlineMs?: number;// override 30s retry budget (for tests)
  /**
   * Ordered list of courts every account tries first with their own slot.
   * Sourced from `COURT_PRIORITY` in config/accounts.json (see
   * src/server/configLoader.ts). The booking loop appends remaining badminton
   * courts in dropdown order as a safety net after this list.
   *
   * Optional in the type for caller convenience — every production caller
   * (runner.ts, scheduler.ts, bookingEngine.ts) injects COURTS from
   * configLoader. bookOneAccount treats undefined as `[]` and degrades to
   * the safety-net-only path (every court is tried in dropdown order).
   */
  courtPriority?: string[];
  /**
   * A page that has ALREADY been logged in, navigated to booking.php, and had
   * #court + #time pre-selected for the account's slot at T-5min ("page-ready").
   * The submit has NOT been fired yet — the noon-tick phase fires it.
   *
   * When provided: skips login and immediately fires ONE submit for the
   * pre-selected (court, slot), with no dropdown read/re-select or availability
   * request first. On submit-fail, it then falls through to the retry-with-
   * fallback loop and re-queries /get_reserved_times.
   *
   * Note: when this is set, `bookOneAccount` does NOT own the context — the
   * caller (the engine) is responsible for closing it.
   */
  prewarmedBookingPage?: Page;
  /**
   * Court label selected during deep prewarm. Passing it from the engine avoids
   * any dropdown read before the noon fast submit.
   */
  prewarmedCourtLabel?: string;
  /**
   * Dropdown value id of the court to SUBMIT for (page-ready). In fetch mode
   * the submit sets/injects this value explicitly, which lets the engine
   * retarget the account to its de-conflicted court at fire time even when
   * the prewarm pre-selected a different one. When omitted, the submit trusts
   * whatever the prewarm left selected in the DOM.
   */
  prewarmedCourtValue?: string;
  /**
   * A page that logged in successfully at T-5min but could NOT be pre-selected
   * ("login-ready") — typically because the 11:55 dropdown still reflects
   * yesterday's bookings and omits the target court entirely (the server only
   * resets at 12:00). The page is parked on booking.php with a STALE dropdown.
   *
   * Noon flow (fetch mode): inject the target court's <option> from the
   * persistent court-id cache and POST immediately — no reload. If no priority
   * court has a cached id (or in click mode), reload booking.php to get the
   * fresh post-reset dropdown, then run the normal discovery + retry loop.
   *
   * Note: engine owns the context (same as prewarmedBookingPage).
   */
  loginReadyPage?: Page;
  /**
   * The batch's post-noon wipe guard (src/wipeGuard.ts). When set (and not a
   * dry run) a PASS/FAIL from the first wave is provisional: holdForWipe
   * watches reservations.php until the hold window ends, re-books if the
   * account's row disappears, and decides the final status from the list. The
   * §7 proof (reservations.php + screenshot) moves to after the hold.
   */
  wipeGuard?: WipeGuard;
}

const LOGIN_URL = 'https://susport.sc.su.ac.th/login.php';
const BOOKING_URL = 'https://susport.sc.su.ac.th/booking.php';
const RESERVED_TIMES_PATH = 'get_reserved_times';
const DEFAULT_SCREENSHOTS_DIR = path.resolve(__dirname, '..', 'screenshots');
const DEFAULT_RETRY_DEADLINE_MS = 30_000;

// Submit-outcome timing. The submit click no longer BLOCKS on the POST
// navigation (see attemptSubmit* — we click with noWaitAfter and observe the
// POST response separately). These bound how long we wait for the server to
// answer the booking POST before classifying, and how long we give a possible
// success-redirect to reach reservations.php once the POST has responded.
//
// Why this matters: Playwright's default click waits for the triggered
// navigation to commit. At noon susport frequently answers the booking POST in
// 1.5-2.5s (occasionally slower), so a 3s click timeout used to THROW while the
// POST was still in flight — the account was misreported ERROR/submit-fail even
// though it had booked. Waiting for the POST response with a generous timeout
// fixes that.
const SUBMIT_RESULT_TIMEOUT_MS = 15_000;
const SUBMIT_REDIRECT_SETTLE_MS = 1_500;

// Ceilings for the fetch() calls made INSIDE the page (AbortController).
// Playwright timeouts do not cover a page.evaluate that awaits a fetch, so
// without these a server that stops answering holds the account forever.
// The submit reuses the click path's 15s; the two read-only lookups get the
// same 8s as getBadmintonCourts.
const RESERVED_TIMES_FETCH_TIMEOUT_MS = 8_000;
const RESERVATIONS_CHECK_TIMEOUT_MS = 8_000;
/** browser.newContext() has no Playwright timeout; a hung Chrome held the
 *  standard path indefinitely on 2026-09-11/15. */
const NEW_CONTEXT_TIMEOUT_MS = 20_000;
/** What setSelectionAndSubmitViaFetch reports when the submit is aborted. */
const SUBMIT_TIMEOUT_ERROR = 'submit timeout';

/**
 * How the booking POST is fired at the tick. Env-switchable for rollback:
 *
 *   SUBMIT_VIA=fetch (default) — serialize the real <form> (FormData → all
 *     hidden fields included) and POST it via fetch() inside the page context.
 *     The wire request matches a form submit; the page never navigates, so a
 *     failed attempt retries the next court without any goto, and the response
 *     HTML (including alert() copy) is read directly. ~50ms to POST vs
 *     190-540ms for a real click under 17-page contention.
 *
 *   SUBMIT_VIA=click — the previous behavior: real submit-button click
 *     (noWaitAfter) + observe the POST response. Kept as the .env rollback.
 */
export type SubmitVia = 'fetch' | 'click';
export function submitVia(): SubmitVia {
  return process.env.SUBMIT_VIA === 'click' ? 'click' : 'fetch';
}

/**
 * Grace retry window for soft-hold slot recovery at T+0.
 *
 * Catches server clock skew (50-200ms) where the assigned slot's server-side
 * fairness reset hasn't completed by the time the bot's fast-confirm clicks
 * submit. A single retry within this window recovers the slot.
 *
 * Cost: ~150-200ms (one attemptSubmitBooking). Bounded to 200ms so the total
 * per-account cost stays well under DEEP_PREWARM_DRIFT_SKIP_MS (30s) even when
 * all 9 accounts hit the grace path.
 *
 * Set to 0 to disable.
 */
const MAX_GRACE_MS = 200;

// All slot values available on the booking system (per discoverSlots finding).
// Used to compute "available = ALL_SLOTS − reserved".
export const ALL_SLOTS = [
  '16:30_17:30',
  '17:30_18:30',
  '18:30_19:30',
  '19:30_20:30',
  '20:30_21:30',
  '21:30_22:30',
];

// Heuristic text indicators. These are brittle — if the site copy changes,
// update here. We use TIGHT success indicators only — the word "ยืนยัน"
// appears in the rules text on every booking.php page and would cause false
// positive PASS if used as success.
// "You have already booked a court today" (server's 1-booking-per-day limit) —
// TERMINAL: the account must NOT try other courts.
//
// Must stay SPECIFIC. The bare substring 'จองแล้ว' was removed because it also
// matches race-loss copy like "เวลานี้มีผู้จองแล้ว" (someone ELSE booked this
// slot) — which is the opposite case and must fall back to the next court, not
// stop. This matters now that dialog text is fed into the classifier (see
// classifySubmissionResult); before, race-loss alerts were never read.
const ALREADY_BOOKED_INDICATORS = [
  'ได้จองสนามวันนี้แล้ว',
  'จองสนามวันนี้แล้ว',
  'already booked today',
];
// Success (secondary signal): explicit "booked" confirmation copy, from either
// a dialog message or the page body. The PRIMARY success signal is landing on
// reservations.php with our own username in a booking row — see
// classifySubmissionResult. Kept TIGHT: the bare word "success" was removed
// because it can appear in unrelated markup/analytics and risks a false PASS.
const SUCCESS_INDICATORS = ['จองเรียบร้อย', 'จองสำเร็จ', 'จองสนามสำเร็จ', 'booking success'];
// Failure words that NEVER appear on the post-acknowledge status page —
// 'เต็ม' (without แล้ว) used to be here but was a false-positive trap:
// the status page lists every booked slot as "เต็มแล้ว" and a substring
// match on 'เต็ม' flipped real-success into submit-fail.
const FAILURE_INDICATORS = ['ล้มเหลว', 'ผิดพลาด', 'ไม่สำเร็จ', 'error', 'ซ้ำ', 'ไม่ว่าง'];
// The post-submit reservations view is titled "การจองสนามในวันที่ <date>".
// This exact phrase does NOT appear on the booking FORM page (whose only
// similar copy is the rules line "ระเบียบการจองสนามกีฬา"), so it is a safe
// marker for "we are on the reservations page".
//
// The old marker was the bare substring 'การจองสนาม', which ALSO matched the
// rules line "ระเบียบ*การจองสนาม*กีฬา" on the empty booking form — so any bounce
// back to the form was misclassified as a PASS (5 empty-form screenshots were
// reported PASS on 2026-08-22). Tightened to the full title here, and success
// now additionally requires our own username to be present in the page.
const RESERVATION_PAGE_HEADER = 'การจองสนามในวันที่';
const RESERVATIONS_URL_MARKER = 'reservations.php';

type AttemptOutcome =
  | { type: 'success' }
  | { type: 'slot-not-available' }
  | { type: 'already-booked' }
  | { type: 'submit-fail'; reason: string };

interface CourtInfo {
  label: string;
  value: string;
}

// ---------- helpers ----------

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function shoot(page: Page, filePath: string, fullPage = false): Promise<void> {
  ensureDir(path.dirname(filePath));
  // Default = viewport-only screenshot (~150-400KB). fullPage screenshot pulls
  // the entire rendered body (~2-5MB) and dominates disk I/O at end-of-run for
  // 9 accounts. We keep fullPage available as an opt-in for the ERROR path so
  // a thrown exception's full stack context is preserved.
  await page.screenshot({ path: filePath, fullPage });
}

/**
 * Wait for the time dropdown to populate after a court selection.
 * The booking page fires an AJAX POST to /get_reserved_times.php when the court changes.
 * This races the network response against a DOM check.
 */
async function waitForSlotDropdown(page: Page, timeout = 10000): Promise<void> {
  await Promise.race([
    page.waitForResponse((r) => r.url().includes(RESERVED_TIMES_PATH), { timeout }),
    page.waitForFunction(
      () => {
        const sel = document.querySelector('#time') as HTMLSelectElement | null;
        return sel !== null && sel.options.length > 0 && sel.options[0].value !== '';
      },
      undefined, // arg slot — options must be param 3, else the 30s default applies
      { timeout }
    ),
  ]).catch(() => {
    /* timeout — caller will treat empty dropdown as slot-not-available */
  });
}

/** Returns all court dropdown entries with their backing values, filtered to badminton only.
 *
 * Timeout: 8s (not Playwright's 30s default). If #court is absent the page is not
 * the booking form — e.g. we were redirected to reservations.php after an
 * already-booked login, or a submit navigated away. Waiting the full 30s there
 * only delays the inevitable FAIL and eats into the 30s retry budget (this is
 * exactly what turned two already-booked accounts into 33s ERRORs on 2026-08-22).
 */
export async function getBadmintonCourts(page: Page): Promise<CourtInfo[]> {
  return await page.locator('#court').evaluate((el) => {
    const sel = el as HTMLSelectElement;
    return Array.from(sel.options)
      .map((o) => ({ label: (o.textContent ?? '').trim(), value: o.value }))
      .filter((o) => o.label.includes('แบดมินตัน') && !o.label.includes('เทนนิส'));
  }, undefined, { timeout: 8_000 }); // arg slot — options must be param 3, else the 30s default applies
}

/**
 * Fetch reserved slot values for all 6 badminton courts IN PARALLEL via fetch()
 * inside the page context. Each request is a POST to /get_reserved_times.php with
 * court_id=<value>&date=<YYYY-MM-DD>. Response is a JSON array of reserved slot values.
 *
 * IMPORTANT: `date` must be included. Without it the server returns [] (empty) and
 * every court appears empty-booked → the flow picks slots that aren't in the actual
 * #time dropdown → selectOption fails with "did not find some options". We compute
 * the date in the page context using `new Date()` to match the page's own AJAX call.
 *
 * Returns Map<courtValue, reservedSlots[]>. If the server rejects all requests
 * (CSRF / 403 / HTML response), the map is empty for those courts — caller treats
 * it as "no available slots" and the account's retry loop bails.
 *
 * Performance: ~500ms (6 parallel POSTs) vs ~2.7s for sequential selectOption.
 * NOTE: result is used as a BINARY HINT (skip courts with all slots reserved).
 * The actual slot list comes from the #time dropdown (see getDropdownSlots).
 */
export async function fetchAllReservedTimes(
  page: Page,
  courtValues: string[]
): Promise<Map<string, string[]>> {
  const result = await page.evaluate(
    async ({ values, timeoutMs }) => {
      // Compute today's date in the page's local context — matches the date the
      // page's own onchange handler sends in its AJAX request.
      const d = new Date();
      const dateStr =
        d.getFullYear() +
        '-' +
        String(d.getMonth() + 1).padStart(2, '0') +
        '-' +
        String(d.getDate()).padStart(2, '0');

      const out: Record<string, string[]> = {};
      // Capture CSRF token if present (defensive — some Thai-uni booking systems require it)
      const csrfInput = document.querySelector(
        'input[name="csrf_token"], input[name="_token"], input[name="csrfmiddlewaretoken"]'
      ) as HTMLInputElement | null;
      const csrf = csrfInput?.value ?? '';

      await Promise.all(
        values.map(async (v) => {
          // Per-court ceiling — an unanswered request counts as "no data"
          // (same as any other fetch error below).
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), timeoutMs);
          try {
            const body = new URLSearchParams();
            body.set('court_id', v);
            body.set('date', dateStr);
            if (csrf) body.set('csrf_token', csrf);
            const res = await fetch('/get_reserved_times.php', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'X-Requested-With': 'XMLHttpRequest',
              },
              body: body.toString(),
              credentials: 'same-origin',
              signal: ctrl.signal,
            });
            if (!res.ok) {
              out[v] = [];
              return;
            }
            const text = await res.text();
            try {
              const data = JSON.parse(text);
              out[v] = Array.isArray(data) ? data.filter((x) => typeof x === 'string') : [];
            } catch {
              // Server returned non-JSON (likely HTML error page) — treat as no data
              out[v] = [];
            }
          } catch {
            out[v] = [];
          } finally {
            clearTimeout(timer);
          }
        })
      );
      return out;
    },
    { values: courtValues, timeoutMs: RESERVED_TIMES_FETCH_TIMEOUT_MS }
  );

  const map = new Map<string, string[]>();
  for (const v of courtValues) {
    map.set(v, result[v] ?? []);
  }
  return map;
}

/**
 * Classify the page state after a booking submit into success / already-booked /
 * submit-fail.
 *
 * `username` is REQUIRED: a real PASS is only granted when the server has taken
 * us to the reservations page AND our own account's row is present. This is the
 * fix for the false-PASS bug — the old logic granted success on the bare
 * substring "การจองสนาม", which is also inside the rules line
 * "ระเบียบการจองสนามกีฬา" on the empty booking FORM, so every bounce back to the
 * form was reported PASS.
 *
 * `dialogMessages` are any window.alert/confirm texts captured during the submit
 * (Playwright would otherwise auto-dismiss and discard them). They carry the
 * server's own reason on race-loss ("มีผู้จองแล้ว" etc.) — used for detection
 * and for a human-readable fail_reason.
 */
function classifyOutcome(
  finalUrl: string,
  text: string,
  username: string,
  extraMessages: string[]
): AttemptOutcome {
  // Search both the page content and any captured alert/dialog text.
  // `text` is rendered body text on the click path and raw HTML on the fetch
  // path — every indicator is a Thai/English phrase that appears verbatim in
  // both representations.
  const haystacks = [text, ...extraMessages];
  const matches = (indicators: string[]): boolean =>
    haystacks.some((h) => indicators.some((s) => h.includes(s)));

  // 1. Already booked today — terminal (do NOT try other courts).
  if (matches(ALREADY_BOOKED_INDICATORS)) {
    return { type: 'already-booked' };
  }

  // 2. PRIMARY success: we are on the reservations page AND our own username
  //    appears in a booking row. Both conditions are required — a redirect
  //    without our row, or our username on some other page, is not proof.
  const onReservationsPage =
    finalUrl.includes(RESERVATIONS_URL_MARKER) || text.includes(RESERVATION_PAGE_HEADER);
  const myRowPresent = text.includes(username);
  if (onReservationsPage && myRowPresent) {
    return { type: 'success' };
  }

  // 3. Explicit failure (race-loss / server error) — caller retries next court.
  if (matches(FAILURE_INDICATORS)) {
    const reason = (extraMessages[0] ?? text).replace(/\s+/g, ' ').trim().slice(0, 200);
    return { type: 'submit-fail', reason: reason || 'server reported failure' };
  }

  // 4. SECONDARY success: server explicitly said "booked" (dialog or body) even
  //    though we could not confirm the reservations row (e.g. no redirect).
  if (matches(SUCCESS_INDICATORS)) {
    return { type: 'success' };
  }

  // 5. Anything else — including a bounce back to the empty booking form — is
  //    NOT a booking. This is the case the old code wrongly called PASS.
  const reason = extraMessages.length
    ? `dialog: ${extraMessages.join(' | ').slice(0, 180)}`
    : `no booking confirmed (url=${finalUrl})`;
  return { type: 'submit-fail', reason };
}

async function classifySubmissionResult(
  page: Page,
  username: string,
  dialogMessages: string[] = []
): Promise<AttemptOutcome> {
  const bodyText = (await page.locator('body').textContent().catch(() => '')) ?? '';
  return classifyOutcome(page.url(), bodyText, username, dialogMessages);
}

/** Pull the message strings out of any alert('...')/confirm("...") calls in a
 *  returned HTML page. The server reports race-loss and validation errors this
 *  way; on the fetch path the script never executes, so we read it instead. */
export function extractAlertMessages(html: string): string[] {
  const out: string[] = [];
  const re = /(?:alert|confirm)\s*\(\s*(['"])([\s\S]*?)\1\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const msg = m[2].trim();
    if (msg) out.push(msg);
  }
  return out;
}

/**
 * Click a submit control and wait for the server to answer the booking POST,
 * WITHOUT letting the click block on that navigation.
 *
 * Playwright's default click waits for the POST-triggered navigation to commit,
 * so a 3s click timeout THROWS while the POST is still in flight — at noon
 * susport often answers in 1.5-2.5s (sometimes slower), which is why 12/17
 * accounts were misreported on 2026-08-22 even though their POST had been sent.
 * We click with noWaitAfter (returns once the button is pressed) and observe the
 * POST response + any success redirect explicitly, with generous timeouts.
 *
 * Returns captured dialog text and POST telemetry. Throws only if the click
 * itself cannot be performed (button missing/covered) — the caller treats that
 * as submit-fail.
 */
async function clickSubmitAndAwaitOutcome(
  page: Page,
  submitBtn: Locator
): Promise<{ dialogMessages: string[]; postObserved: boolean; postDelayMs: number | null }> {
  const dialogMessages: string[] = [];
  const onDialog = (dialog: Dialog): void => {
    dialogMessages.push(dialog.message());
    // Match Playwright's default (auto-dismiss); we only add capture on top.
    dialog.dismiss().catch(() => {});
  };
  page.on('dialog', onDialog);

  const clickStartedAt = Date.now();
  let postObserved = false;
  let postDelayMs: number | null = null;

  // Arm the POST-response observer BEFORE the click so it is registered before
  // the request fires. Fires on both success and failure — it is the universal
  // "server has processed the submit" signal.
  const postResponse = page
    .waitForResponse(
      (r) => r.request().method() === 'POST' && !r.url().includes(RESERVED_TIMES_PATH),
      { timeout: SUBMIT_RESULT_TIMEOUT_MS }
    )
    .then(() => {
      postObserved = true;
      postDelayMs = Date.now() - clickStartedAt;
    })
    .catch(() => {
      /* no POST observed within the window — classifier will read the page */
    });

  try {
    await submitBtn.click({ timeout: 3000, noWaitAfter: true });
  } catch (err) {
    page.off('dialog', onDialog);
    throw err;
  }

  // Wait for the server to answer, then give a possible success redirect a short
  // window to land on reservations.php before we classify. On failure (no
  // redirect) this only costs SUBMIT_REDIRECT_SETTLE_MS.
  await postResponse;
  await page
    .waitForURL((u) => u.href.includes(RESERVATIONS_URL_MARKER), {
      timeout: SUBMIT_REDIRECT_SETTLE_MS,
    })
    .catch(() => null);
  await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => null);

  page.off('dialog', onDialog);
  return { dialogMessages, postObserved, postDelayMs };
}

// ---------- fetch submit path (SUBMIT_VIA=fetch, the default) ----------

interface PageFetchResult {
  timing?: Record<string, number | boolean | null>;
  ok: boolean;
  error?: string;
  status?: number;
  url?: string;
  text?: string;
}

/**
 * Set (or inject) the #court/#time selections and POST the REAL booking form
 * via fetch() inside the page — one page.evaluate round-trip, ~50ms to the
 * wire vs 190-540ms for a click under 17-page contention.
 *
 * Fidelity to a native submit:
 *   - the body is `new FormData(form)` serialized, so every hidden field the
 *     form carries is included (we never hand-build the params);
 *   - if the submit control has a `name`, its name=value pair is appended,
 *     exactly as a real click would (FormData alone omits the submitter — a
 *     PHP `isset($_POST['submit'])` gate would otherwise reject us);
 *   - same-origin cookies ride along; redirects are followed so `url`/`text`
 *     describe the FINAL page (reservations.php on success).
 *
 * When an option is missing from a STALE dropdown (yesterday's data omits
 * fully-booked courts until the 12:00 reset), it is injected before
 * serializing — the server validates court/slot itself, the <option> list is
 * presentation only. `courtValue === null` means "keep whatever the prewarm
 * already selected" (page-ready fast path).
 */
async function setSelectionAndSubmitViaFetch(
  page: Page,
  courtValue: string | null,
  courtLabel: string,
  slot: string,
  collectTiming: boolean
): Promise<PageFetchResult> {
  return await page.evaluate(
    async (args) => {
      const courtSel = document.querySelector('#court') as HTMLSelectElement | null;
      const timeSel = document.querySelector('#time') as HTMLSelectElement | null;
      const form =
        (courtSel?.closest('form') as HTMLFormElement | null) ??
        (document.querySelector('form') as HTMLFormElement | null);
      if (!form || !courtSel || !timeSel) {
        return { ok: false, error: 'booking form/selects not found on page' };
      }
      const ensure = (sel: HTMLSelectElement, value: string, label: string): void => {
        if (!Array.from(sel.options).some((o) => o.value === value)) {
          sel.add(new Option(label, value));
        }
        sel.value = value;
      };
      if (args.courtValue) ensure(courtSel, args.courtValue, args.courtLabel);
      ensure(timeSel, args.slot, args.slot);

      const actionAttr = form.getAttribute('action');
      const action = actionAttr
        ? new URL(actionAttr, window.location.href).toString()
        : window.location.href;
      const method = (form.getAttribute('method') ?? 'post').toUpperCase();
      const params = new URLSearchParams(new FormData(form) as unknown as string[][]);
      const submitter = form.querySelector(
        'button[type="submit"], input[type="submit"], button:not([type])'
      ) as HTMLButtonElement | HTMLInputElement | null;
      if (submitter && submitter.name) {
        params.append(submitter.name, submitter.value ?? '');
      }

      // The ceiling also covers reading the body. Armed after the request
      // is built — nothing is awaited before the fetch goes out.
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), args.timeoutMs);
      let headers: number | null = null;
      // Read the current fetch only, after consuming the body. No observer,
      // extra request or wait on the dispatch path. Missing detail is not 0.
      const measure = (end: number) => {
        if (!args.collectTiming) return undefined;
        const ms = (n: number) => Math.round(n * 10) / 10;
        const timing: Record<string, number | boolean | null> = {
          started_at_ms: Math.round(performance.timeOrigin + started),
          fetch_ms: ms(end - started),
          headers_ms: headers === null ? null : ms(headers - started),
          body_ms: headers === null ? null : ms(end - headers),
          pre_request_ms: null, dns_ms: null, connect_ms: null, tls_ms: null,
          redirect_ms: null, ttfb_ms: null, download_ms: null,
        };
        try {
          const url = new URL(action);
          url.hash = '';
          const entries = performance.getEntriesByName(url.href, 'resource') as PerformanceResourceTiming[];
          const r = entries.at(-1);
          if (r && r.initiatorType === 'fetch' && r.startTime >= started &&
              r.requestStart > 0 && r.responseStart >= r.requestStart && r.responseEnd >= r.responseStart) {
            // DNS, connection (including TLS) and redirects are components
            // of pre_request, not additional time. TTFB is the final hop.
            timing.pre_request_ms = ms(r.requestStart - started);
            timing.dns_ms = ms(r.domainLookupEnd - r.domainLookupStart);
            timing.connect_ms = ms(r.connectEnd - r.connectStart);
            timing.tls_ms = r.secureConnectionStart > 0 ? ms(r.connectEnd - r.secureConnectionStart) : 0;
            timing.redirect_ms = ms(r.redirectEnd - r.redirectStart);
            timing.ttfb_ms = ms(r.responseStart - r.requestStart);
            timing.download_ms = ms(r.responseEnd - r.responseStart);
          }
        } catch { /* Resource Timing must never change the booking outcome. */ }
        return timing;
      };
      const started = performance.now();
      try {
        const res = await fetch(action, {
          method,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
          credentials: 'same-origin',
          redirect: 'follow',
          signal: ctrl.signal,
        });
        headers = performance.now();
        const text = await res.text();
        const timing = measure(performance.now());
        if (timing) timing.redirected = res.redirected;
        return { ok: true, status: res.status, url: res.url, text, timing };
      } catch (e) {
        return { ok: false, error: ctrl.signal.aborted ? args.timeoutError : String(e),
          timing: measure(performance.now()) };
      } finally {
        clearTimeout(timer);
      }
    },
    {
      courtValue,
      courtLabel,
      slot,
      collectTiming,
      timeoutMs: SUBMIT_RESULT_TIMEOUT_MS,
      timeoutError: SUBMIT_TIMEOUT_ERROR,
    }
  );
}

/**
 * Fetch reservations.php through the page's own session and check whether OUR
 * username appears as a table-cell text node (`>username<`) — the cell-level
 * match means a site-wide "logged in as X" echo can never count as a booking
 * row. Used to double-check ambiguous submit outcomes.
 */
async function verifyBookedOnReservations(page: Page, username: string): Promise<boolean> {
  try {
    const res: PageFetchResult = await page.evaluate(async (timeoutMs) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const r = await fetch('reservations.php', {
          credentials: 'same-origin',
          signal: ctrl.signal,
        });
        return { ok: true, status: r.status, url: r.url, text: await r.text() };
      } catch (e) {
        return { ok: false, error: String(e) };
      } finally {
        clearTimeout(timer);
      }
    }, RESERVATIONS_CHECK_TIMEOUT_MS);
    if (!res.ok || !res.text) return false;
    if (!res.text.includes(RESERVATION_PAGE_HEADER)) return false;
    const esc = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`>\\s*${esc}\\s*<`).test(res.text);
  } catch {
    return false;
  }
}

/**
 * Safety net for ambiguous submit results: before trusting any non-success
 * outcome, look at the reservations page — if our row is there, the booking
 * happened regardless of what the response looked like. This closes two
 * failure classes seen on 2026-08-22:
 *   - "booked but reported ERROR/FAIL" (response lost/odd → we would have
 *     misreported an actual booking), and
 *   - the double-submit that follows it (a retry on another court while the
 *     first POST had in fact succeeded).
 * A negative check is NOT proof of failure (the reservations view may window
 * its rows), so it only ever upgrades an outcome, never downgrades one.
 */
async function confirmViaReservationsIfUnclear(
  page: Page,
  username: string,
  outcome: AttemptOutcome
): Promise<AttemptOutcome> {
  if (outcome.type === 'success') return outcome;
  const booked = await verifyBookedOnReservations(page, username);
  return booked ? { type: 'success' } : outcome;
}

/**
 * One fetch-mode booking attempt for (court, slot): set/inject selections,
 * POST the form, classify the response (alerts included), and double-check
 * reservations on anything that is not a clear success. The page never
 * navigates, so the caller can retry the next court with no reset/goto.
 *
 * `confirm: false` skips that reservations double-check — for the wipe-guard
 * hold, which re-reads the whole list before it ever submits again.
 */
async function attemptBookingFetch(
  page: Page,
  court: CourtInfo,
  slot: string,
  username: string,
  preselected = false,
  opts: { confirm?: boolean; tag?: string } = {}
): Promise<AttemptOutcome> {
  const confirm = opts.confirm ?? true;
  const tag = opts.tag ?? 'fetch_submit';
  const t0 = Date.now();
  const res = await setSelectionAndSubmitViaFetch(
    page,
    preselected ? null : court.value,
    court.label,
    slot,
    tag === 'fetch_submit'
  );
  const evaluatedAt = Date.now();
  const timeout = res.error === SUBMIT_TIMEOUT_ERROR;
  let outcome: AttemptOutcome = res.ok
    ? classifyOutcome(res.url ?? page.url(), res.text ?? '', username, extractAlertMessages(res.text ?? ''))
    : { type: 'submit-fail', reason: `fetch submit failed: ${res.error ?? 'unknown'}` };
  let verifyMs: number | null = null;
  // Even a timed-out POST may have booked. Keep the existing check before retry.
  if (confirm && (res.ok || timeout) && outcome.type !== 'success') {
    const before = performance.now();
    outcome = await confirmViaReservationsIfUnclear(page, username, outcome);
    verifyMs = Math.round((performance.now() - before) * 10) / 10;
  }
  const totalMs = Date.now() - t0;
  if (res.ok || timeout) {
    console.log(
      `[perf] ${username} ${tag} court=${court.label} slot=${slot} ` +
        `post=${totalMs}ms status=${res.status ?? '-'} outcome=${outcome.type}` +
        (timeout ? ` (${SUBMIT_TIMEOUT_ERROR})` : '')
    );
  }
  if (tag === 'fetch_submit') {
    console.log(`[network] ${username} ${JSON.stringify({
      court: court.label, slot, status: res.status ?? null, outcome: outcome.type,
      timeout, dispatch_at_ms: t0, evaluate_ms: evaluatedAt - t0, ...res.timing,
      verify_ms: verifyMs, total_ms: totalMs,
    })}`);
  }
  return outcome;
}

/** Mode dispatch used by the retry loop: fetch (default) or the click path. */
async function attemptBooking(
  page: Page,
  court: CourtInfo,
  slot: string,
  username: string
): Promise<AttemptOutcome> {
  return submitVia() === 'fetch'
    ? attemptBookingFetch(page, court, slot, username)
    : attemptSubmitBooking(page, court, slot, username);
}

/**
 * On success the fetch path never navigated, so park the page on
 * reservations.php before the §7 proof screenshot — the shot then shows the
 * actual booking row. Best-effort: on any error the current page is shot.
 */
async function gotoReservationsProof(page: Page): Promise<void> {
  try {
    const target = new URL('reservations.php', page.url()).toString();
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 5000 });
  } catch {
    /* keep whatever page we have — screenshot still taken */
  }
}

/**
 * Report the court the server ACTUALLY booked, read from the reservations.php
 * row (columns ชื่อผู้ใช้ / สนาม / เวลา), instead of the label we submitted.
 * A stale cached id books whatever court now owns it — on 2026-09-28 three
 * "แบดมินตัน5" PASSes were really แบดมินตัน6. When the row disagrees, the
 * result is corrected and the cache learns (label, submittedValue), which also
 * evicts the wrong label. Best-effort: if the row can't be read (page not on
 * reservations.php, layout change), the submitted label stands.
 */
async function recordActualCourt(
  page: Page,
  result: BookingResult,
  username: string,
  submittedValue: string | undefined
): Promise<void> {
  let actual: unknown;
  try {
    actual = await page.evaluate((user) => {
      const rows = Array.from(document.querySelectorAll('table tr'));
      const header = rows.find((r) => r.querySelector('th'));
      const heads = header
        ? Array.from(header.querySelectorAll('th')).map((c) => (c.textContent ?? '').trim())
        : [];
      const userCol = heads.indexOf('ชื่อผู้ใช้');
      const courtCol = heads.indexOf('สนาม');
      if (courtCol < 0) return null;
      const cells = rows
        .map((r) => Array.from(r.querySelectorAll('td')).map((c) => (c.textContent ?? '').trim()))
        .filter((c) => c.length > courtCol);
      // With a user column, only OUR row counts. (It used to fall back to "the
      // only row" — but the list is global: after the post-noon wipe that one
      // row can be someone else's, and adopting it would also have taught the
      // court-id cache a wrong pair.)
      const mine =
        userCol >= 0
          ? cells.find((c) => c[userCol] === user)
          : cells.length === 1
            ? cells[0]
            : undefined;
      return mine ? mine[courtCol] : null;
    }, username);
  } catch {
    return; // mock page / navigation race — keep the submitted label
  }
  if (typeof actual !== 'string' || !actual.includes('แบดมินตัน')) return;
  if (actual === result.court_booked) return;
  console.warn(
    `[bookingFlow] ${username} submitted ${result.court_booked} (id=${submittedValue ?? '?'}) ` +
      `but reservations.php shows ${actual} — reporting ${actual}`
  );
  result.court_booked = actual;
  if (submittedValue) updateCourtIds([{ label: actual, value: submittedValue }]);
}

// ---------- timed, non-blocking cleanup ----------

const CLOSE_HANG_WARN_MS = 30_000;

/**
 * Run a close() with a per-step timing log and a 30s hang watchdog. Returns
 * once the close completes OR the watchdog fires — in the latter case the
 * close keeps running detached and a follow-up line logs when (if) it finally
 * finishes. Never throws. Used for every context/browser teardown so a hung
 * Chrome shutdown can no longer sit between "booking done" and "results
 * delivered" (the unexplained ~11-minute gap of 2026-08-22).
 */
export async function closeWithTiming(tag: string, close: () => Promise<void>): Promise<void> {
  const t0 = Date.now();
  const closing = close().catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    closing.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), CLOSE_HANG_WARN_MS);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (timedOut) {
    console.warn(
      `[cleanup] ${tag} close hung >${CLOSE_HANG_WARN_MS}ms — continuing in background`
    );
    void closing.then(() =>
      console.warn(`[cleanup] ${tag} close finally finished after ${Date.now() - t0}ms`)
    );
    return;
  }
  console.log(`[cleanup] ${tag} close=${Date.now() - t0}ms`);
}

/**
 * browser.newContext() bounded by `ms`. On timeout this throws (the caller's
 * catch reports ERROR); a context that still shows up afterwards is closed
 * the moment it arrives, so giving up never leaks one (BR-04).
 */
async function newContextWithin(
  browser: Browser,
  username: string,
  ms: number
): Promise<BrowserContext> {
  const creating = browser.newContext({ storageState: undefined });
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`newContext timeout (${ms / 1000}s)`)), ms);
  });
  try {
    return await Promise.race([creating, timedOut]);
  } catch (err) {
    creating.then(
      (late) => void closeWithTiming(`late ctx ${username}`, () => late.close()),
      () => {}
    );
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Noon fast path for a deep-prewarmed page. Court and slot were selected at
 * T-5min, so this function arms request telemetry and clicks confirm without
 * reading or changing any dropdown first.
 */
async function attemptSubmitPreselectedBooking(
  page: Page,
  username: string,
  courtLabel: string,
  slot: string
): Promise<AttemptOutcome> {
  const clickStartedAt = Date.now();
  const submitBtn = page
    .locator('button:has-text("จอง"), input[type="submit"][value*="จอง" i]')
    .first();

  let outcome;
  try {
    outcome = await clickSubmitAndAwaitOutcome(page, submitBtn);
  } catch {
    return { type: 'submit-fail', reason: 'deep-prewarm submit click failed' };
  }

  const requestDelay = outcome.postDelayMs === null ? 'not-observed' : `${outcome.postDelayMs}ms`;
  console.log(
    `[perf] ${username} fast_confirm court=${courtLabel} slot=${slot} ` +
      `click_started=${new Date(clickStartedAt).toISOString()} request_delay=${requestDelay} ` +
      `post_observed=${outcome.postObserved} url=${page.url()}`
  );

  const classified = await classifySubmissionResult(page, username, outcome.dialogMessages);
  return confirmViaReservationsIfUnclear(page, username, classified);
}

async function attemptSubmitBooking(
  page: Page,
  court: CourtInfo,
  slot: string,
  username: string
): Promise<AttemptOutcome> {
  return (
    (await selectCourtAndSlot(page, court, slot)) ??
    (await clickSubmitAndClassify(page, court, slot, username))
  );
}

/** Click path, step 1: pick the court, wait for its slot list, pick the slot.
 *  null = ready to click; otherwise why not (nothing was submitted). */
async function selectCourtAndSlot(
  page: Page,
  court: CourtInfo,
  slot: string
): Promise<AttemptOutcome | null> {
  const tStart = Date.now();
  try {
    await page.locator('#court').selectOption(court.value, { timeout: 3000 });
  } catch {
    return { type: 'submit-fail', reason: 'selectOption(court) timeout' };
  }

  // Wait for the AJAX response + dropdown to populate (short window)
  await Promise.race([
    page.waitForResponse(
      (r) => r.url().includes(RESERVED_TIMES_PATH),
      { timeout: 3000 }
    ),
    page.waitForFunction(
      () => {
        const sel = document.querySelector('#time') as HTMLSelectElement | null;
        return sel !== null && sel.options.length > 0 && sel.options[0].value !== '';
      },
      undefined, // arg slot — options must be param 3, else the 30s default applies
      { timeout: 3000 }
    ),
  ]).catch(() => null);
  console.log(`[perf] attempt court=${court.label} slot=${slot} select_court_ajax=${Date.now() - tStart}ms`);

  const tSelectSlot = Date.now();
  try {
    await page.locator('#time').selectOption(slot, { timeout: 3000 });
  } catch {
    return { type: 'submit-fail', reason: 'slot not in dropdown (race?)' };
  }
  console.log(`[perf] attempt court=${court.label} slot=${slot} select_slot=${Date.now() - tSelectSlot}ms`);
  return null;
}

/** Click path, step 2: press จอง and classify the answer. */
async function clickSubmitAndClassify(
  page: Page,
  court: CourtInfo,
  slot: string,
  username: string
): Promise<AttemptOutcome> {
  const submitBtn = page
    .locator('button:has-text("จอง"), input[type="submit"][value*="จอง" i]')
    .first();

  const tSubmit = Date.now();
  let outcome;
  try {
    outcome = await clickSubmitAndAwaitOutcome(page, submitBtn);
  } catch {
    return { type: 'submit-fail', reason: 'submit click failed' };
  }
  console.log(
    `[perf] attempt court=${court.label} slot=${slot} submit=${Date.now() - tSubmit}ms ` +
      `post_observed=${outcome.postObserved} url=${page.url()}`
  );
  const classified = await classifySubmissionResult(page, username, outcome.dialogMessages);
  return confirmViaReservationsIfUnclear(page, username, classified);
}

/**
 * Navigate back to the booking page so the next attempt starts from a clean state.
 * After a submit, the server may redirect to a confirmation page; without this,
 * re-selecting a court would target the wrong page.
 *
 * Perf: prefer `history.back()` (no network round-trip when the previous entry
 * in the tab's history is booking.php — typical after a submit-fail since
 * attemptSubmitBooking lands us on the post-submit confirm/failure page).
 * Falls back to `page.goto(BOOKING_URL)` if back doesn't land on booking.php
 * within 1.5s or the #court selector doesn't appear. Net effect on the retry
 * loop: ~1-3s saved per race-loss × N race-loss accounts.
 */
async function resetToBookingPage(page: Page): Promise<void> {
  if (page.url().includes('booking.php')) return;

  // Soft path — back-nav to booking.php if we can confirm it within 1.5s.
  try {
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 1500 });
    if (page.url().includes('booking.php')) {
      await page.waitForSelector('#court', { timeout: 2000 });
      return;
    }
  } catch {
    /* goBack timed out or no history entry — fall through to goto */
  }

  // Hard path — full re-navigation. Same semantics as before this optimization.
  await page.goto(BOOKING_URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('#court', { timeout: 10000 });
}

/**
 * Build priority-ordered court list from a config-driven priority array.
 *
 * Layered behavior:
 *   1. Priority list (config-driven) — entries that exist in `available`,
 *      in given order.
 *   2. Safety net — remaining badminton courts (the dropdown order may have
 *      inserted แบดมินตัน3/5/6 after the priority entries) appended in
 *      their original dropdown order.
 *
 * Within a court the per-account slot is the ONLY slot tried (slot priority
 * is the user's chosen slot — no per-court slot fallback, by user direction).
 *
 * Replaces the older `prioritizeCourts(assigned, available)` which was driven
 * by the now-deprecated per-account `court` field.
 */
export function buildCourtPriority(
  priorityList: string[],
  available: CourtInfo[]
): CourtInfo[] {
  const out: CourtInfo[] = [];
  const seen = new Set<string>();
  // Layer 1: config-driven priority, only entries present in the dropdown.
  for (const label of priorityList) {
    const court = available.find((c) => c.label === label);
    if (court && !seen.has(court.label)) {
      out.push(court);
      seen.add(court.label);
    }
  }
  // Layer 2: safety net — remaining badminton courts in dropdown order.
  for (const court of available) {
    if (!seen.has(court.label)) {
      out.push(court);
      seen.add(court.label);
    }
  }
  return out;
}

// ---------- post-noon wipe hold (see src/wipeGuard.ts) ----------

/** Re-book submits one account may spend inside the hold window. */
const HOLD_MAX_SUBMITS = 6;

/** Fetch mode posts the page's own form, so a re-book needs booking.php. */
async function ensureBookingForm(page: Page): Promise<boolean> {
  if (submitVia() === 'click') return true; // attemptSubmitBooking resets itself
  if (page.url().includes('booking.php')) return true;
  try {
    await page.goto(new URL('booking.php', page.url()).toString(), {
      waitUntil: 'domcontentloaded',
      timeout: 10_000,
    });
    await page.waitForSelector('#court', { timeout: 5_000 });
    return page.url().includes('booking.php');
  } catch {
    return false;
  }
}

/** One re-book submit inside the hold. No reservations double-check: the hold
 *  reads the whole list again before it submits anything else. null = nothing
 *  was sent: click mode's page reset or court/slot selection ran past
 *  `deadline`, so the button was never pressed. */
async function attemptHoldBooking(
  page: Page,
  court: CourtInfo,
  slot: string,
  username: string,
  deadline: number
): Promise<AttemptOutcome | null> {
  if (submitVia() === 'click') {
    await resetToBookingPage(page).catch(() => {});
    if (Date.now() >= deadline) return null;
    const notReady = await selectCourtAndSlot(page, court, slot);
    if (notReady) return notReady;
    // Selecting waits on the site's slot AJAX — check again right before the click.
    if (Date.now() >= deadline) return null;
    return clickSubmitAndClassify(page, court, slot, username);
  }
  return attemptBookingFetch(page, court, slot, username, false, {
    confirm: false,
    tag: 'hold_submit',
  });
}

/** Short Thai label for a failed hold submit (DM-sized). */
function holdFailLabel(court: string, reason: string): string {
  const kind = failKind(reason);
  if (kind === 'race-loss') return `${court} มีคนจองก่อน`;
  if (kind === 'db-error') return `${court} เว็บบันทึกไม่ได้`;
  return `${court} ${reason.replace(/\s+/g, ' ').slice(0, 60)}`;
}

/**
 * After the first wave: hold until the guard's window closes, watching our
 * row in reservations.php. A missing row — wiped by the site, or never
 * booked — means submit again on the first free working court. The final
 * status comes from the list itself: PASS only when our row is in it.
 *
 * Never submits while a list requested after our last answered submit still
 * shows our row, so it cannot stack a second booking on a live one. Never
 * starts a submit once the window has closed — one already in flight may
 * answer late and is recorded, but nothing new goes out. Mutates `result`;
 * never throws past its caller's catch.
 */
async function holdForWipe(
  page: Page,
  result: BookingResult,
  account: Account,
  guard: WipeGuard,
  firstBooked: { label: string; value?: string } | null,
  onProofReady: () => void
): Promise<void> {
  const user = account.username;
  const firstWave = result.status;
  const firstReason = result.fail_reason;
  let booked = firstWave === 'PASS' ? firstBooked : null;
  guard.register(user, page);
  for (const t of result.attempts) {
    if (t.outcome === 'success') guard.noteAttempt(t.court, 'success');
    else if (t.outcome === 'submit-fail') guard.noteAttempt(t.court, failKind(t.reason));
  }

  // Newest list already handled. Every wait must be for a NEWER one: waiting
  // again on the same `after` hands back the same snapshot at once, and that
  // loop never leaves the microtask queue — timers (the hold deadline
  // included) and I/O starve and the whole process hangs.
  let seenUpTo = Date.now();
  let submits = 0;
  let wipes = 0;
  let firstWipeSeenAt: number | null = null;
  let serverSaysBooked = false;
  let lastFail: string | null = null;
  const windowOpen = (): boolean => Date.now() < guard.deadline;

  for (;;) {
    const snap = await guard.nextSnapshot(seenUpTo);
    if (!snap) break; // hold window over
    seenUpTo = snap.issuedAt;
    if (snap.rows.some((r) => r.user === user)) continue; // ours is there — keep watching

    // A list requested after our last answered submit has no row for us.
    if (booked) {
      wipes += 1;
      firstWipeSeenAt ??= snap.issuedAt;
      console.warn(
        `[wipe] ${user} row gone at +${guard.since(snap.issuedAt)}ms ` +
          `(had ${booked.label}/${account.slot}) — re-booking`
      );
      result.attempts.push({
        court: booked.label,
        slot: account.slot,
        outcome: 'wiped',
        reason: `row gone at +${guard.since(snap.issuedAt)}ms`,
      });
      booked = null;
    }
    if (serverSaysBooked || submits >= HOLD_MAX_SUBMITS) continue;
    if (!windowOpen()) break; // a list answered after the deadline starts nothing
    const courts = guard.candidatesFor(user, snap);
    if (courts.length === 0) continue; // slot taken everywhere — wait for the list to change

    guard.setBusy(user, true);
    try {
      if (!(await ensureBookingForm(page))) {
        lastFail = 'เปิดหน้าจองไม่ได้';
        continue;
      }
      for (const court of courts) {
        if (submits >= HOLD_MAX_SUBMITS) break;
        // Checked before EVERY new submit: the previous one (or the page
        // load above) may have answered after the deadline.
        if (!windowOpen()) break;
        const outcome = await attemptHoldBooking(page, court, account.slot, user, guard.deadline);
        if (!outcome) break;
        submits += 1;
        if (outcome.type === 'success') {
          guard.noteAttempt(court.label, 'success');
          result.attempts.push({ court: court.label, slot: account.slot, outcome: 'success', reason: 'hold' });
          booked = { label: court.label, value: court.value };
          break;
        }
        if (outcome.type === 'already-booked') {
          // The site says we hold a booking; the next list must show it.
          // Never submit again this hold.
          serverSaysBooked = true;
          result.attempts.push({
            court: court.label,
            slot: account.slot,
            outcome: 'submit-fail',
            reason: 'hold: already-booked',
          });
          break;
        }
        const reason = outcome.type === 'submit-fail' ? outcome.reason : outcome.type;
        const kind = failKind(reason);
        guard.noteAttempt(court.label, kind);
        result.attempts.push({
          court: court.label,
          slot: account.slot,
          outcome: 'submit-fail',
          reason: `hold: ${reason}`,
        });
        lastFail = holdFailLabel(court.label, reason);
        // Lost race / DB error: provably not booked — next court now.
        // Anything else is unclear: re-read the list before submitting again.
        if (kind !== 'race-loss' && kind !== 'db-error') break;
      }
    } finally {
      guard.setBusy(user, false);
      seenUpTo = Date.now(); // the next list must postdate our submits
    }
  }

  // ---- verdict: a list requested now, after the window closed ----
  // Never a snapshot the guard took earlier: a row seen at +1.5s can be wiped
  // at +2s, and if every poll after that failed, the old snapshot would pass
  // a deleted booking as proof. Bounded by the snapshot's own fetch timeout.
  const snap = await finalReservationSnapshot(page, onProofReady);
  const mine = snap?.rows.find((r) => r.user === user) ?? null;
  result.verification = {
    checked_at: snap ? new Date(snap.issuedAt).toISOString() : null,
    row: mine ? { court: mine.court, slot: mine.slot, no: mine.no } : null,
    wipe_detected_at: guard.wipeAt === null ? null : new Date(guard.wipeAt).toISOString(),
    first_wave_status: firstWave,
    hold_submits: submits,
  };
  if (!snap) {
    console.warn(
      `[verify] ${user} reservations.php unreadable at +${guard.since()}ms — ` +
        `${result.status} left unverified (first wave ${firstWave}` +
        `${wipes ? `, wiped x${wipes}` : ''}${submits ? `, ${submits} hold submit(s)` : ''})`
    );
    return;
  }
  if (mine) {
    if (booked && booked.label !== mine.court) {
      // Same lesson as recordActualCourt: the submitted id belongs to the
      // court the list shows.
      console.warn(
        `[bookingFlow] ${user} submitted ${booked.label} (id=${booked.value ?? '?'}) ` +
          `but reservations.php shows ${mine.court} — reporting ${mine.court}`
      );
      if (booked.value) updateCourtIds([{ label: mine.court, value: booked.value }]);
    }
    result.status = 'PASS';
    result.court_booked = mine.court;
    result.fail_reason = null;
  } else {
    result.status = 'FAIL';
    result.court_booked = null;
    const at = firstWipeSeenAt ?? guard.wipeAt;
    const when = at === null ? '' : ` (+${(guard.since(at) / 1000).toFixed(1)}s)`;
    if (serverSaysBooked) {
      result.fail_reason = 'เว็บตอบว่าจองวันนี้แล้ว แต่ไม่พบชื่อใน reservations.php — ให้เช็คหน้าเว็บ';
    } else if (wipes > 0) {
      result.fail_reason =
        `การจองถูกเว็บลบหลังเที่ยง${when} — จองใหม่ไม่สำเร็จ: ` +
        (lastFail ?? 'ไม่มีสนามว่าง');
    } else if (firstWave === 'PASS') {
      result.fail_reason = `ไม่พบการจองใน reservations.php (ตรวจที่ +${(guard.since(snap.issuedAt) / 1000).toFixed(1)}s)`;
    } else {
      result.fail_reason =
        submits > 0 && lastFail ? `${firstReason}; หลังเว็บล้าง: ${lastFail}` : firstReason;
    }
  }
  console.log(
    `[verify] ${user} ${result.status} row=${mine ? `${mine.court}/${mine.slot}#${mine.no}` : '-'} ` +
      `at +${guard.since(snap.issuedAt)}ms (first wave ${firstWave}` +
      `${wipes ? `, wiped x${wipes}` : ''}${submits ? `, ${submits} hold submit(s)` : ''})`
  );
}

// ---------- main entry ----------

export async function bookOneAccount(
  account: Account,
  options: FlowOptions = {}
): Promise<BookingResult> {
  const triggered_at = new Date().toISOString();
  const start = Date.now();
  const screenshotsDir = options.screenshotsDir ?? DEFAULT_SCREENSHOTS_DIR;
  const screenshot = path.join(screenshotsDir, `${account.username}.png`);
  const deadlineMs = options.retryDeadlineMs ?? DEFAULT_RETRY_DEADLINE_MS;
  // Treat undefined courtPriority as "no priority list" — degrades to the
  // safety-net-only path (every court tried in dropdown order).
  const priorityCourts = options.courtPriority ?? [];

  const result: BookingResult = {
    username: account.username,
    triggered_at,
    court_attempted: priorityCourts[0] ?? account.court ?? '',
    court_booked: null,
    slot: account.slot,
    status: 'ERROR',
    fail_reason: null,
    screenshot,
    duration_ms: 0,
    attempts: [],
  };

  let browser: Browser | null = options.browser ?? null;
  let ownBrowser = false;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  const deepPrewarmed = options.prewarmedBookingPage !== undefined;

  // Wipe guard (src/wipeGuard.ts): with it, the first wave's PASS/FAIL is
  // provisional and the §7 proof waits for the hold — the page must stay on
  // booking.php so a re-book can submit at once. Without it (CLI, tests,
  // WIPE_GUARD=0) every exit behaves exactly as before.
  const guard = options.dryRun ? undefined : options.wipeGuard;
  let lastBooked: { label: string; value?: string } | null = null;
  const proofPass = async (p: Page, label: string, value: string | undefined): Promise<void> => {
    lastBooked = { label, value };
    if (guard) return;
    if (!p.url().includes(RESERVATIONS_URL_MARKER)) await gotoReservationsProof(p);
    await recordActualCourt(p, result, account.username, value);
    await shoot(p, screenshot);
  };
  const proofFail = async (p: Page): Promise<void> => {
    if (!guard) await shoot(p, screenshot);
  };
  /** Every PASS/FAIL exit of a logged-in account goes through here. */
  const finish = async (): Promise<BookingResult> => {
    if (!guard || !page) return result;
    const proofPage = page;
    let proofShot: Promise<void> | undefined;
    if (result.status === 'PASS' || result.status === 'FAIL') {
      try {
        await holdForWipe(page, result, account, guard, lastBooked, () => {
          // Capture in parallel with the read-only table check on the same document.
          proofShot = shoot(proofPage, screenshot).catch(() => {});
        });
      } catch (err) {
        console.warn(`[wipe] ${account.username} hold aborted (${err}) — first-wave result kept`);
      }
    }
    guard.release(account.username);
    // A completed hold already navigated to the fresh proof document.
    try {
      if (!result.verification && !page.url().includes(RESERVATIONS_URL_MARKER)) await gotoReservationsProof(page);
      await (proofShot ?? shoot(page, screenshot));
    } catch {
      /* best-effort — a failed screenshot must not turn a verified result into ERROR */
    }
    return result;
  };

  try {
    // ---- Deep-prewarm fast path ----
    // The engine already verified and selected (court, slot) at T-5min. There
    // must be no await, dropdown read, context creation, or availability fetch
    // before this click: Promise.all callers therefore dispatch every account's
    // click in the same JavaScript tick.
    if (deepPrewarmed) {
      page = options.prewarmedBookingPage!;
      if (!page.url().includes('booking.php')) {
        result.status = 'FAIL';
        result.fail_reason = `deep-prewarm: page not on booking.php (${page.url()})`;
        if (!options.dryRun) await proofFail(page);
        return await finish();
      }
      const courtLabel = options.prewarmedCourtLabel ?? priorityCourts[0];
      if (!courtLabel) {
        result.status = 'FAIL';
        result.fail_reason = 'deep-prewarm: selected court label missing';
        if (!options.dryRun) await proofFail(page);
        return await finish();
      }

      if (options.dryRun) {
        result.attempts.push({
          court: courtLabel,
          slot: account.slot,
          outcome: 'dry-run-would-book',
        });
        result.court_booked = courtLabel;
        result.status = 'DRY-RUN';
        result.fail_reason = `would book ${courtLabel}/${account.slot} (submit skipped)`;
        await shoot(page, screenshot);
        return result;
      }

      // Fetch mode: when the engine supplies a court VALUE, set/inject it at
      // submit time (single evaluate — same cost as trusting the DOM). This is
      // what lets the engine RETARGET a page-ready account to its de-conflicted
      // court without touching the dropdown beforehand. Only when no value is
      // supplied do we fall back to whatever the prewarm left selected.
      const outcome =
        submitVia() === 'fetch'
          ? await attemptBookingFetch(
              page,
              { label: courtLabel, value: options.prewarmedCourtValue ?? '' },
              account.slot,
              account.username,
              /* preselected= */ !options.prewarmedCourtValue
            )
          : await attemptSubmitPreselectedBooking(page, account.username, courtLabel, account.slot);
      if (outcome.type === 'success') {
        result.attempts.push({ court: courtLabel, slot: account.slot, outcome: 'success' });
        result.court_booked = courtLabel;
        result.status = 'PASS';
        result.fail_reason = null;
        await proofPass(page, courtLabel, options.prewarmedCourtValue);
        return await finish();
      }
      if (outcome.type === 'already-booked') {
        result.attempts.push({
          court: courtLabel,
          slot: account.slot,
          outcome: 'submit-fail',
          reason: 'already-booked',
        });
        result.status = 'FAIL';
        result.fail_reason = 'server: already booked today';
        await proofFail(page);
        return await finish();
      }

      result.attempts.push({
        court: courtLabel,
        slot: account.slot,
        outcome: 'submit-fail',
        reason:
          outcome.type === 'submit-fail'
            ? outcome.reason
            : 'slot-not-available after deep-prewarm submit',
      });
      if (outcome.type === 'submit-fail') guard?.noteRetryError(courtLabel, account.username, outcome.reason);
      // Only a failed fast-confirm is allowed to enter the slower discovery +
      // fallback path. Restore booking.php if the submit response navigated away.
      await resetToBookingPage(page);
    } else if (options.loginReadyPage) {
      // ---- Login-ready path ----
      // Logged in at T-5min but pre-select was impossible (the 11:55 dropdown
      // still showed yesterday's data and omitted the target court). Engine
      // owns the context. Fast path: inject the first priority court whose
      // dropdown id we have cached and POST on the STALE page — no reload.
      page = options.loginReadyPage;
      const cachedTarget = priorityCourts
        .map((label) => ({ label, value: getCourtId(label) }))
        .find((c): c is CourtInfo => c.value !== undefined);

      if (options.dryRun) {
        const plan = cachedTarget
          ? `inject+submit ${cachedTarget.label}`
          : `reload+select ${priorityCourts[0] ?? '?'}`;
        result.attempts.push({
          court: cachedTarget?.label ?? priorityCourts[0] ?? '-',
          slot: account.slot,
          outcome: 'dry-run-would-book',
        });
        result.court_booked = cachedTarget?.label ?? priorityCourts[0] ?? null;
        result.status = 'DRY-RUN';
        result.fail_reason = `login-ready: would ${plan}/${account.slot} (submit skipped)`;
        await shoot(page, screenshot);
        return result;
      }

      if (submitVia() === 'fetch' && cachedTarget) {
        const outcome = await attemptBookingFetch(
          page,
          cachedTarget,
          account.slot,
          account.username
        );
        if (outcome.type === 'success') {
          result.attempts.push({ court: cachedTarget.label, slot: account.slot, outcome: 'success' });
          result.court_booked = cachedTarget.label;
          result.status = 'PASS';
          result.fail_reason = null;
          await proofPass(page, cachedTarget.label, cachedTarget.value);
          return await finish();
        }
        if (outcome.type === 'already-booked') {
          result.attempts.push({
            court: cachedTarget.label,
            slot: account.slot,
            outcome: 'submit-fail',
            reason: 'already-booked',
          });
          result.status = 'FAIL';
          result.fail_reason = 'server: already booked today';
          await proofFail(page);
          return await finish();
        }
        result.attempts.push({
          court: cachedTarget.label,
          slot: account.slot,
          outcome: 'submit-fail',
          reason: outcome.type === 'submit-fail' ? outcome.reason : undefined,
        });
        if (outcome.type === 'submit-fail') guard?.noteRetryError(cachedTarget.label, account.username, outcome.reason);
      }

      // Fall through: reload for the fresh post-reset dropdown, then the
      // normal discovery + retry loop below.
      const tReload = Date.now();
      await page.goto(new URL('booking.php', page.url()).toString(), {
        waitUntil: 'domcontentloaded',
        timeout: 15000,
      });
      await page.waitForSelector('#court', { timeout: 10000 }).catch(() => null);
      console.log(`[perf] ${account.username} login_ready_reload=${Date.now() - tReload}ms`);
    } else {
      // Standard path: create the account's isolated context, navigate, fill,
      // and submit. Prewarmed paths already own their isolated contexts.
      if (!browser) {
        browser = await chromium.launch({ channel: 'chrome', headless: true });
        ownBrowser = true;
      }
      context = await newContextWithin(browser, account.username, NEW_CONTEXT_TIMEOUT_MS);
      page = await context.newPage();
      await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.locator('input[name="username"]').fill(account.username);
      await page.locator('input[name="password"]').fill(account.password);
      await page.locator('input[type="submit"]').click();
      await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => null);
    }

    // Login can land on either booking.php (normal) or reservations.php (if user
    // already booked today — server redirects to their existing reservation view).
    // reservations.php is not a login failure; it's a "already booked" state.
    if (page.url().includes('reservations.php')) {
      result.status = 'FAIL';
      result.fail_reason = 'already booked today (reservations.php after login)';
      if (!options.dryRun) await proofFail(page);
      return await finish();
    }
    if (!page.url().includes('booking.php')) {
      result.status = 'FAIL';
      result.fail_reason = `login failed (landed on ${page.url()})`;
      if (!options.dryRun) await shoot(page, screenshot);
      return result;
    }

    console.log(`[perf] ${account.username} login_end=${Date.now() - start}ms`);

    // ---- Parallel discovery: query all 6 courts in one round-trip ----
    // Computes BOTH (a) which courts have open slots AND (b) the per-court slot
    // list. With `date` included, the response matches what the page's own onchange
    // handler shows in the #time dropdown — so we don't need a separate dropdown
    // read per court (saves ~500ms × courts-to-try).
    const allBadmintonCourts = await getBadmintonCourts(page);
    // Opportunistic cache merge: every fresh dropdown read teaches us stable
    // court ids that the login-ready fast path relies on tomorrow.
    updateCourtIds(allBadmintonCourts);

    // In fetch mode, courts MISSING from the rendered dropdown can still be
    // tried by injecting their cached id — the dropdown omits fully-booked
    // courts, but post-reset those may be exactly the open ones. This keeps
    // the §3.4 priority coverage even when the DOM under-reports.
    const knownCourts: CourtInfo[] = [...allBadmintonCourts];
    if (submitVia() === 'fetch') {
      for (const label of priorityCourts) {
        if (knownCourts.some((c) => c.label === label)) continue;
        const value = getCourtId(label);
        // Never inject an id the dropdown already shows under another label —
        // that id was reassigned, and trying it twice wastes a fallback step.
        if (value !== undefined && !knownCourts.some((c) => c.value === value)) {
          knownCourts.push({ label, value });
        }
      }
    }

    const courtValues = knownCourts.map((c) => c.value);
    const tFetchStd = Date.now();
    const reservedByValue = await fetchAllReservedTimes(page, courtValues);
    console.log(`[perf] ${account.username} fetch_reserved=${Date.now() - tFetchStd}ms`);

    const availableByValue = new Map<string, string[]>();
    for (const court of knownCourts) {
      const reserved = reservedByValue.get(court.value) ?? [];
      const available = ALL_SLOTS.filter((s) => !reserved.includes(s));
      availableByValue.set(court.value, available);
    }

    // ---- Retry-with-fallback loop ----
    const deadline = Date.now() + deadlineMs;
    const courtsToTry = buildCourtPriority(priorityCourts, knownCourts);

    let booked: { court: string; value: string; slot: string } | null = null;
    let earlyExit: 'already-booked' | null = null;
    // After a failed submit, the server may redirect us to a confirmation/failure
    // page. We only need to navigate back to booking.php before the NEXT attempt.
    // On the first attempt we're already on booking.php — skip the reset.
    let onBookingPage = true;
    // An unavailable dropdown entry is not a POST. Preserve the first
    // eligible submit even on the standard (non-prewarmed) path.
    let submitted = result.attempts.length > 0;

    outer: for (const court of courtsToTry) {
      if (Date.now() >= deadline) break;

      const available = availableByValue.get(court.value) ?? [];

      // Grace retry for the priority[0] court when the /get_reserved_times
      // snapshot says all slots are taken — but the server-side fairness reset
      // may have completed between snapshot and now. One more submit within
      // MAX_GRACE_MS catches the clock-skew window on the priority court.
      // (For other courts we still retry the same account.slot — see below.)
      if (
        available.length === 0 &&
        court.label === priorityCourts[0] &&
        Date.now() - start < MAX_GRACE_MS
      ) {
        if (submitVia() === 'click' && !onBookingPage) {
          await resetToBookingPage(page);
          onBookingPage = true;
        }
        if (submitted && guard && guard.skipRetry(court.label)) continue;
        submitted = true;
        const graceOutcome = await attemptBooking(page, court, account.slot, account.username);
        if (graceOutcome.type === 'submit-fail') guard?.noteRetryError(court.label, account.username, graceOutcome.reason);
        if (graceOutcome.type === 'success') {
          result.attempts.push({
            court: court.label,
            slot: account.slot,
            outcome: 'success',
          });
          booked = { court: court.label, value: court.value, slot: account.slot };
          break outer;
        } else if (graceOutcome.type === 'already-booked') {
          result.attempts.push({
            court: court.label,
            slot: account.slot,
            outcome: 'submit-fail',
            reason: 'already-booked',
          });
          earlyExit = 'already-booked';
          break outer;
        }
        result.attempts.push({
          court: court.label,
          slot: account.slot,
          outcome: 'submit-fail',
          reason: `grace-retry: ${graceOutcome.type === 'submit-fail' ? graceOutcome.reason : 'unknown'}`,
        });
        onBookingPage = false;
      }

      if (available.length === 0) {
        result.attempts.push({ court: court.label, slot: '-', outcome: 'no-slots-on-court' });
        continue;
      }

      // Per user direction: only the account's own slot is attempted within any
      // court. No per-court slot fallback — if my slot isn't available here, we
      // move on to the next priority court (or fail at the end if all are full).
      const slot = account.slot;
      if (!available.includes(slot)) {
        result.attempts.push({ court: court.label, slot, outcome: 'slot-not-available' });
        continue;
      }

      if (options.dryRun) {
        result.attempts.push({ court: court.label, slot, outcome: 'dry-run-would-book' });
        booked = { court: court.label, value: court.value, slot };
        break outer;
      }

      if (submitted && guard && guard.skipRetry(court.label)) continue;

      // Real path: fetch mode sets/injects the selections and POSTs the form
      // (page stays put, so retries need no reset); click mode selects the
      // dropdowns and clicks, navigating away on submit.
      if (submitVia() === 'click' && !onBookingPage) {
        await resetToBookingPage(page);
        onBookingPage = true;
      }
      submitted = true;
      const outcome = await attemptBooking(page, court, slot, account.username);
      if (outcome.type === 'success') {
        result.attempts.push({ court: court.label, slot, outcome: 'success' });
        booked = { court: court.label, value: court.value, slot };
        break outer;
      }
      if (outcome.type === 'already-booked') {
        result.attempts.push({
          court: court.label,
          slot,
          outcome: 'submit-fail',
          reason: 'already-booked',
        });
        earlyExit = 'already-booked';
        break outer;
      }
      result.attempts.push({
        court: court.label,
        slot,
        outcome: 'submit-fail',
        reason: outcome.type === 'submit-fail' ? outcome.reason : undefined,
      });
      if (outcome.type === 'submit-fail') guard?.noteRetryError(court.label, account.username, outcome.reason);
      // submit-fail (race or other) — page is now off booking.php, must reset
      onBookingPage = false;
    }

    // ---- Result classification ----
    if (booked) {
      result.court_booked = booked.court;
      result.slot = booked.slot;
      if (options.dryRun) {
        result.status = 'DRY-RUN';
        result.fail_reason = `would book ${booked.court}/${booked.slot} (submit skipped)`;
        await shoot(page, screenshot);
        return result;
      }
      result.status = 'PASS';
      result.fail_reason = null;
      // Fetch submits never navigate — proofPass parks on reservations.php so
      // the §7 proof screenshot shows the booking row (after the hold, with
      // the wipe guard).
      await proofPass(page, booked.court, booked.value);
      return await finish();
    }

    if (earlyExit === 'already-booked') {
      result.status = 'FAIL';
      result.fail_reason = 'server: already booked today';
      if (!options.dryRun) await proofFail(page);
      return await finish();
    }

    // Exhausted all (court, slot) combinations within deadline.
    // Distinguish "slot reserved on every court" (the new invariant violation)
    // from a generic "no (court, slot) pair available" — the former is a
    // clearer signal for the user and matches the deep-prewarm abort reason.
    const slotTakenEverywhere = courtsToTry.every(
      (c) => !(availableByValue.get(c.value) ?? []).includes(account.slot)
    );
    if (slotTakenEverywhere) {
      result.status = 'FAIL';
      result.fail_reason = `slot ${account.slot} ไม่ว่างในทุกสนาม (priority + safety net exhausted)`;
      result.court_attempted = priorityCourts[0] ?? account.court ?? '';
    } else {
      const triedLabels = courtsToTry
        .filter((c) => (availableByValue.get(c.value)?.length ?? 0) === 0)
        .map((c) => `${c.label}: no slots`);
      const trail = triedLabels.length > 0 ? ` tried: ${triedLabels.slice(0, 6).join(', ')}` : '';
      result.status = 'FAIL';
      result.fail_reason = `no available (court, slot) within ${Math.round(deadlineMs / 1000)}s${trail}`;
      result.court_attempted = priorityCourts[0] ?? account.court ?? '';
    }
    if (!options.dryRun) await proofFail(page);
    return await finish();
  } catch (err) {
    result.status = 'ERROR';
    result.fail_reason = `${err}`;
    if (page && !options.dryRun) {
      try {
        // fullPage on ERROR — exception context (stack trace, console errors)
        // may render far below the fold and the post-mortem author needs it.
        await shoot(page, screenshot, true);
      } catch {
        /* ignore */
      }
    }
    return result;
  } finally {
    result.duration_ms = Date.now() - start;
    // Stop lending the page to the wipe poller BEFORE our context can close
    // (no-op when the hold already released it, or never registered it).
    guard?.release(account.username);
    // Cleanup off the critical path: browser teardown is where ~11 minutes
    // disappeared after bookings finished on 2026-08-22. close() is still
    // invoked on every exit path (BR-02), but detached + timed so a hung close
    // can never delay the result/DMs — and the timing log finally names the
    // culprit if it hangs again.
    if (context) {
      const ctx = context;
      void closeWithTiming(`ctx ${account.username}`, () => ctx.close());
    }
    if (browser && ownBrowser) {
      const b = browser;
      void closeWithTiming(`browser ${account.username}`, () => b.close());
    }
  }
}
