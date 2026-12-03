#!/usr/bin/env node
// Builds a release on the Mac and puts the Windows installer where the installed Windows app looks
// for updates (GitHub releases of build.publish in package.json).
//
//   node scripts/release.mjs             build, check, install on this Mac, publish the Windows release
//   node scripts/release.mjs --dry-run   build and check only: nothing installed, tagged or published
//   node scripts/release.mjs --no-mac    skip the Mac build and install
//
// Run it on master after the version bump is merged (package.json's version is the release). It
// refuses to publish a version that's already released, or a build with company details in it
// (~/.spread/public-guard.txt, kept out of git), and tags this repo vX.Y.Z.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const dry = args.has('--dry-run');
const mac = process.platform === 'darwin' && !args.has('--no-mac');

const run = (cmd, a, opts = {}) => execFileSync(cmd, a, { cwd: ROOT, stdio: 'inherit', ...opts });
const out = (cmd, a, opts = {}) => execFileSync(cmd, a, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
const fail = (msg) => {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
};
const step = (msg) => console.log(`\n→ ${msg}`);

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const V = pkg.version;
const pub = [pkg.build?.publish].flat().find((p) => p?.provider === 'github');
if (!pub?.owner || !pub?.repo) fail('package.json has no build.publish { provider: "github", owner, repo }.');
const PUBLIC = `${pub.owner}/${pub.repo}`;

// 0. Preconditions.
if (!dry) {
  if (out('git', ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'master') fail('Release from master.');
  if (out('git', ['status', '--porcelain'])) fail('Commit or stash your changes first.');
  let exists = false;
  try {
    out('gh', ['release', 'view', `v${V}`, '--repo', PUBLIC]);
    exists = true;
  } catch {
    // not released yet
  }
  if (exists) fail(`v${V} is already released on ${PUBLIC}. Bump the version first.`);
}

// 1. Build: the app, the Claude connector, the Windows installer.
step(`Building Spread ${V}`);
run('npm', ['run', 'build']);
run('npm', ['run', 'connector']);

step('Checking the build for company details');
const guardFile = join(process.env.SPREAD_HOME || join(homedir(), '.spread'), 'public-guard.txt');
if (!existsSync(guardFile)) fail(`${guardFile} is missing: one regular expression per line for the names that must never ship.`);
const guards = readFileSync(guardFile, 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => new RegExp(l, 'i'));
const bundles = [
  ...readdirSync(join(ROOT, 'dist', 'assets'))
    .filter((f) => /\.(js|css|html)$/.test(f))
    .map((f) => join(ROOT, 'dist', 'assets', f)),
  join(ROOT, 'dist', 'index.html'),
  join(ROOT, 'build', 'connector', 'server', 'index.mjs'),
  ...readdirSync(join(ROOT, 'build', 'connector', 'server', 'guides')).map((f) => join(ROOT, 'build', 'connector', 'server', 'guides', f)),
];
const hits = bundles.flatMap((f) => guards.filter((g) => g.test(readFileSync(f, 'utf8'))).map((g) => `${f.replace(ROOT + '/', '')} matches ${g}`));
if (hits.length) fail(`The build has company details in it:\n  ${hits.join('\n  ')}`);
console.log('✓ None');

step('Windows installer');
run('npx', ['electron-builder', '--win', 'nsis', '--x64', '--publish', 'never']);
const exe = join(ROOT, 'release', `Spread-Setup-${V}.exe`);
const files = [exe, `${exe}.blockmap`, join(ROOT, 'release', 'latest.yml')];
for (const f of files) if (!existsSync(f)) fail(`Missing ${f}`);
if (!readFileSync(join(ROOT, 'release', 'latest.yml'), 'utf8').includes(`version: ${V}`)) fail('release/latest.yml is for another version.');

// 2. The Mac app, installed here.
if (mac) {
  step('Mac app');
  run('npx', ['electron-builder', '--mac', '--dir', '--publish', 'never']);
  if (!dry) {
    const app = '/Applications/Spread.app';
    try {
      execFileSync('osascript', ['-e', 'quit app "Spread"']);
    } catch {
      // not running
    }
    execFileSync('sleep', ['2']);
    if (existsSync(app)) renameSync(app, join(homedir(), '.Trash', `Spread ${Date.now()}.app`));
    run('ditto', [join(ROOT, 'release', 'mac-arm64', 'Spread.app'), app]);
    run('open', [app]);
    const installed = out('defaults', ['read', join(app, 'Contents', 'Info.plist'), 'CFBundleShortVersionString']);
    console.log(`✓ Installed Spread ${installed} in /Applications`);
  }
}

if (dry) {
  console.log(`\nDry run: built ${V}, nothing installed, tagged or published.\n  ${files.join('\n  ')}`);
  process.exit(0);
}

// 3. Publish the Windows release and tag this repo.
step(`Publishing v${V} to ${PUBLIC}`);
const tags = out('git', ['tag', '--list', 'v*', '--sort=-v:refname']).split('\n').filter(Boolean);
const since = tags[0] ? `${tags[0]}..HEAD` : 'HEAD~20..HEAD';
const notes =
  out('git', ['log', since, '--no-merges', '--format=- %s'])
    .split('\n')
    .filter((l) => l && !/^- Bump version/i.test(l))
    .join('\n') || '- Maintenance';
const leaky = notes.split('\n').filter((l) => guards.some((g) => g.test(l)));
if (leaky.length) fail(`Release notes would name company details (edit those commit messages or publish by hand):\n  ${leaky.join('\n  ')}`);
const notesFile = join(tmpdir(), `spread-notes-${V}.md`);
writeFileSync(notesFile, `${notes}\n\nWindows: download Spread-Setup-${V}.exe. Installed copies update themselves.\n`);
run('gh', ['release', 'create', `v${V}`, '--repo', PUBLIC, '--title', `Spread ${V}`, '--notes-file', notesFile, ...files]);
run('git', ['tag', `v${V}`]);
run('git', ['push', 'origin', `v${V}`]);
console.log(`\n✓ Spread ${V} released: https://github.com/${PUBLIC}/releases/tag/v${V}`);
