// A small zip reader/writer for .spread files, so saving and opening cost what changed rather than
// the whole file. Pure Node (no Electron), so scripts/test-zipstore.mjs runs it with plain `node`.
//
// - openIndex reads only the end records and the central directory (positional reads, never the
//   whole file) and checks every local header against it.
// - readEntry reads one entry and checks its CRC-32.
// - writeFromParts writes a NEW zip beside the target: entries kept from an old file are copied as
//   raw bytes (local header + data, never decompressed or recompressed) with a bounded buffer, new
//   entries are added, then the central directory (ZIP64 when anything needs it). The temp file is
//   fsynced, reopened and verified, and only then renamed over the target. On any error the temp
//   file is removed and the target is left exactly as it was.
//
// It understands exactly the files Spread and ordinary zip tools write: one disk, no encryption,
// stored (0) or deflated (8) entries, sizes in the local header (no data descriptors). Anything
// else is refused with a ZipStoreError so callers fall back to the whole-file path.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');

const deflateRaw = promisify(zlib.deflateRaw);

class ZipStoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ZipStoreError';
  }
}

// ---------- CRC-32 ----------

let TABLE = null;
function crcTable() {
  if (TABLE) return TABLE;
  TABLE = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    TABLE[n] = c;
  }
  return TABLE;
}

function crc32Table(data, prev = 0) {
  const t = crcTable();
  let c = ~prev;
  for (let i = 0; i < data.length; i++) c = t[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** CRC-32 of `data`, continuing from `prev` (zlib.crc32 when this Node has it). */
const crc32 = typeof zlib.crc32 === 'function' ? (data, prev = 0) => zlib.crc32(data, prev) >>> 0 : crc32Table;

// ---------- constants ----------

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_Z64_EOCD = 0x06064b50;
const SIG_Z64_LOC = 0x07064b50;
const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const COPY_CHUNK = 8 * 1024 * 1024;

// ---------- small helpers ----------

async function readAt(fh, position, length) {
  const buf = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, position + done);
    if (bytesRead === 0) throw new ZipStoreError(`Unexpected end of file at ${position + done}`);
    done += bytesRead;
  }
  return buf;
}

async function writeAll(fh, buf, position) {
  let done = 0;
  while (done < buf.length) {
    const { bytesWritten } = await fh.write(buf, done, buf.length - done, position + done);
    done += bytesWritten;
  }
}

const u64 = (buf, off) => {
  const v = buf.readBigUInt64LE(off);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipStoreError('A ZIP64 value is too large');
  return Number(v);
};

/** Runs fn with an open handle: `file` is a path (opened and closed here) or an already open FileHandle. */
async function withHandle(file, flags, fn) {
  if (typeof file !== 'string') return fn(file);
  const fh = await fs.promises.open(file, flags);
  try {
    return await fn(fh);
  } finally {
    await fh.close();
  }
}

// ---------- reading ----------

/**
 * The file's entries, from its central directory. Each local header is read too (the name and
 * extra length decide where the data starts) and must agree with the central record. Entries must
 * tile the file: no gaps, no overlaps, and the central directory right after the last one.
 */
async function openIndex(file) {
  return withHandle(file, 'r', async (fh) => {
    const st = await fh.stat();
    const fileSize = st.size;
    if (fileSize < 22) throw new ZipStoreError('Too small to be a zip');
    const tailLen = Math.min(fileSize, 22 + MAX16);
    const tailStart = fileSize - tailLen;
    const tail = await readAt(fh, tailStart, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new ZipStoreError('No end-of-central-directory record');
    const eocdPos = tailStart + eocd;
    let disk = tail.readUInt16LE(eocd + 4);
    let cdDisk = tail.readUInt16LE(eocd + 6);
    let countDisk = tail.readUInt16LE(eocd + 8);
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    let cdEnd = eocdPos;
    let zip64 = false;

    // A ZIP64 locator sits right before the classic record when the file has one.
    if (eocdPos >= 20) {
      const loc = eocd >= 20 ? tail.subarray(eocd - 20, eocd) : await readAt(fh, eocdPos - 20, 20);
      if (loc.readUInt32LE(0) === SIG_Z64_LOC) {
        if (loc.readUInt32LE(4) !== 0 || loc.readUInt32LE(16) > 1) throw new ZipStoreError('Multi-disk zips are not supported');
        const recPos = u64(loc, 8);
        if (recPos + 56 > eocdPos - 20) throw new ZipStoreError('Bad ZIP64 locator');
        const rec = await readAt(fh, recPos, 56);
        if (rec.readUInt32LE(0) !== SIG_Z64_EOCD) throw new ZipStoreError('Bad ZIP64 end record');
        disk = rec.readUInt32LE(16);
        cdDisk = rec.readUInt32LE(20);
        countDisk = u64(rec, 24);
        count = u64(rec, 32);
        cdSize = u64(rec, 40);
        cdOffset = u64(rec, 48);
        cdEnd = recPos;
        zip64 = true;
      }
    }
    if (!zip64 && (count === MAX16 || cdSize === MAX32 || cdOffset === MAX32)) throw new ZipStoreError('ZIP64 values without a ZIP64 record');
    if (disk !== 0 || cdDisk !== 0 || countDisk !== count) throw new ZipStoreError('Multi-disk zips are not supported');
    if (cdOffset + cdSize !== cdEnd) throw new ZipStoreError('The central directory is not where the end record says');
    if (cdSize > 512 * 1024 * 1024) throw new ZipStoreError('Central directory too large');

    const cd = await readAt(fh, cdOffset, cdSize);
    const entries = [];
    const names = new Set();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipStoreError(`Bad central directory record ${i}`);
      const versionMadeBy = cd.readUInt16LE(p + 4);
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      const time = cd.readUInt16LE(p + 12);
      const date = cd.readUInt16LE(p + 14);
      const crc = cd.readUInt32LE(p + 16);
      let compressedSize = cd.readUInt32LE(p + 20);
      let size = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let diskStart = cd.readUInt16LE(p + 34);
      const internalAttr = cd.readUInt16LE(p + 36);
      const externalAttr = cd.readUInt32LE(p + 38);
      let localHeaderOffset = cd.readUInt32LE(p + 42);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw new ZipStoreError(`Truncated central directory record ${i}`);
      const nameBytes = cd.subarray(p + 46, p + 46 + nameLen);
      const name = nameBytes.toString('utf8');
      if (flags & 0x0001 || flags & 0x0040 || flags & 0x2000) throw new ZipStoreError(`"${name}" is encrypted`);
      if (flags & 0x0008) throw new ZipStoreError(`"${name}" uses a data descriptor`);
      if (method !== 0 && method !== 8) throw new ZipStoreError(`"${name}" uses compression method ${method}`);
      // ZIP64 extra: only the fields that are maxed out in the record, in this order.
      const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      if (size === MAX32 || compressedSize === MAX32 || localHeaderOffset === MAX32 || diskStart === MAX16) {
        let q = 0;
        let found = false;
        while (q + 4 <= extra.length) {
          const id = extra.readUInt16LE(q);
          const len = extra.readUInt16LE(q + 2);
          if (q + 4 + len > extra.length) break;
          if (id === 0x0001) {
            let r = q + 4;
            const end = q + 4 + len;
            const take = () => {
              if (r + 8 > end) throw new ZipStoreError(`"${name}" has a short ZIP64 extra field`);
              const v = u64(extra, r);
              r += 8;
              return v;
            };
            if (size === MAX32) size = take();
            if (compressedSize === MAX32) compressedSize = take();
            if (localHeaderOffset === MAX32) localHeaderOffset = take();
            if (diskStart === MAX16) {
              if (r + 4 > end) throw new ZipStoreError(`"${name}" has a short ZIP64 extra field`);
              diskStart = extra.readUInt32LE(r);
            }
            found = true;
            break;
          }
          q += 4 + len;
        }
        if (!found) throw new ZipStoreError(`"${name}" needs a ZIP64 extra field and has none`);
      }
      if (diskStart !== 0) throw new ZipStoreError('Multi-disk zips are not supported');
      if (method === 0 && compressedSize !== size) throw new ZipStoreError(`"${name}" is stored with mismatched sizes`);
      if (names.has(name)) throw new ZipStoreError(`"${name}" appears twice`);
      names.add(name);
      entries.push({ name, method, crc32: crc, compressedSize, size, localHeaderOffset, dataOffset: 0, flags, versionMadeBy, time, date, internalAttr, externalAttr, _nameBytes: nameBytes });
      p += 46 + nameLen + extraLen + commentLen;
    }
    if (p !== cd.length) throw new ZipStoreError('The central directory has trailing bytes');

    // Local headers: where each entry's data starts, and that it agrees with the central record.
    const POOL = 32;
    for (let i = 0; i < entries.length; i += POOL) {
      await Promise.all(
        entries.slice(i, i + POOL).map(async (e) => {
          if (e.localHeaderOffset + 30 + e._nameBytes.length > cdOffset) throw new ZipStoreError(`"${e.name}" points past the entries`);
          const h = await readAt(fh, e.localHeaderOffset, 30 + e._nameBytes.length);
          if (h.readUInt32LE(0) !== SIG_LOCAL) throw new ZipStoreError(`"${e.name}" has no local header`);
          const lFlags = h.readUInt16LE(6);
          const lMethod = h.readUInt16LE(8);
          const lCrc = h.readUInt32LE(14);
          const lCsize = h.readUInt32LE(18);
          const lSize = h.readUInt32LE(22);
          const nameLen = h.readUInt16LE(26);
          const extraLen = h.readUInt16LE(28);
          if (lFlags & 0x0009 || lMethod !== e.method) throw new ZipStoreError(`"${e.name}": local header disagrees with the directory`);
          if (nameLen !== e._nameBytes.length || !h.subarray(30, 30 + nameLen).equals(e._nameBytes)) throw new ZipStoreError(`"${e.name}": local header names another file`);
          if (lCrc !== e.crc32) throw new ZipStoreError(`"${e.name}": local CRC disagrees with the directory`);
          // Sizes there are either the real ones or maxed out (then a ZIP64 extra in the local header holds them).
          if (!(lCsize === MAX32 || lCsize === e.compressedSize) || !(lSize === MAX32 || lSize === e.size)) throw new ZipStoreError(`"${e.name}": local sizes disagree with the directory`);
          e.dataOffset = e.localHeaderOffset + 30 + nameLen + extraLen;
        }),
      );
    }
    // The entries must tile [0, cdOffset): no gaps, no overlaps (kept entries are copied as ranges).
    const sorted = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
    let at = 0;
    for (const e of sorted) {
      if (e.localHeaderOffset !== at) throw new ZipStoreError(`Unexpected bytes before "${e.name}"`);
      at = e.dataOffset + e.compressedSize;
    }
    if (at !== cdOffset) throw new ZipStoreError('Unexpected bytes before the central directory');
    for (const e of entries) delete e._nameBytes;
    return { entries, fileSize, cdOffset, cdSize, zip64, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
  });
}

/** One entry's bytes, inflated if needed, with its size and CRC-32 checked. */
async function readEntry(file, entry) {
  return withHandle(file, 'r', async (fh) => {
    const raw = await readAt(fh, entry.dataOffset, entry.compressedSize);
    const data = entry.method === 8 ? zlib.inflateRawSync(raw) : raw;
    if (data.length !== entry.size) throw new ZipStoreError(`"${entry.name}" has the wrong size`);
    if (crc32(data) !== entry.crc32) throw new ZipStoreError(`"${entry.name}" fails its CRC check`);
    return data;
  });
}

// ---------- writing ----------

function dosDateTime(d = new Date()) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const isAscii = (s) => /^[\x00-\x7f]*$/.test(s);

function localHeader({ nameBytes, flags, method, time, date, crc, compressedSize, size, zip64 }) {
  const extra = zip64 ? Buffer.alloc(20) : Buffer.alloc(0);
  if (zip64) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(16, 2);
    extra.writeBigUInt64LE(BigInt(size), 4);
    extra.writeBigUInt64LE(BigInt(compressedSize), 12);
  }
  const h = Buffer.alloc(30);
  h.writeUInt32LE(SIG_LOCAL, 0);
  h.writeUInt16LE(zip64 ? 45 : 20, 4);
  h.writeUInt16LE(flags, 6);
  h.writeUInt16LE(method, 8);
  h.writeUInt16LE(time, 10);
  h.writeUInt16LE(date, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(zip64 ? MAX32 : compressedSize, 18);
  h.writeUInt32LE(zip64 ? MAX32 : size, 22);
  h.writeUInt16LE(nameBytes.length, 26);
  h.writeUInt16LE(extra.length, 28);
  return Buffer.concat([h, nameBytes, extra]);
}

function centralRecord(e, force64) {
  const bigSize = force64 || e.size >= MAX32;
  const bigCsize = force64 || e.compressedSize >= MAX32;
  const bigOffset = force64 || e.localHeaderOffset >= MAX32;
  const fields = [];
  if (bigSize) fields.push(e.size);
  if (bigCsize) fields.push(e.compressedSize);
  if (bigOffset) fields.push(e.localHeaderOffset);
  const extra = Buffer.alloc(fields.length ? 4 + 8 * fields.length : 0);
  if (fields.length) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(8 * fields.length, 2);
    fields.forEach((v, i) => extra.writeBigUInt64LE(BigInt(v), 4 + 8 * i));
  }
  const nameBytes = Buffer.from(e.name, 'utf8');
  const h = Buffer.alloc(46);
  h.writeUInt32LE(SIG_CENTRAL, 0);
  h.writeUInt16LE(e.versionMadeBy ?? 20, 4);
  h.writeUInt16LE(fields.length ? 45 : 20, 6);
  h.writeUInt16LE(e.flags & 0x0800, 8);
  h.writeUInt16LE(e.method, 10);
  h.writeUInt16LE(e.time, 12);
  h.writeUInt16LE(e.date, 14);
  h.writeUInt32LE(e.crc32, 16);
  h.writeUInt32LE(bigCsize ? MAX32 : e.compressedSize, 20);
  h.writeUInt32LE(bigSize ? MAX32 : e.size, 24);
  h.writeUInt16LE(nameBytes.length, 28);
  h.writeUInt16LE(extra.length, 30);
  h.writeUInt16LE(0, 32);
  h.writeUInt16LE(0, 34);
  h.writeUInt16LE(e.internalAttr ?? 0, 36);
  h.writeUInt32LE(e.externalAttr ?? 0, 38);
  h.writeUInt32LE(bigOffset ? MAX32 : e.localHeaderOffset, 42);
  return Buffer.concat([h, nameBytes, extra]);
}

function endRecords({ count, cdOffset, cdSize, force64 }) {
  const need64 = force64 || count >= MAX16 || cdOffset >= MAX32 || cdSize >= MAX32;
  const parts = [];
  if (need64) {
    const rec = Buffer.alloc(56);
    rec.writeUInt32LE(SIG_Z64_EOCD, 0);
    rec.writeBigUInt64LE(44n, 4);
    rec.writeUInt16LE(45, 12);
    rec.writeUInt16LE(45, 14);
    rec.writeUInt32LE(0, 16);
    rec.writeUInt32LE(0, 20);
    rec.writeBigUInt64LE(BigInt(count), 24);
    rec.writeBigUInt64LE(BigInt(count), 32);
    rec.writeBigUInt64LE(BigInt(cdSize), 40);
    rec.writeBigUInt64LE(BigInt(cdOffset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(SIG_Z64_LOC, 0);
    loc.writeUInt32LE(0, 4);
    loc.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(rec, loc);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(SIG_EOCD, 0);
  e.writeUInt16LE(need64 ? MAX16 : count, 8);
  e.writeUInt16LE(need64 ? MAX16 : count, 10);
  e.writeUInt32LE(need64 ? MAX32 : cdSize, 12);
  e.writeUInt32LE(need64 ? MAX32 : cdOffset, 16);
  parts.push(e);
  return Buffer.concat(parts);
}

/** fsyncs a directory so a rename in it is durable. Not possible on every platform; never fatal. */
async function syncDir(dir) {
  let fh;
  try {
    fh = await fs.promises.open(dir, 'r');
    await fh.sync();
  } catch {
    // Windows can't open a directory; some filesystems refuse fsync on one.
  } finally {
    await fh?.close().catch(() => {});
  }
}

let tmpSeq = 0;
const tempPathFor = (target) => `${target}.${process.pid}.${Date.now().toString(36)}${(tmpSeq++).toString(36)}.tmp`;

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/**
 * Removes temp files a crashed save left beside `target` (each can be as big as the project): only
 * names this module or the old writeAtomic made for this exact target ("<name>.<pid>.tmp",
 * "<name>.<pid>.<stamp>.tmp"), and only when that process is gone. Best effort.
 */
async function sweepStaleTemps(target) {
  try {
    const base = path.basename(target);
    const dir = path.dirname(target);
    for (const n of await fs.promises.readdir(dir)) {
      if (!n.startsWith(base + '.') || !n.endsWith('.tmp')) continue;
      const m = /^\.(\d+)(?:\.[0-9a-z]+)?\.tmp$/.exec(n.slice(base.length));
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid || pidAlive(pid)) continue;
      await fs.promises.rm(path.join(dir, n), { force: true });
    }
  } catch {
    // nothing to sweep, or the folder can't be listed
  }
}

/**
 * Writes a new zip at `target`: the entries named in `keep`, copied byte for byte from `from`, and
 * the entries in `add`. Order: added entries outside assets/ first (project.json, brand.json), then
 * the kept entries in `keep` order, then the other added entries.
 *
 * opts:
 *   from     path of the old zip (required when keep is not empty)
 *   keep     entry names to carry over unchanged; each must exist in `from`
 *   add      [{ name, data, store? }]: store true writes it uncompressed, else deflate level 6
 *   verifyJson  entry name that must read back and parse as JSON (default 'project.json' when present)
 *   _test    test hooks: { forceZip64, afterEntry(i, name), beforeVerify(tmpPath), beforeRename(tmpPath) }
 *
 * Returns { index } (the verified index of the new file). Throws on any problem, with the temp file
 * removed and `target` untouched.
 */
async function writeFromParts(target, opts) {
  const { from, keep = [], add = [], _test = {} } = opts;
  const force64 = !!_test.forceZip64;
  const addNames = new Set();
  for (const a of add) {
    if (!a || typeof a.name !== 'string' || !a.name) throw new ZipStoreError('An added entry has no name');
    if (addNames.has(a.name)) throw new ZipStoreError(`"${a.name}" is added twice`);
    addNames.add(a.name);
  }
  const keepSet = new Set();
  for (const k of keep) {
    if (keepSet.has(k)) throw new ZipStoreError(`"${k}" is kept twice`);
    if (addNames.has(k)) throw new ZipStoreError(`"${k}" is both kept and added`);
    keepSet.add(k);
  }
  const verifyJson = opts.verifyJson ?? (addNames.has('project.json') || keepSet.has('project.json') ? 'project.json' : null);

  // Prepare added entries (compress before opening anything, so a failure here costs nothing).
  const { time, date } = dosDateTime();
  const prepared = [];
  for (const a of add) {
    const data = Buffer.isBuffer(a.data) ? a.data : Buffer.from(a.data.buffer, a.data.byteOffset, a.data.byteLength);
    const crc = crc32(data);
    let method = 0;
    let body = data;
    if (!a.store) {
      body = await deflateRaw(data, { level: 6 });
      method = 8;
    }
    const nameBytes = Buffer.from(a.name, 'utf8');
    prepared.push({ name: a.name, nameBytes, data, body, method, crc32: crc, size: data.length, compressedSize: body.length, flags: isAscii(a.name) ? 0 : 0x0800, time, date });
  }
  const head = prepared.filter((e) => !e.name.startsWith('assets/'));
  const tail = prepared.filter((e) => e.name.startsWith('assets/'));

  const dir = path.dirname(target);
  await sweepStaleTemps(target);
  const tmp = tempPathFor(target);
  let src = null;
  let out = null;
  let renamed = false;
  try {
    let old = null;
    if (keep.length) {
      if (!from) throw new ZipStoreError('Entries to keep but no file to keep them from');
      src = await fs.promises.open(from, 'r');
      old = await openIndex(src);
    }
    const oldByName = new Map((old?.entries ?? []).map((e) => [e.name, e]));
    const kept = keep.map((k) => {
      const e = oldByName.get(k);
      if (!e) throw new ZipStoreError(`"${k}" is not in the old file`);
      return e;
    });

    out = await fs.promises.open(tmp, 'wx');
    let pos = 0;
    const written = [];
    let n = 0;
    const afterEntry = async (name) => {
      n++;
      if (_test.afterEntry) await _test.afterEntry(n, name);
    };

    const writeAdded = async (e) => {
      const zip64 = force64 || e.size >= MAX32 || e.compressedSize >= MAX32;
      const h = localHeader({ ...e, crc: e.crc32, zip64 });
      const lho = pos;
      await writeAll(out, h, pos);
      pos += h.length;
      await writeAll(out, e.body, pos);
      pos += e.body.length;
      written.push({ name: e.name, method: e.method, crc32: e.crc32, size: e.size, compressedSize: e.compressedSize, localHeaderOffset: lho, flags: e.flags, time: e.time, date: e.date, added: true });
      await afterEntry(e.name);
    };

    for (const e of head) await writeAdded(e);

    // Kept entries: raw ranges [local header, end of data) from the old file, adjacent ones merged
    // into one run, copied through one bounded buffer. Stored entries get their CRC checked on the
    // way through (the bytes checked are the bytes written).
    if (kept.length) {
      const buf = Buffer.allocUnsafe(COPY_CHUNK);
      let i = 0;
      while (i < kept.length) {
        let j = i;
        while (j + 1 < kept.length && kept[j + 1].localHeaderOffset === kept[j].dataOffset + kept[j].compressedSize) j++;
        const run = kept.slice(i, j + 1);
        const runStart = run[0].localHeaderOffset;
        const runEnd = run[run.length - 1].dataOffset + run[run.length - 1].compressedSize;
        const outStart = pos;
        const crcs = run.map(() => 0);
        let k = 0;
        for (let at = runStart; at < runEnd; ) {
          const len = Math.min(COPY_CHUNK, runEnd - at);
          const chunk = buf.subarray(0, len);
          let got = 0;
          while (got < len) {
            const { bytesRead } = await src.read(chunk, got, len - got, at + got);
            if (bytesRead === 0) throw new ZipStoreError('The old file ended early');
            got += bytesRead;
          }
          // Feed each stored entry's data bytes in this chunk to its CRC.
          while (k < run.length && run[k].dataOffset + run[k].compressedSize <= at) k++;
          for (let m = k; m < run.length && run[m].dataOffset < at + len; m++) {
            const e = run[m];
            if (e.method !== 0) continue;
            const s = Math.max(e.dataOffset, at);
            const t = Math.min(e.dataOffset + e.compressedSize, at + len);
            if (t > s) crcs[m] = crc32(chunk.subarray(s - at, t - at), crcs[m]);
          }
          await writeAll(out, chunk, pos);
          pos += len;
          at += len;
        }
        for (let m = 0; m < run.length; m++) {
          const e = run[m];
          if (e.method === 0 && crcs[m] !== e.crc32) throw new ZipStoreError(`"${e.name}" in the old file fails its CRC check`);
          written.push({ ...e, localHeaderOffset: outStart + (e.localHeaderOffset - runStart), added: false });
          await afterEntry(e.name);
        }
        i = j + 1;
      }
    }

    for (const e of tail) await writeAdded(e);

    const cdOffset = pos;
    const cd = Buffer.concat(written.map((e) => centralRecord(e, force64)));
    await writeAll(out, cd, pos);
    pos += cd.length;
    const end = endRecords({ count: written.length, cdOffset, cdSize: cd.length, force64 });
    await writeAll(out, end, pos);
    pos += end.length;
    await out.truncate(pos);
    await out.sync();
    await out.close();
    out = null;
    if (src) {
      await src.close();
      src = null;
    }

    if (_test.beforeVerify) await _test.beforeVerify(tmp);

    // Verify: the new file, read back the way a reader would, has exactly the expected entries.
    const index = await openIndex(tmp);
    if (index.entries.length !== written.length) throw new ZipStoreError(`Verification: expected ${written.length} entries, found ${index.entries.length}`);
    const got = new Map(index.entries.map((e) => [e.name, e]));
    for (const w of written) {
      const e = got.get(w.name);
      if (!e) throw new ZipStoreError(`Verification: "${w.name}" is missing`);
      if (e.size !== w.size || e.compressedSize !== w.compressedSize || e.crc32 !== w.crc32 || e.method !== w.method || e.localHeaderOffset !== w.localHeaderOffset) {
        throw new ZipStoreError(`Verification: "${w.name}" does not match what was written`);
      }
    }
    // New bytes are read back and CRC-checked (kept bytes were checked as they were copied).
    await withHandle(tmp, 'r', async (fh) => {
      for (const w of written) {
        if (!w.added && w.name !== verifyJson) continue;
        const data = await readEntry(fh, got.get(w.name));
        if (w.name === verifyJson) JSON.parse(data.toString('utf8'));
      }
    });
    if (verifyJson && !got.has(verifyJson)) throw new ZipStoreError(`Verification: "${verifyJson}" is missing`);

    if (_test.beforeRename) await _test.beforeRename(tmp);
    await fs.promises.rename(tmp, target);
    renamed = true;
    await syncDir(dir);
    const st = await fs.promises.stat(target).catch(() => null);
    if (st) Object.assign(index, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
    return { index };
  } catch (e) {
    if (out) await out.close().catch(() => {});
    if (src) await src.close().catch(() => {});
    if (!renamed) await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/** Writes bytes to `file` through a synced temp file and a rename, so a crash can't leave half a file. */
async function writeAtomicBytes(file, data) {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await sweepStaleTemps(file);
  const tmp = tempPathFor(file);
  let fh = null;
  try {
    fh = await fs.promises.open(tmp, 'wx');
    const buf = Buffer.isBuffer(data) ? data : typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    await writeAll(fh, buf, 0);
    await fh.sync();
    await fh.close();
    fh = null;
    await fs.promises.rename(tmp, file);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await syncDir(path.dirname(file));
}

// ---------- one write at a time per file ----------

const locks = new Map();

/** Runs fn once every earlier locked call on `file` has finished (whether it succeeded or not). */
function withFileLock(file, fn) {
  const key = path.resolve(file);
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const settled = run.then(
    () => {},
    () => {},
  );
  locks.set(key, settled);
  settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key);
  });
  return run;
}

/** The same, holding several files' locks (taken in a fixed order, so two callers can't deadlock). */
function withFileLocks(files, fn) {
  const keys = [...new Set(files.filter(Boolean).map((f) => path.resolve(f)))].sort();
  return keys.reduceRight((inner, key) => () => withFileLock(key, inner), fn)();
}

module.exports = { openIndex, readEntry, writeFromParts, writeAtomicBytes, withFileLock, withFileLocks, sweepStaleTemps, crc32, crc32Table, ZipStoreError };
