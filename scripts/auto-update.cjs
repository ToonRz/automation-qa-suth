#!/usr/bin/env node
'use strict';

// Independent of node_modules: this process survives replacing the runtime tree.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const LABEL = 'com.toon.court-booking-updater';
const BOT_LABEL = 'com.toon.court-booking-bot';
const CACHE = 'config/court-ids.json';
const execEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never',
  PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` };
function command(bin, args, cwd, options = {}) {
  return execFileSync(bin, args, { cwd, env: execEnv, timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], ...options });
}
function git(repo, ...args) { return command('git', args, repo).toString().trim(); }
function log(message) { console.log(`${new Date().toISOString()} [updater] ${message}`); }
function safeWindow(now = new Date()) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Bangkok', hour: '2-digit', hourCycle: 'h23',
  }).format(now));
  return hour >= 1 && hour < 6;
}
function assertWindow(now) {
  if (!safeWindow(now)) throw new Error('Outside update window (01:00–05:59 Asia/Bangkok)');
}
function repoSlug(remote) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote);
  if (!match) throw new Error('origin must be a GitHub HTTPS or SSH remote');
  return match[1];
}
function validateRelease(release) {
  if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) {
    throw new Error('Latest release must be published, stable, and tagged vMAJOR.MINOR.PATCH');
  }
  return release.tag_name;
}
function assertClean(repo) {
  // court-ids.json is a tracked runtime cache. Preserve its bytes separately;
  // all other edits (including untracked source) require a human to resolve.
  const status = command('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], repo).toString();
  const entries = status.split('\0').filter(Boolean);
  if (entries.some(entry => entry !== ` M ${CACHE}`)) {
    throw new Error('Local changes found; commit/stash source edits before auto-update');
  }
}
function assertTarget(repo, commit) {
  const files = git(repo, 'ls-tree', '-r', '--name-only', commit).split('\n');
  for (const file of files) {
    if (file === '.env' || file.startsWith('.env.') && file !== '.env.example'
      || ['config/users.json', 'config/accounts.json', 'config/run-state.json'].includes(file)
      || /^(node_modules|reports|screenshots)\//.test(file)) {
      throw new Error(`Release tracks local runtime data: ${file}`);
    }
  }
  if (!files.includes(CACHE)) throw new Error('Release must retain the court cache path');
  if (!files.includes('package-lock.json')) throw new Error('Release needs package-lock.json');
}
function xml(value) {
  return String(value).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}
function plist(repo, script, node) {
  const values = [node, script, '--repo', repo].map(v => `<string>${xml(v)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array>${values}</array>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>3600</integer>
<key>StandardOutPath</key><string>${xml(path.join(repo, 'updater.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(repo, 'updater.log'))}</string>
</dict></plist>\n`;
}
function install(repo) {
  if (process.platform !== 'darwin') throw new Error('Auto-update installation requires macOS / launchd');
  repoSlug(git(repo, 'remote', 'get-url', 'origin'));
  const directory = path.join(os.homedir(), 'Library', 'Application Support', 'court-booking-updater');
  const agent = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(path.dirname(agent), { recursive: true });
  const script = path.join(directory, 'auto-update.cjs');
  fs.copyFileSync(__filename, script);
  fs.writeFileSync(agent, plist(repo, script, process.execPath), { mode: 0o600 });
  command('plutil', ['-lint', agent], repo);
  try { command('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], repo); } catch { /* first install */ }
  command('launchctl', ['bootstrap', `gui/${process.getuid()}`, agent], repo);
  log(`Installed hourly checker for ${repo}; installs only 01:00–05:59 Bangkok`);
}
function githubToken(repo) {
  if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) return process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  try {
    // Reuse macOS Keychain / Git credential helper; never print its output.
    const result = command('git', ['credential', 'fill'], repo, {
      input: 'protocol=https\nhost=github.com\n\n', timeout: 10_000,
    }).toString();
    return result.split('\n').find(line => line.startsWith('password='))?.slice(9);
  } catch { return undefined; }
}
async function latestRelease(repo, slug) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': LABEL };
  const token = githubToken(repo);
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`https://api.github.com/repos/${slug}/releases/latest`, {
    headers, signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) throw new Error('No accessible published release (private repo: configure Git HTTPS credentials)');
  if (!response.ok) throw new Error(`GitHub release check failed: HTTP ${response.status}`);
  return response.json();
}
function loaded(repo) {
  try { command('launchctl', ['print', `gui/${process.getuid()}/${BOT_LABEL}`], repo); return true; }
  catch { return false; }
}
function switchRelease(repo, stage, target) {
  assertWindow();
  assertClean(repo);
  const previous = git(repo, 'rev-parse', 'HEAD');
  let branch;
  try { branch = git(repo, 'symbolic-ref', '--quiet', '--short', 'HEAD'); } catch { /* detached release */ }
  const cachePath = path.join(repo, CACHE);
  let cache;
  const modules = path.join(repo, 'node_modules');
  const backup = path.join(stage, 'previous-node_modules');
  const botPlist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${BOT_LABEL}.plist`);
  const active = loaded(repo);
  let stopped = false;
  let moved = false;
  let switched = false;
  let installed = false;
  try {
    if (active) {
      command('launchctl', ['bootout', `gui/${process.getuid()}`, botPlist], repo);
      stopped = true;
    }
    assertClean(repo);
    cache = fs.existsSync(cachePath) ? fs.readFileSync(cachePath) : undefined;
    // No git force/reset/clean: Git refuses collisions with local files.
    git(repo, 'restore', '--worktree', '--', CACHE);
    git(repo, 'checkout', '--no-overwrite-ignore', '--detach', target);
    switched = true;
    if (fs.existsSync(modules)) { fs.renameSync(modules, backup); moved = true; }
    fs.renameSync(path.join(stage, 'node_modules'), modules);
    installed = true;
    if (cache) fs.writeFileSync(cachePath, cache);
    if (active) command('launchctl', ['bootstrap', `gui/${process.getuid()}`, botPlist], repo);
    log(`Updated ${previous.slice(0, 12)} -> ${target.slice(0, 12)}; bot ${active ? 'restarted' : 'remains stopped'}`);
  } catch (error) {
    // Keep backup on disk if recovery itself fails, so it can be recovered by hand.
    if (stopped && loaded(repo)) command('launchctl', ['bootout', `gui/${process.getuid()}`, botPlist], repo);
    if (switched) {
      git(repo, 'restore', '--worktree', '--', CACHE);
      git(repo, 'checkout', '--no-overwrite-ignore', branch || previous);
    }
    if (moved) {
      if (installed) fs.rmSync(modules, { recursive: true, force: true });
      fs.renameSync(backup, modules);
    } else if (installed) fs.rmSync(modules, { recursive: true, force: true });
    if (cache) fs.writeFileSync(cachePath, cache);
    if (stopped && !loaded(repo)) command('launchctl', ['bootstrap', `gui/${process.getuid()}`, botPlist], repo);
    throw error;
  }
}
async function update(repo, checkOnly = false) {
  const lock = path.join(repo, '.git', 'court-auto-update.lock');
  if (!fs.existsSync(path.join(repo, '.git', 'HEAD'))) throw new Error('Updater requires a normal Git clone');
  try { fs.mkdirSync(lock); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    log('Another update is running (or stale lock; see README)'); return;
  }
  let stage;
  try {
    if (!checkOnly && !safeWindow()) { log('Deferred outside 01:00–05:59 Bangkok'); return; }
    const slug = repoSlug(git(repo, 'remote', 'get-url', 'origin'));
    const tag = validateRelease(await latestRelease(repo, slug));
    if (checkOnly) { log(`Latest published release: ${tag} (no files changed)`); return; }
    assertClean(repo);
    git(repo, 'fetch', '--no-tags', 'origin', `refs/tags/${tag}`);
    const target = git(repo, 'rev-parse', 'FETCH_HEAD^{commit}');
    const current = git(repo, 'rev-parse', 'HEAD');
    if (current === target) { log(`Already on ${tag}`); return; }
    // Never downgrade a machine that has newer/unreleased local commits.
    try { git(repo, 'merge-base', '--is-ancestor', current, target); }
    catch { throw new Error('Release does not descend from current HEAD; refusing downgrade or local commit replacement'); }
    assertTarget(repo, target);
    assertWindow();
    stage = fs.mkdtempSync(path.join(path.dirname(repo), '.court-release-'));
    const archive = command('git', ['archive', target], repo);
    command('tar', ['-xf', '-', '-C', stage], repo, { input: archive });
    // VERSION travels with the checkout, so rollback also restores it.
    const marker = path.join(stage, 'VERSION');
    if (!fs.existsSync(marker) || !fs.lstatSync(marker).isFile() ||
        fs.readFileSync(marker, 'utf8').trim() !== tag) {
      throw new Error(`VERSION must match release tag ${tag}`);
    }
    log(`Preparing ${tag}`);
    command('npm', ['ci', '--no-audit', '--no-fund'], stage, { timeout: 300_000 });
    command(process.execPath, [path.join(stage, 'node_modules/typescript/bin/tsc'), '--noEmit'], stage);
    assertWindow();
    switchRelease(repo, stage, target);
    // The installed checker lives outside the checkout so activation cannot
    // delete its running script. Refresh it only after successful activation.
    const nextWorker = path.join(repo, 'scripts', 'auto-update.cjs');
    if (path.basename(path.dirname(__filename)) === 'court-booking-updater' && fs.existsSync(nextWorker)) {
      const temporary = `${__filename}.next`;
      try {
        fs.copyFileSync(nextWorker, temporary);
        fs.renameSync(temporary, __filename);
      } catch {
        log('Runtime updated; checker refresh failed. Run npm run update:install to refresh it');
      }
    }
    fs.rmSync(stage, { recursive: true, force: true });
    stage = undefined;
  } finally {
    // Never delete the old modules backup if rollback did not complete.
    if (stage && !fs.existsSync(path.join(stage, 'previous-node_modules'))) fs.rmSync(stage, { recursive: true, force: true });
    else if (stage) log(`Recovery files retained at ${stage}`);
    fs.rmdirSync(lock);
  }
}
async function main() {
  const args = process.argv.slice(2);
  const index = args.indexOf('--repo');
  const repo = fs.realpathSync(index >= 0 ? args[index + 1] : path.join(__dirname, '..'));
  if (args.includes('--install')) return install(repo);
  if (process.platform !== 'darwin' && !args.includes('--check')) throw new Error('Updater requires macOS / launchd');
  await update(repo, args.includes('--check'));
}
module.exports = { safeWindow, assertWindow, repoSlug, validateRelease, assertClean, assertTarget, plist, update, switchRelease };
if (require.main === module) main().catch(error => {
  // Do not print subprocess output: credential helpers and npm hooks may contain secrets.
  log(`FAILED: ${error.message.split('\n')[0]}`);
  process.exitCode = 1;
});
