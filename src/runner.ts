// src/runner.ts
// Parallel release per SC-05 — all N contexts launch in the same tick via Promise.all.
// One slow login must NOT delay the others (each account is fully isolated in its own context).
//
// Performance: we launch ONE Browser instance and create N BrowserContexts from it.
// BR-01/02 only forbid reusing a *context*, not a browser — contexts are still fully
// isolated (separate cookies, localStorage, session storage, cache). This saves ~1s × (N-1)
// redundant Chromium cold starts.
//
// Two entry points:
//   - runAllAccounts(): reads config/accounts.json (used by the local CLI)
//   - runAccounts(accounts, options): accepts an explicit list (used by the Telegram bot
//     which books each user's accounts separately)

import { Browser, chromium } from 'playwright';
import { bookOneAccount, BookingResult, Account, FlowOptions } from './bookingFlow';
import { getConfig, COURTS, isBookableAccount } from './server/configLoader';
import * as fs from 'fs';
import * as path from 'path';

const REPORTS_DIR = path.resolve(__dirname, '..', 'reports');

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

export interface RunSummary {
  started_at: string;
  finished_at: string;
  total_ms: number;
  options: { dryRun: boolean };
  accounts: BookingResult[];
  counts: { PASS: number; FAIL: number; ERROR: number; 'DRY-RUN': number };
}

/** Launch one Browser and run all accounts in parallel via Promise.all. */
async function runAccountsInternal(
  list: Account[],
  options: FlowOptions & { reportName?: string } = { courtPriority: COURTS }
): Promise<RunSummary> {
  list = list.filter(isBookableAccount);
  const started_at = new Date().toISOString();
  const start = Date.now();

  console.log(`\n=== Launching ${list.length} accounts in parallel ===`);
  console.log(`Mode: ${options.dryRun ? 'DRY-RUN (skip submit)' : 'LIVE'}`);
  console.log(`Started at: ${started_at}\n`);

  // Single Chromium process shared by all contexts.
  const browser: Browser = await chromium.launch({ channel: 'chrome', headless: true });

  try {
    // SC-05: parallel release — Promise.all guarantees all start in the same tick
    const results = await Promise.all(
      list.map((account) =>
        bookOneAccount(account, { ...options, browser, courtPriority: options.courtPriority ?? COURTS }).then((result) => {
          const tag = result.status === 'PASS' ? '✓' : result.status === 'DRY-RUN' ? '◉' : '✗';
          console.log(
            `${tag} ${result.username.padEnd(12)} ${result.status.padEnd(8)} ` +
              `court=${result.court_booked ?? '-'} slot=${result.slot} ` +
              `${result.fail_reason ? `(${result.fail_reason})` : ''} ` +
              `[${result.duration_ms}ms]`
          );
          return result;
        })
      )
    );

    const finished_at = new Date().toISOString();
    const summary: RunSummary = {
      started_at,
      finished_at,
      total_ms: Date.now() - start,
      options: { dryRun: !!options.dryRun },
      accounts: results,
      counts: {
        PASS: results.filter((r) => r.status === 'PASS').length,
        FAIL: results.filter((r) => r.status === 'FAIL').length,
        ERROR: results.filter((r) => r.status === 'ERROR').length,
        'DRY-RUN': results.filter((r) => r.status === 'DRY-RUN').length,
      },
    };

    ensureDir(REPORTS_DIR);
    const stamp = started_at.replace(/[:.]/g, '-');
    const reportFile = path.join(REPORTS_DIR, `${options.reportName ?? 'run'}-${stamp}.json`);
    fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2));

    console.log(`\n=== Summary ===`);
    console.log(`PASS:      ${summary.counts.PASS}`);
    console.log(`FAIL:      ${summary.counts.FAIL}`);
    console.log(`ERROR:     ${summary.counts.ERROR}`);
    console.log(`DRY-RUN:   ${summary.counts['DRY-RUN']}`);
    console.log(`Total:     ${results.length} accounts in ${summary.total_ms}ms`);
    console.log(`\nReport saved: ${reportFile}`);

    return summary;
  } finally {
    await browser.close();
  }
}

/** Local CLI entry — reads config/accounts.json. */
export async function runAllAccounts(
  options: FlowOptions = { courtPriority: COURTS }
): Promise<RunSummary> {
  return runAccountsInternal(getConfig().accounts, options);
}

/**
 * Bot entry — accepts an explicit list of accounts.
 * The bot uses this to book a single user's accounts in isolation, or the owner's
 * 9 accounts as a single batch.
 */
export async function runAccounts(
  list: Account[],
  options: FlowOptions & { reportName?: string } = { courtPriority: COURTS }
): Promise<RunSummary> {
  return runAccountsInternal(list, options);
}
