// npm run test:perf -- [closed] [--save before.json | --compare before.json]
// npm run test:perf -- matrix   (functional scenarios, no timing thresholds)
// Keep the reference outside the checkout. Never update it during comparison.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const matrix = args[0] === 'matrix';
if (matrix) args.shift();
assert(!matrix || !args.length, 'matrix is a functional suite');
const closed = args[0] === 'closed';
if (closed) args.shift();
const [mode, file] = args;
assert(!args.length || (args.length === 2 && ['--save', '--compare'].includes(mode) && file),
  'usage: test:perf [closed] [--save FILE | --compare FILE]');
const fixture = matrix ? 'matrix' : closed ? 'closed' : 'perf';
const reference = mode === '--compare' ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
if (mode === '--compare') assert(reference?.fixture === fixture && reference.samples?.length === 3);
if (mode === '--save') assert(!fs.existsSync(file), 'refusing to overwrite baseline');
function runOnce() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'court-perf-'));
  try {
    fs.cpSync(path.join(root, 'src'), path.join(tmp, 'src'), { recursive: true });
    fs.copyFileSync(path.join(root, 'tsconfig.json'), path.join(tmp, 'tsconfig.json'));
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(tmp, 'node_modules'), 'junction');
    fs.mkdirSync(path.join(tmp, 'config'));
    fs.writeFileSync(path.join(tmp, 'config/accounts.json'), JSON.stringify({
      COURT_PRIORITY: (closed ? [1,4,3,5,6] : [1,2,3,4,5,6]).map(i => 'แบดมินตัน' + i),
      accounts: [],
    }));
    const run = spawnSync(process.execPath, ['-r', 'ts-node/register', 'src/server/testLogAudit.ts', fixture], {
      cwd: tmp, encoding: 'utf8', timeout: 210_000,
      env: { ...process.env, TMPDIR: tmp, TELEGRAM_BOT_TOKEN: '', COURT_IDS_PATH: path.join(tmp, 'ids.json') },
    });
    if (run.error) throw run.error;
    process.stdout.write(run.stdout);
    process.stderr.write(run.stderr);
    assert.equal(run.status, 0, 'fixture failed');
    if (matrix) return;
    const metrics = JSON.parse(run.stdout.match(/^PERF (\{.*\})$/m)[1]);
    if (closed && mode !== '--save') {
      assert(metrics.closedPosts <= 5, 'expected four first-wave POSTs and at most one fallback on closed court');
    }
    return metrics;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
const samples = Array.from({ length: mode ? 3 : 1 }, runOnce);
if (mode === '--save') fs.writeFileSync(file, JSON.stringify({ fixture, samples }, null, 2), { flag: 'wx' });
if (reference) {
  const regressions = [];
  const uncertain = [];
  console.log('Before -> after (min/median/max across three runs)');
  for (const key of Object.keys(samples[0])) {
    const values = runs => runs.map(r => r[key]).sort((a,b) => a-b);
    const before = values(reference.samples), after = values(samples);
    assert([...before, ...after].every(Number.isFinite), 'missing metric ' + key);
    // Counts must never deteriorate. For timings flag non-overlapping ranges
    // as regressions; overlapping slower medians are explicitly inconclusive.
    const timing = key.endsWith('Ms');
    const failed = timing ? after[0] > before[2] : key === 'verified' ?
      after[0] < before[0] : after[2] > before[2];
    const verdict = failed ? 'REGRESSION' : timing && after[1] > before[1] ? 'INCONCLUSIVE' : 'OK';
    console.log(key, before.join('/'), '->', after.join('/'), verdict);
    if (failed) regressions.push(key);
    if (verdict === 'INCONCLUSIVE') uncertain.push(key);
  }
  assert(!regressions.length, 'performance regression: ' + regressions.join(', '));
  if (uncertain.length) console.warn('No confirmed improvement for: ' + uncertain.join(', '));
}
