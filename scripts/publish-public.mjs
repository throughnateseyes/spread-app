#!/usr/bin/env node
// Makes the public copy of Spread from this (private) repo's last commit.
//
//   node scripts/publish-public.mjs          build it, check it, commit it in a scratch clone (no push)
//   node scripts/publish-public.mjs --push   …and push it to the public repo
//   node scripts/publish-public.mjs --check  only build and check a copy of the working tree (no repo needed)
//
// The public repo is build.publish in package.json (the same repo the Windows updates come from).
// Its history is one commit per publish, by your GitHub noreply address, with none of this repo's
// history. Left out: PRIVATE below. Before anything is committed it refuses to go on if a line of
// ~/.spread/public-guard.txt (one regular expression per line, case-insensitive; kept on this computer,
// never in git) matches any file,
// and it type-checks the copy so nothing left out is still needed.

import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIVATE = ['company', 'src/email/fixtures', 'scripts/test-listings.mjs', 'src/email/listingselftest.ts', '.claude/settings.local.json'];
const push = process.argv.includes('--push');
const checkOnly = process.argv.includes('--check');

const sh = (cmd, args, opts = {}) => (execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts }) ?? '').trim();
const fail = (msg) => {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
};

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const pub = [pkg.build?.publish].flat().find((p) => p?.provider === 'github');
if (!pub?.owner || !pub?.repo) fail('package.json has no build.publish { provider: "github", owner, repo }.');
const PUBLIC = `${pub.owner}/${pub.repo}`;

const guardFile = join(process.env.SPREAD_HOME || join(homedir(), '.spread'), 'public-guard.txt');
if (!existsSync(guardFile)) fail(`${guardFile} is missing, so there is nothing to check the copy against.`);
const guards = readFileSync(guardFile, 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith('#'))
  .map((l) => new RegExp(l, 'i'));

if (!checkOnly && sh('git', ['status', '--porcelain'])) console.warn('! Uncommitted changes are not in the copy: it is made from the last commit.');
const commit = sh('git', ['rev-parse', '--short', 'HEAD']);

// 1. The last commit, minus the private paths.
const stage = mkdtempSync(join(tmpdir(), 'spread-public-'));
if (checkOnly) {
  for (const f of sh('git', ['ls-files', '-co', '--exclude-standard']).split('\n').filter((f) => f && existsSync(join(ROOT, f)))) cpSync(join(ROOT, f), join(stage, f));
} else execFileSync('sh', ['-c', `git archive HEAD | tar -x -C "${stage}"`], { cwd: ROOT, stdio: 'inherit' });
for (const p of PRIVATE) rmSync(join(stage, p), { recursive: true, force: true });

// 2. Nothing company-specific anywhere in it.
const hits = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (!/\.(png|ico|icns|woff2?|ttf|otf|jpe?g|gif|pdf)$/i.test(name)) {
      readFileSync(p, 'utf8')
        .split('\n')
        .forEach((line, i) => guards.some((g) => g.test(line)) && hits.push(`${relative(stage, p)}:${i + 1}: ${line.trim().slice(0, 120)}`));
    }
  }
};
walk(stage);
if (hits.length) fail(`Company details in the public copy:\n  ${hits.slice(0, 30).join('\n  ')}`);
console.log('✓ No company details');

// 3. It still builds without the private files.
symlinkSync(join(ROOT, 'node_modules'), join(stage, 'node_modules'), 'dir');
try {
  execFileSync(join(ROOT, 'node_modules', '.bin', 'tsc'), ['--noEmit', '-p', '.'], { cwd: stage, stdio: 'inherit' });
} catch {
  fail('The public copy does not type-check (something left out is still imported).');
}
rmSync(join(stage, 'node_modules'));
console.log('✓ Type-checks');
if (checkOnly) {
  rmSync(stage, { recursive: true, force: true });
  console.log(`\nCheck only: the public copy of the working tree is clean and builds. Publishing goes to ${PUBLIC}.`);
  process.exit(0);
}

// 4. Into a fresh clone of the public repo, as one commit.
const work = mkdtempSync(join(tmpdir(), 'spread-public-repo-'));
sh('gh', ['repo', 'clone', PUBLIC, work, '--', '--depth', '1']);
for (const name of readdirSync(work)) if (name !== '.git') rmSync(join(work, name), { recursive: true, force: true });
cpSync(stage, work, { recursive: true });
rmSync(stage, { recursive: true, force: true });

const me = JSON.parse(sh('gh', ['api', 'user']));
const author = ['-c', `user.name=${me.name || me.login}`, '-c', `user.email=${me.id}+${me.login}@users.noreply.github.com`];
sh('git', ['add', '-A'], { cwd: work });
if (!sh('git', ['status', '--porcelain'], { cwd: work })) {
  console.log(`Nothing changed since the last public copy. (${work})`);
  process.exit(0);
}
sh('git', [...author, 'commit', '-q', '-m', `Spread ${pkg.version}`, '-m', `From ${commit}.`], { cwd: work });
console.log(`✓ Committed Spread ${pkg.version} in ${work}`);
console.log(sh('git', ['show', '--stat', '--format=%h %an <%ae>%n%s', 'HEAD'], { cwd: work }).split('\n').slice(0, 25).join('\n'));

if (!push) {
  console.log(`\nNot pushed. Look it over in ${work}, then run again with --push.`);
  process.exit(0);
}
const branch = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: work }) || 'main';
sh('git', ['push', 'origin', `HEAD:${branch === 'HEAD' ? 'main' : branch}`], { cwd: work, stdio: 'inherit' });
console.log(`✓ Pushed to https://github.com/${PUBLIC}`);
