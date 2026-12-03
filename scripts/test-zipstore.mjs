// Tests for electron/zipstore.cjs, the zip reader/writer behind delta saves of .spread files.
//
//   node scripts/test-zipstore.mjs              unit tests (small zips made here)
//   node scripts/test-zipstore.mjs --real DIR   also: every .spread in DIR, COPIED to a temp folder
//                                               first (DIR is only ever read), saved with no change
//                                               and with one added entry, compared entry by entry;
//                                               timings on the largest file.
//
// Everything is written under a fresh temp folder (os.tmpdir(), or $TMPDIR). Exits non-zero on failure.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';

const require = createRequire(import.meta.url);
const zs = require('../electron/zipstore.cjs');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'spread-zipstore-'));
let failures = 0;
let passes = 0;

/** Every file this script writes must be inside SCRATCH. */
function inScratch(p) {
  const r = path.resolve(p);
  if (!r.startsWith(SCRATCH + path.sep)) throw new Error(`Refusing to write outside the scratch folder: ${r}`);
  return r;
}

function ok(cond, msg) {
  if (cond) passes++;
  else {
    failures++;
    console.log(`  FAIL ${msg}`);
  }
}

async function test(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${(e && e.stack) || e}`);
  }
}

async function throws(fn, msg) {
  try {
    await fn();
  } catch {
    passes++;
    return;
  }
  failures++;
  console.log(`  FAIL expected a throw: ${msg}`);
}

let hasUnzip = true;
try {
  execFileSync('unzip', ['-v'], { stdio: 'ignore' });
} catch {
  hasUnzip = false;
  console.log('note: `unzip` not found, so the unzip -tq checks are skipped');
}
function unzipOk(file) {
  if (!hasUnzip) return true;
  try {
    execFileSync('unzip', ['-tq', file], { stdio: 'pipe' });
    return true;
  } catch (e) {
    console.log(String(e.stdout || ''), String(e.stderr || ''));
    return false;
  }
}

const rand = (n, seed = 1) => {
  const b = Buffer.alloc(n);
  let x = Math.imul(seed, 2654435761) >>> 0;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    b[i] = x >>> 24;
  }
  return b;
};
const json = (o) => Buffer.from(JSON.stringify(o));
const sameBytes = (a, b) => Buffer.from(a).equals(Buffer.from(b));
const tempsIn = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));

/** The raw local header + data bytes of an entry (what a delta must carry over unchanged). */
function rawEntry(file, e) {
  const fd = fs.openSync(file, 'r');
  try {
    const len = e.dataOffset + e.compressedSize - e.localHeaderOffset;
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, e.localHeaderOffset);
    return b;
  } finally {
    fs.closeSync(fd);
  }
}

/** A zip made the way Spread's renderer makes one today (fflate zipSync). */
function fflateZip(file, entries) {
  const files = {};
  for (const [name, data, level] of entries) files[name] = [new Uint8Array(data), { level }];
  fs.writeFileSync(inScratch(file), zipSync(files));
}

const dir = path.join(SCRATCH, 'unit');
fs.mkdirSync(dir);
const P = (n) => inScratch(path.join(dir, n));

const photoA = rand(300_000, 1);
const photoB = rand(150_000, 2);
const photoC = rand(90_000, 3);
const font = Buffer.from('font data '.repeat(5000));
const projectJson = json({ app: 'spread', version: 3, packed: { boards: [] }, note: 'x'.repeat(2000) });

await test('index and read round trip (fflate file: stored and deflated)', async () => {
  const f = P('base.spread');
  fflateZip(f, [
    ['project.json', projectJson, 6],
    ['assets/aaa.jpg', photoA, 0],
    ['assets/bbb.jpg', photoB, 0],
    ['assets/fff.woff2', font, 6],
  ]);
  const idx = await zs.openIndex(f);
  ok(idx.entries.map((e) => e.name).join() === 'project.json,assets/aaa.jpg,assets/bbb.jpg,assets/fff.woff2', 'entry names in order');
  const byName = Object.fromEntries(idx.entries.map((e) => [e.name, e]));
  ok(byName['project.json'].method === 8 && byName['assets/aaa.jpg'].method === 0, 'methods');
  ok(sameBytes(await zs.readEntry(f, byName['project.json']), projectJson), 'deflated entry reads back');
  ok(sameBytes(await zs.readEntry(f, byName['assets/aaa.jpg']), photoA), 'stored entry reads back');
  ok(sameBytes(await zs.readEntry(f, byName['assets/fff.woff2']), font), 'deflated font reads back');
  ok(zs.crc32(photoA) === zs.crc32Table(photoA), 'zlib crc32 agrees with the table version');
  ok(zs.crc32(photoA.subarray(1000), zs.crc32(photoA.subarray(0, 1000))) === zs.crc32(photoA), 'crc32 continues');
});

await test('writeFromParts without an old file (stored and deflated), read by openIndex, fflate and unzip', async () => {
  const f = P('fresh.spread');
  await zs.writeFromParts(f, { add: [{ name: 'project.json', data: projectJson }, { name: 'assets/aaa.jpg', data: photoA, store: true }, { name: 'assets/fff.woff2', data: font }] });
  const idx = await zs.openIndex(f);
  ok(idx.entries.map((e) => e.name).join() === 'project.json,assets/aaa.jpg,assets/fff.woff2', 'order: project.json first');
  for (const e of idx.entries) ok(e.method === (e.name === 'assets/aaa.jpg' ? 0 : 8), `method of ${e.name}`);
  const un = unzipSync(fs.readFileSync(f));
  ok(sameBytes(un['project.json'], projectJson) && sameBytes(un['assets/aaa.jpg'], photoA) && sameBytes(un['assets/fff.woff2'], font), 'fflate unzipSync reads it');
  ok(unzipOk(f), 'unzip -tq');
  ok(tempsIn(dir).length === 0, 'no temp files');
});

await test('delta: keep some, drop one, add two', async () => {
  const f = P('base.spread');
  const before = await zs.openIndex(f);
  const rawBefore = Object.fromEntries(before.entries.map((e) => [e.name, rawEntry(f, e)]));
  const newJson = json({ app: 'spread', version: 3, packed: { boards: [1] } });
  // Kept: aaa.jpg and the font. Dropped: bbb.jpg. Added: project.json and ccc.jpg.
  const { index } = await zs.writeFromParts(f, {
    from: f,
    keep: ['assets/aaa.jpg', 'assets/fff.woff2'],
    add: [{ name: 'project.json', data: newJson }, { name: 'assets/ccc.jpg', data: photoC, store: true }],
  });
  const after = await zs.openIndex(f);
  ok(after.entries.map((e) => e.name).join() === 'project.json,assets/aaa.jpg,assets/fff.woff2,assets/ccc.jpg', `exact set and order (${after.entries.map((e) => e.name)})`);
  ok(index.entries.length === after.entries.length, 'returned index matches');
  for (const name of ['assets/aaa.jpg', 'assets/fff.woff2']) {
    const e = after.entries.find((x) => x.name === name);
    ok(sameBytes(rawEntry(f, e), rawBefore[name]), `${name} raw bytes identical`);
  }
  const un = unzipSync(fs.readFileSync(f));
  ok(Object.keys(un).sort().join() === 'assets/aaa.jpg,assets/ccc.jpg,assets/fff.woff2,project.json', 'fflate sees the same set');
  ok(sameBytes(un['project.json'], newJson) && sameBytes(un['assets/ccc.jpg'], photoC) && sameBytes(un['assets/aaa.jpg'], photoA) && sameBytes(un['assets/fff.woff2'], font), 'fflate reads every entry');
  ok(unzipOk(f), 'unzip -tq');
  ok(tempsIn(dir).length === 0, 'no temp files');
});

await test('save as: a new target built from another file', async () => {
  const from = P('base.spread');
  const to = P('copy.spread');
  await zs.writeFromParts(to, { from, keep: ['assets/aaa.jpg', 'assets/ccc.jpg'], add: [{ name: 'project.json', data: projectJson }] });
  const un = unzipSync(fs.readFileSync(to));
  ok(Object.keys(un).join() === 'project.json,assets/aaa.jpg,assets/ccc.jpg' && sameBytes(un['assets/ccc.jpg'], photoC), 'new file has the right entries');
  ok(unzipOk(to), 'unzip -tq');
});

await test('forced ZIP64 records (small file) are readable by openIndex, fflate and unzip', async () => {
  const f = P('z64.spread');
  await zs.writeFromParts(f, { add: [{ name: 'project.json', data: projectJson }, { name: 'assets/aaa.jpg', data: photoA, store: true }], _test: { forceZip64: true } });
  const idx = await zs.openIndex(f);
  ok(idx.zip64, 'openIndex found the ZIP64 end record');
  ok(sameBytes(await zs.readEntry(f, idx.entries[1]), photoA), 'entry reads through ZIP64 fields');
  ok(unzipOk(f), 'unzip -tq on ZIP64');
  let fflateOk = true;
  try {
    fflateOk = sameBytes(unzipSync(fs.readFileSync(f))['assets/aaa.jpg'], photoA);
  } catch {
    fflateOk = false;
  }
  console.log(`     (fflate unzipSync on the forced ZIP64 file: ${fflateOk ? 'reads it' : 'does not read it'})`);
  // A delta from a ZIP64 file, itself forced ZIP64, then a plain one from that.
  await zs.writeFromParts(f, { from: f, keep: ['assets/aaa.jpg'], add: [{ name: 'project.json', data: projectJson }, { name: 'assets/ccc.jpg', data: photoC, store: true }], _test: { forceZip64: true } });
  ok(unzipOk(f), 'unzip -tq on a ZIP64 delta');
  await zs.writeFromParts(f, { from: f, keep: ['assets/aaa.jpg', 'assets/ccc.jpg'], add: [{ name: 'project.json', data: projectJson }] });
  const plain = await zs.openIndex(f);
  ok(!plain.zip64 && plain.entries.length === 3, 'back to a plain zip');
  ok(sameBytes(unzipSync(fs.readFileSync(f))['assets/ccc.jpg'], photoC), 'fflate reads the plain one');
});

await test('a failure mid-write leaves the target byte-identical and no temp file', async () => {
  const f = P('base.spread');
  const before = fs.readFileSync(f);
  const st = fs.statSync(f);
  await throws(
    () =>
      zs.writeFromParts(f, {
        from: f,
        keep: ['assets/aaa.jpg', 'assets/fff.woff2', 'assets/ccc.jpg'],
        add: [{ name: 'project.json', data: projectJson }, { name: 'assets/ddd.jpg', data: photoB, store: true }],
        _test: {
          afterEntry: (n) => {
            if (n === 2) throw new Error('simulated crash');
          },
        },
      }),
    'hook throws after 2 entries',
  );
  ok(sameBytes(fs.readFileSync(f), before), 'target unchanged');
  ok(fs.statSync(f).ino === st.ino, 'same inode (never replaced)');
  ok(tempsIn(dir).length === 0, `no temp files (${tempsIn(dir)})`);
});

await test('a verification failure refuses to rename', async () => {
  const f = P('base.spread');
  const before = fs.readFileSync(f);
  // One byte of project.json's compressed data, and separately one byte of a header field.
  for (const where of ['data', 'directory']) {
    await throws(
      () =>
        zs.writeFromParts(f, {
          from: f,
          keep: ['assets/aaa.jpg'],
          add: [{ name: 'project.json', data: projectJson }, { name: 'assets/new.jpg', data: photoB, store: true }],
          _test: {
            beforeVerify: (tmp) => {
              const fd = fs.openSync(inScratch(tmp), 'r+');
              const b = fs.readFileSync(tmp);
              const at = where === 'data' ? 30 + 'project.json'.length + 5 : b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16;
              fs.writeSync(fd, Buffer.from([b[at] ^ 0xff]), 0, 1, at);
              fs.closeSync(fd);
            },
          },
        }),
      `corrupt ${where} byte`,
    );
    ok(sameBytes(fs.readFileSync(f), before), `target unchanged after corrupt ${where}`);
    ok(tempsIn(dir).length === 0, 'no temp files');
  }
  // Corrupting a stored photo is caught too (the new entry is read back and CRC-checked).
  await throws(
    () =>
      zs.writeFromParts(f, {
        from: f,
        keep: ['assets/aaa.jpg'],
        add: [{ name: 'project.json', data: projectJson }, { name: 'assets/new.jpg', data: photoB, store: true }],
        _test: {
          beforeVerify: (tmp) => {
            const b = fs.readFileSync(tmp);
            const at = b.indexOf(Buffer.from('assets/new.jpg')) + 'assets/new.jpg'.length + 1000;
            const fd = fs.openSync(inScratch(tmp), 'r+');
            fs.writeSync(fd, Buffer.from([b[at] ^ 0xff]), 0, 1, at);
            fs.closeSync(fd);
          },
        },
      }),
    'corrupt added photo byte',
  );
  ok(sameBytes(fs.readFileSync(f), before), 'target unchanged after corrupt photo');
});

await test('refuses what it does not understand, leaving the target alone', async () => {
  const f = P('base.spread');
  const before = fs.readFileSync(f);
  await throws(() => zs.writeFromParts(f, { from: f, keep: ['assets/nope.jpg'], add: [{ name: 'project.json', data: projectJson }] }), 'keep a missing entry');
  await throws(() => zs.writeFromParts(f, { from: f, keep: ['assets/aaa.jpg'], add: [{ name: 'project.json', data: Buffer.from('{not json') }] }), 'project.json that does not parse');
  await throws(() => zs.writeFromParts(f, { from: f, keep: ['assets/aaa.jpg'], add: [{ name: 'assets/aaa.jpg', data: photoA }] }), 'kept and added');
  ok(sameBytes(fs.readFileSync(f), before), 'target unchanged');
  ok(tempsIn(dir).length === 0, 'no temp files');
  // Not zips, or zips with features the store doesn't handle.
  const junk = P('junk.spread');
  fs.writeFileSync(junk, rand(5000, 9));
  await throws(() => zs.openIndex(junk), 'random bytes');
  const enc = P('enc.spread');
  const b = Buffer.from(fs.readFileSync(f));
  b.writeUInt16LE(b.readUInt16LE(6) | 1, 6); // local header flag: encrypted
  fs.writeFileSync(enc, b);
  await throws(() => zs.openIndex(enc), 'encrypted flag in a local header');
  const dd = Buffer.from(fs.readFileSync(f));
  const cd = dd.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  dd.writeUInt16LE(dd.readUInt16LE(cd + 8) | 8, cd + 8); // central flag: data descriptor
  fs.writeFileSync(P('dd.spread'), dd);
  await throws(() => zs.openIndex(P('dd.spread')), 'data descriptor');
  const gap = Buffer.concat([Buffer.from('prefix'), fs.readFileSync(f)]);
  fs.writeFileSync(P('gap.spread'), gap);
  await throws(() => zs.openIndex(P('gap.spread')), 'bytes before the first entry');
});

await test('two overlapping saves on one path run one after the other', async () => {
  const f = P('base.spread');
  const log = [];
  const slow = (tag) => ({
    afterEntry: async (n) => {
      log.push(`${tag}${n}`);
      await new Promise((r) => setTimeout(r, 20));
    },
  });
  const jsonA = json({ app: 'spread', v: 'A' });
  const jsonB = json({ app: 'spread', v: 'B' });
  const a = zs.withFileLock(f, () => zs.writeFromParts(f, { from: f, keep: ['assets/aaa.jpg', 'assets/fff.woff2'], add: [{ name: 'project.json', data: jsonA }], _test: slow('a') }));
  const b = zs.withFileLock(f, () => zs.writeFromParts(f, { from: f, keep: ['assets/aaa.jpg'], add: [{ name: 'project.json', data: jsonB }], _test: slow('b') }));
  // A third waits on two files (as Save As does), and a failing one doesn't block the next.
  const c = zs.withFileLock(f, async () => {
    log.push('c');
    throw new Error('this one fails');
  });
  const d = zs.withFileLocks([P('other.spread'), f], async () => log.push('d'));
  await Promise.allSettled([a, b, c, d]);
  ok(log.join() === 'a1,a2,a3,b1,b2,c,d', `no interleaving (${log})`);
  const un = unzipSync(fs.readFileSync(f));
  ok(sameBytes(un['project.json'], jsonB) && Object.keys(un).join() === 'project.json,assets/aaa.jpg', 'the later save is what is on disk');
});

await test('temp files a crashed save left behind are swept, live ones are not', async () => {
  const f = P('base.spread');
  const dead = P('base.spread.999999.kq3x0.tmp');
  const legacy = P('base.spread.999998.tmp');
  const mine = P(`base.spread.${process.pid}.zz.tmp`);
  const other = P('other.spread.999999.kq3x0.tmp');
  for (const t of [dead, legacy, mine, other]) fs.writeFileSync(t, 'x');
  await zs.sweepStaleTemps(f);
  ok(!fs.existsSync(dead) && !fs.existsSync(legacy), 'dead-process temps removed');
  ok(fs.existsSync(mine), "this process's temp kept");
  ok(fs.existsSync(other), "another file's temp kept");
  for (const t of [mine, other]) fs.rmSync(t);
});

await test('writeAtomicBytes', async () => {
  const f = P('plain.bin');
  await zs.writeAtomicBytes(f, photoB);
  ok(sameBytes(fs.readFileSync(f), photoB), 'buffer');
  await zs.writeAtomicBytes(f, 'text\n');
  ok(fs.readFileSync(f, 'utf8') === 'text\n', 'string');
  await zs.writeAtomicBytes(f, new Uint8Array(photoC.buffer, photoC.byteOffset, photoC.byteLength));
  ok(sameBytes(fs.readFileSync(f), photoC), 'Uint8Array');
  ok(tempsIn(dir).length === 0, 'no temp files');
});

// ---------- real files (copies) ----------

const realAt = process.argv.indexOf('--real');
if (realAt >= 0) {
  const src = path.resolve(process.argv[realAt + 1] || '');
  const files = fs.readdirSync(src).filter((n) => n.toLowerCase().endsWith('.spread') && !n.startsWith('.'));
  const realDir = path.join(SCRATCH, 'real');
  fs.mkdirSync(realDir);
  console.log(`\nreal files: ${files.length} in ${src} (copied to ${realDir}; the originals are only read)`);
  let good = 0;
  const bad = [];
  let largest = null;
  for (const n of files) {
    const original = path.join(src, n);
    const copy = inScratch(path.join(realDir, n));
    try {
      fs.copyFileSync(original, copy);
      const before = await zs.openIndex(copy);
      const raw = new Map(before.entries.map((e) => [e.name, rawEntry(copy, e)]));
      const data = new Map();
      for (const e of before.entries) data.set(e.name, await zs.readEntry(copy, e));
      const pj = data.get('project.json');
      if (!pj) throw new Error('no project.json');
      const others = before.entries.map((e) => e.name).filter((x) => x !== 'project.json');

      const check = async (label, extra) => {
        const after = await zs.openIndex(copy);
        const names = after.entries.map((e) => e.name);
        const want = ['project.json', ...others, ...extra.map((x) => x.name)];
        if (names.join('\n') !== want.join('\n')) throw new Error(`${label}: entries differ: ${names.join(', ')}`);
        for (const e of after.entries) {
          if (e.name === 'project.json') {
            const back = await zs.readEntry(copy, e);
            if (!sameBytes(back, pj)) throw new Error(`${label}: project.json changed`);
            const parsed = JSON.parse(back.toString('utf8'));
            if (parsed.app !== 'spread') throw new Error(`${label}: project.json is not Spread's`);
            continue;
          }
          const x = extra.find((y) => y.name === e.name);
          if (x) {
            if (!sameBytes(await zs.readEntry(copy, e), x.data)) throw new Error(`${label}: added ${e.name} differs`);
            continue;
          }
          const old = before.entries.find((y) => y.name === e.name);
          if (e.size !== old.size || e.crc32 !== old.crc32 || e.compressedSize !== old.compressedSize) throw new Error(`${label}: ${e.name} size/CRC changed`);
          if (!sameBytes(rawEntry(copy, e), raw.get(e.name))) throw new Error(`${label}: ${e.name} raw bytes changed`);
          if (!sameBytes(await zs.readEntry(copy, e), data.get(e.name))) throw new Error(`${label}: ${e.name} content changed`);
        }
        if (!unzipOk(copy)) throw new Error(`${label}: unzip -tq failed`);
        const un = unzipSync(fs.readFileSync(copy));
        if (Object.keys(un).length !== want.length) throw new Error(`${label}: fflate sees ${Object.keys(un).length} entries`);
        if (tempsIn(realDir).length) throw new Error(`${label}: temp file left behind`);
      };

      await zs.writeFromParts(copy, { from: copy, keep: others, add: [{ name: 'project.json', data: pj }] });
      await check('no-change save', []);
      const small = [{ name: 'assets/zzTestAdd01.jpg', data: rand(40_000, 7), store: true }];
      await zs.writeFromParts(copy, { from: copy, keep: others, add: [{ name: 'project.json', data: pj }, ...small] });
      await check('one-entry save', small);
      good++;
      const size = fs.statSync(original).size;
      if (!largest || size > largest.size) largest = { name: n, size };
    } catch (e) {
      bad.push(`${n}: ${e.message}`);
    }
  }
  console.log(`real files: ${good} passed, ${bad.length} failed`);
  for (const b of bad) console.log(`  FAIL ${b}`);
  failures += bad.length;

  if (largest) {
    const copy = inScratch(path.join(realDir, `timing-${largest.name}`));
    fs.copyFileSync(path.join(src, largest.name), copy);
    const time = async (fn, runs = 5) => {
      const ms = [];
      for (let i = 0; i < runs; i++) {
        const t = performance.now();
        await fn();
        ms.push(performance.now() - t);
      }
      ms.sort((a, b) => a - b);
      return ms[Math.floor(ms.length / 2)];
    };
    const idx = await zs.openIndex(copy);
    const pj = await zs.readEntry(copy, idx.entries.find((e) => e.name === 'project.json'));
    const others = idx.entries.map((e) => e.name).filter((x) => x !== 'project.json');
    const tIndex = await time(() => zs.openIndex(copy));
    const tNoChange = await time(() => zs.writeFromParts(copy, { from: copy, keep: others, add: [{ name: 'project.json', data: pj }] }));
    const asset = rand(1_500_000, 11);
    const tOne = await time(() => zs.writeFromParts(copy, { from: copy, keep: others, add: [{ name: 'project.json', data: pj }, { name: 'assets/zzTiming01.jpg', data: asset, store: true }] }));
    // Today's save: every entry to fflate zipSync (assets stored, project.json and fonts at level 6).
    const un = unzipSync(fs.readFileSync(copy));
    const files = {};
    for (const [name, bytes] of Object.entries(un)) files[name] = [bytes, { level: name.startsWith('assets/') && !/\.(ttf|otf|woff2?)$/i.test(name) ? 0 : 6 }];
    files['assets/zzTiming01.jpg'] = [new Uint8Array(asset), { level: 0 }];
    const tZip = await time(() => zipSync(files));
    const mb = (largest.size / 1024 / 1024).toFixed(1);
    console.log(`\ntimings on ${largest.name} (${mb} MB, ${idx.entries.length} entries), median of 5:`);
    console.log(`  openIndex                    ${tIndex.toFixed(1)} ms`);
    console.log(`  delta save, no change        ${tNoChange.toFixed(1)} ms   (includes fsync, verify and rename; main process, off the UI thread)`);
    console.log(`  delta save, one 1.5 MB asset ${tOne.toFixed(1)} ms`);
    console.log(`  fflate zipSync of the file   ${tZip.toFixed(1)} ms   (today: zip only, on the renderer's main thread, before IPC and the write)`);
  }
}

fs.rmSync(SCRATCH, { recursive: true, force: true });
console.log(`\n${failures ? 'FAILED' : 'PASSED'}: ${passes} checks passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
