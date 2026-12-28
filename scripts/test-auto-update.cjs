'use strict';

// Real disposable Git repositories; fake GitHub, npm and launchd. No production I/O.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const updater = require('./auto-update.cjs');
const source = fs.readFileSync(path.join(__dirname, 'auto-update.cjs'), 'utf8');
function run(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}
function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'court-updater-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote');
  fs.mkdirSync(remote);
  run(remote, 'init', '-b', 'main');
  run(remote, 'config', 'user.name', 'Updater Test');
  run(remote, 'config', 'user.email', 'updater@example.invalid');
  fs.mkdirSync(path.join(remote, 'config'));
  fs.writeFileSync(path.join(remote, '.gitignore'), 'node_modules/\n.env\nconfig/users.json\n');
  fs.writeFileSync(path.join(remote, 'config/court-ids.json'), '{"version":1}');
  fs.writeFileSync(path.join(remote, 'package-lock.json'), '{}');
  fs.writeFileSync(path.join(remote, 'code.txt'), 'old');
  run(remote, 'add', '.');
  if (!options.legacy) {
    fs.writeFileSync(path.join(remote, 'VERSION'), 'v0.9.0\n');
    run(remote, 'add', 'VERSION');
  }
  run(remote, 'commit', '-m', 'initial');
  run(root, 'clone', remote, repo);
  const before = run(repo, 'rev-parse', 'HEAD');
  run(repo, 'remote', 'set-url', 'origin', 'https://github.com/example/courts.git');
  fs.writeFileSync(path.join(remote, 'code.txt'), 'new');
  fs.writeFileSync(path.join(remote, 'config/court-ids.json'), '{"version":2}');
  if (!options.missingVersion) {
    fs.writeFileSync(path.join(remote, 'VERSION'), options.badVersion ? 'v0.9.9\n' : 'v1.0.0\n');
  }
  if (options.trackedSecret) {
    fs.writeFileSync(path.join(remote, '.env'), 'DO_NOT_DEPLOY=1');
    run(remote, 'add', '-f', '.env');
  }
  run(remote, 'add', '.');
  run(remote, 'commit', '-m', 'release');
  run(remote, 'tag', 'v1.0.0');
  fs.writeFileSync(path.join(repo, '.env'), 'LOCAL_ONLY=1');
  fs.writeFileSync(path.join(repo, 'config/users.json'), '{"local":true}');
  fs.writeFileSync(path.join(repo, 'config/court-ids.json'), '{"runtime":42}');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  fs.writeFileSync(path.join(repo, 'node_modules/version'), 'old');
  let active = options.active !== false;
  let startFailures = options.startFailures || 0;
  let fetches = 0;
  const calls = [];
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [time])); }
  }
  let time = '2026-10-19T19:00:00Z';
  function fakeExec(bin, args, opts) {
    if (bin === 'git' && args[0] === 'credential') throw new Error('no credentials');
    if (bin === 'git' && args[0] === 'fetch') {
      return execFileSync('git', ['fetch', '--no-tags', remote, args[3]], opts);
    }
    if (bin === 'launchctl') {
      calls.push(args[0]);
      if (args[0] === 'print' && !active) throw new Error('not loaded');
      if (args[0] === 'bootout') active = false;
      if (args[0] === 'bootstrap') {
        if (startFailures-- > 0) throw new Error('start failed');
        active = true;
      }
      return Buffer.from('');
    }
    if (bin === 'npm') {
      if (options.npmFailure) throw new Error('npm failed');
      if (options.missingModules) return Buffer.from('');
      fs.mkdirSync(path.join(opts.cwd, 'node_modules'));
      fs.writeFileSync(path.join(opts.cwd, 'node_modules/version'), 'new');
      return Buffer.from('');
    }
    if (bin === process.execPath) {
      if (options.typeFailure) throw new Error('typecheck failed');
      if (options.crossCutoff) time = '2026-10-19T23:00:00Z';
      return Buffer.from('');
    }
    return execFileSync(bin, args, opts);
  }
  const sandbox = { require: name => name === 'node:child_process' ? { execFileSync: fakeExec } : require(name),
    module: { exports: {} }, process, __filename: path.join(__dirname, 'auto-update.cjs'),
    __dirname, console: { log() {} }, Date: Clock, Buffer, AbortSignal,
    fetch: async () => {
      fetches++;
      if (options.networkFailure) throw new Error('network unavailable');
      return { status: 200, ok: true, json: async () => ({ tag_name: 'v1.0.0', draft: false, prerelease: false }) };
    },
  };
  vm.runInNewContext(source, sandbox);
  return { repo, remote, before, calls, api: sandbox.module.exports,
    active: () => active, fetches: () => fetches,
    read: file => fs.readFileSync(path.join(repo, file), 'utf8') };
}

test('Bangkok update window boundaries (independent of host timezone)', () => {
  for (const [time, allowed] of [['17:59:59', false], ['18:00:00', true],
    ['22:59:59', true], ['23:00:00', false], ['04:55:00', false], ['05:00:00', false]]) {
    assert.equal(updater.safeWindow(new Date(`2026-10-19T${time}Z`)), allowed, time);
  }
});
test('accept GitHub origins; reject foreign hosts and unsafe release tags', () => {
  assert.equal(updater.repoSlug('https://github.com/ToonRz/automation-qa-suth.git'), 'ToonRz/automation-qa-suth');
  assert.equal(updater.repoSlug('git@github.com:team/repo.git'), 'team/repo');
  assert.throws(() => updater.repoSlug('https://example.com/team/repo'));
  for (const release of [{ tag_name: '--evil' }, { tag_name: 'v1.0.0', draft: true },
    { tag_name: 'v1.0.0', prerelease: true }, { tag_name: 'v1.0.0-rc1' }]) {
    assert.throws(() => updater.validateRelease(release));
  }
});
test('successful update preserves secrets/cache, changes dependencies and restarts active bot', async t => {
  const f = fixture(t);
  await f.api.update(f.repo);
  assert.equal(f.read('code.txt'), 'new');
  assert.equal(f.read('VERSION'), 'v1.0.0\n');
  assert.equal(f.read('node_modules/version'), 'new');
  assert.equal(f.read('.env'), 'LOCAL_ONLY=1');
  assert.equal(f.read('config/users.json'), '{"local":true}');
  assert.equal(f.read('config/court-ids.json'), '{"runtime":42}');
  assert(f.active());
  assert(f.calls.includes('bootout'));
  assert(f.calls.includes('bootstrap'));
  assert(!fs.existsSync(path.join(f.repo, '.git/court-auto-update.lock')));
  const before = f.calls.length;
  await f.api.update(f.repo);
  assert.equal(f.calls.length, before, 'same release must not restart again');
});
test('standby machine updates without starting bot', async t => {
  const f = fixture(t, { active: false });
  await f.api.update(f.repo);
  assert.equal(f.read('code.txt'), 'new');
  assert.equal(f.read('VERSION'), 'v1.0.0\n');
  assert(!f.active());
  assert(!f.calls.includes('bootstrap'));
});
test('first update from a release without VERSION creates a clean marker', async t => {
  const f = fixture(t, { legacy: true });
  await f.api.update(f.repo);
  assert.equal(f.read('VERSION'), 'v1.0.0\n');
  f.api.assertClean(f.repo);
});
for (const option of ['badVersion', 'missingVersion']) {
  test(`${option} rejects a release before stopping the bot`, async t => {
    const f = fixture(t, { legacy: true, [option]: true });
    await assert.rejects(f.api.update(f.repo), /VERSION must match/);
    assert.equal(run(f.repo, 'rev-parse', 'HEAD'), f.before);
    assert(!f.calls.includes('bootout'));
  });
}
for (const option of ['npmFailure', 'typeFailure', 'networkFailure', 'trackedSecret']) {
  test(`${option} leaves original checkout and runtime intact`, async t => {
    const f = fixture(t, { [option]: true });
    await assert.rejects(f.api.update(f.repo));
    assert.equal(run(f.repo, 'rev-parse', 'HEAD'), f.before);
    assert.equal(f.read('node_modules/version'), 'old');
  assert.equal(f.read('VERSION'), 'v0.9.0\n');
    assert.equal(f.read('config/court-ids.json'), '{"runtime":42}');
    assert(!f.calls.includes('bootout'));
  });
}
test('restart failure rolls back source, branch, dependencies and runtime cache', async t => {
  const f = fixture(t, { startFailures: 1 });
  await assert.rejects(f.api.update(f.repo));
  assert.equal(run(f.repo, 'rev-parse', 'HEAD'), f.before);
  assert.equal(run(f.repo, 'branch', '--show-current'), 'main');
  assert.equal(f.read('node_modules/version'), 'old');
  assert.equal(f.read('VERSION'), 'v0.9.0\n');
  assert.equal(f.read('config/court-ids.json'), '{"runtime":42}');
  assert(f.active());
});
test('local source edits and untracked files block update', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, 'code.txt'), 'my changes');
  await assert.rejects(f.api.update(f.repo));
  assert.equal(f.read('code.txt'), 'my changes');
  assert(!f.calls.includes('bootout'));
});
test('check-only reports release without changing source or stopping bot', async t => {
  const f = fixture(t);
  await f.api.update(f.repo, true);
  assert.equal(f.fetches(), 1);
  assert.equal(run(f.repo, 'rev-parse', 'HEAD'), f.before);
  assert.equal(f.calls.length, 0);
});
test('concurrent updater lock prevents all release work', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.repo, '.git/court-auto-update.lock'));
  await f.api.update(f.repo);
  assert.equal(f.fetches(), 0);
});
test('newer local commit is never downgraded', async t => {
  const f = fixture(t);
  run(f.repo, 'config', 'user.name', 'Test');
  run(f.repo, 'config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(f.repo, 'code.txt'), 'unreleased');
  run(f.repo, 'add', 'code.txt');
  run(f.repo, 'commit', '-m', 'unreleased');
  await assert.rejects(f.api.update(f.repo));
  assert.equal(f.read('code.txt'), 'unreleased');
  assert(!f.calls.includes('bootout'));
});
test('launchd plist escapes paths and uses absolute node path', () => {
  const result = updater.plist('/tmp/A&B <repo>', '/tmp/updater.cjs', '/opt/node/bin/node');
  assert(result.includes('A&amp;B &lt;repo&gt;'));
  assert(result.includes('<string>/opt/node/bin/node</string>'));
  assert(result.includes('<integer>3600</integer>'));
});
test('staging past 06:00 defers activation without stopping bot', async t => {
  const f = fixture(t, { crossCutoff: true });
  await assert.rejects(f.api.update(f.repo));
  assert.equal(run(f.repo, 'rev-parse', 'HEAD'), f.before);
  assert(!f.calls.includes('bootout'));
});
test('missing prepared dependencies restores original modules after checkout', async t => {
  const f = fixture(t, { missingModules: true });
  await assert.rejects(f.api.update(f.repo));
  assert.equal(run(f.repo, 'rev-parse', 'HEAD'), f.before);
  assert.equal(f.read('node_modules/version'), 'old');
  assert.equal(f.read('VERSION'), 'v0.9.0\n');
  assert.equal(f.read('config/court-ids.json'), '{"runtime":42}');
  assert(f.active());
});
test('ignored local file colliding with release is never overwritten', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, '.git/info/exclude'), 'local-data.txt\n');
  fs.writeFileSync(path.join(f.repo, 'local-data.txt'), 'keep me');
  fs.writeFileSync(path.join(f.remote, 'local-data.txt'), 'release copy');
  run(f.remote, 'add', 'local-data.txt');
  run(f.remote, 'commit', '-m', 'collision');
  run(f.remote, 'tag', '-f', 'v1.0.0');
  await assert.rejects(f.api.update(f.repo));
  assert.equal(f.read('local-data.txt'), 'keep me');
  assert.equal(run(f.repo, 'rev-parse', 'HEAD'), f.before);
  assert.equal(f.read('node_modules/version'), 'old');
  assert.equal(f.read('VERSION'), 'v0.9.0\n');
  assert(f.active());
});
