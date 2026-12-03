// The Home screen's records: which .spread files Spread knows about, the folders they sit in, and
// the tabs that were open. It's an index in ~/.spread/projects.json, so projects stay ordinary files
// wherever they were saved, and a Home folder never moves anything on disk. Thumbnails sit in
// ~/.spread/thumbs and safety copies in ~/.spread/backups, both named by a hash of the file's path.
const crypto = require('crypto');
const { app, shell } = require('electron');
const fs = require('fs');
const path = require('path');

const { SPREAD_DIR } = require('./paths.cjs');
const zipstore = require('./zipstore.cjs');
const ROOT = SPREAD_DIR;
const INDEX = path.join(ROOT, 'projects.json');
const THUMBS = path.join(ROOT, 'thumbs');
const BACKUPS = path.join(ROOT, 'backups');
/** Safety copies kept per project. */
const KEEP_BACKUPS = 3;

const hash = (p) => crypto.createHash('sha1').update(p).digest('hex').slice(0, 16);
const defaultDir = () => path.join(app.getPath('pictures'), 'Spread');

const EMPTY = { version: 1, folders: [], projects: [], hidden: [], tabs: [], activeTab: null, home: true };

/**
 * Writes beside the target (synced) and renames over it, so a crash can't leave half a file. Writes
 * to one file run one at a time, in the same queue as project saves (see saveDelta).
 */
async function writeAtomic(file, data) {
  return zipstore.withFileLock(file, async () => {
    await zipstore.writeAtomicBytes(file, data);
    forgetIndex(file);
  });
}

async function readIndex() {
  try {
    return { ...EMPTY, ...JSON.parse(await fs.promises.readFile(INDEX, 'utf8')) };
  } catch {
    return { ...EMPTY };
  }
}

async function spreadFilesIn(dir) {
  let names = [];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  return names.filter((n) => n.toLowerCase().endsWith('.spread') && !n.startsWith('.')).map((n) => path.join(dir, n));
}

/** The index, with files from the default folder added and each file's date and presence refreshed. */
async function read() {
  const index = await readIndex();
  const known = new Set(index.projects.map((p) => p.path));
  const hidden = new Set(index.hidden);
  for (const file of await spreadFilesIn(defaultDir())) {
    if (!known.has(file) && !hidden.has(file)) index.projects.push({ path: file, folderId: null, openedAt: 0 });
  }
  for (const p of index.projects) {
    // A short id that stays with the record through renames, so Claude can name a project exactly.
    if (!p.id) p.id = hash(p.path).slice(0, 8);
    try {
      const st = await fs.promises.stat(p.path);
      p.updatedAt = st.mtimeMs;
      p.missing = false;
    } catch {
      p.missing = true;
    }
    const thumb = path.join(THUMBS, `${hash(p.path)}.jpg`);
    p.thumbPath = fs.existsSync(thumb) ? thumb : undefined;
  }
  return { ...index, dir: defaultDir() };
}

async function write(index) {
  const { dir: _dir, ...rest } = index;
  const projects = rest.projects.map(({ missing: _m, thumbPath: _t, ...p }) => p);
  await writeAtomic(INDEX, JSON.stringify({ ...rest, projects }, null, 2) + '\n');
}

/** A free file name in `dir`: "Name.spread", then "Name 2.spread". */
function freePath(dir, name) {
  for (let i = 1; ; i++) {
    const file = path.join(dir, `${name}${i > 1 ? ` ${i}` : ''}.spread`);
    if (!fs.existsSync(file)) return file;
  }
}

async function moveThumb(from, to) {
  await fs.promises.rename(path.join(THUMBS, `${hash(from)}.jpg`), path.join(THUMBS, `${hash(to)}.jpg`)).catch(() => {});
}

/** Renames the file in place. Refuses to overwrite another project. */
async function rename({ from, name }) {
  const to = path.join(path.dirname(from), `${name}.spread`);
  if (to === from) return from;
  if (fs.existsSync(to) && to.toLowerCase() !== from.toLowerCase()) throw new Error(`There's already a project called "${name}" in that folder`);
  await fs.promises.rename(from, to);
  await moveThumb(from, to);
  return to;
}

async function duplicate(from) {
  const to = freePath(path.dirname(from), `${path.basename(from, path.extname(from))} copy`);
  await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
  await fs.promises.copyFile(path.join(THUMBS, `${hash(from)}.jpg`), path.join(THUMBS, `${hash(to)}.jpg`)).catch(() => {});
  return to;
}

/** Moves the file to the Trash (recoverable), never a hard delete. Its thumbnail goes; its chat and safety copies follow it into the Trash. */
async function trash(file) {
  await shell.trashItem(file);
  await fs.promises.rm(path.join(THUMBS, `${hash(file)}.jpg`), { force: true });
  // Chats are named by the same hash of the project's path (electron/chat.cjs). Best effort: the project is already gone.
  for (const extra of [path.join(ROOT, 'chats', `${hash(file)}.json`), path.join(BACKUPS, hash(file))]) {
    if (fs.existsSync(extra)) await shell.trashItem(extra).catch(() => {});
  }
}

/** Trashes several, one after another. A file that won't move is reported, not fatal. */
async function trashMany(files) {
  const failed = [];
  for (const file of files) {
    try {
      await trash(file);
    } catch {
      failed.push(file);
    }
  }
  return { failed };
}

async function writeThumb({ path: file, data }) {
  await writeAtomic(path.join(THUMBS, `${hash(file)}.jpg`), Buffer.from(data));
}

/** Keeps a copy of the file as it stands, before autosave first replaces it this session. */
async function backup(file) {
  return zipstore.withFileLock(file, () => backupNow(file));
}

async function backupNow(file) {
  if (!fs.existsSync(file)) return;
  const dir = path.join(BACKUPS, hash(file));
  await fs.promises.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await fs.promises.copyFile(file, path.join(dir, `${stamp} ${path.basename(file)}`));
  const old = (await fs.promises.readdir(dir)).sort().slice(0, -KEEP_BACKUPS);
  await Promise.all(old.map((n) => fs.promises.rm(path.join(dir, n), { force: true })));
}

// ---------- reading and saving project files in parts (electron/zipstore.cjs) ----------
// Opening reads project.json and then the assets in batches; saving writes a new file from the old
// one plus what changed. Either refuses a file the zip store doesn't fully understand, and the
// renderer then uses the whole-file path (read-file / write-file) instead.

/** Recent indexes by path, valid while the file's size, mtime and inode are unchanged. */
const indexCache = new Map();
const INDEX_CACHE_MAX = 16;
const statKey = (st) => `${st.size}:${st.mtimeMs}:${st.ino}`;

function forgetIndex(file) {
  indexCache.delete(path.resolve(file));
}

function rememberIndex(file, index) {
  const key = path.resolve(file);
  indexCache.delete(key);
  indexCache.set(key, { key: statKey(index), index });
  while (indexCache.size > INDEX_CACHE_MAX) indexCache.delete(indexCache.keys().next().value);
}

/** The index of an open file handle, from the cache when the file hasn't changed since. */
async function indexFor(file, fh) {
  const st = await fh.stat();
  const hit = indexCache.get(path.resolve(file));
  if (hit && hit.key === statKey(st)) return hit.index;
  const index = await zipstore.openIndex(fh);
  rememberIndex(file, index);
  return index;
}

const statOf = (index) => ({ size: index.size, mtimeMs: index.mtimeMs });
const listOf = (index) => index.entries.map((e) => ({ name: e.name, size: e.size }));
const u8 = (buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

/** The file's entry list and its project.json, without reading anything else. */
async function openIndexed(file) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const index = await indexFor(file, fh);
    const entry = index.entries.find((e) => e.name === 'project.json');
    if (!entry) throw new Error('missing project.json');
    const json = await zipstore.readEntry(fh, entry);
    return { entries: listOf(index), json: u8(json), stat: statOf(index) };
  } finally {
    await fh.close();
  }
}

/** The entry list alone (after a whole-file save, so the next save can be a delta). */
async function indexOf(file) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const index = await indexFor(file, fh);
    return { entries: listOf(index), stat: statOf(index) };
  } finally {
    await fh.close();
  }
}

/** Bytes returned by one readEntries call, roughly: the renderer asks again for `rest`. */
const READ_BATCH_BYTES = 64 * 1024 * 1024;

/** Some entries' bytes, in order, up to about 64 MB (always at least one). `missing`: names not in the file. */
async function readEntries(file, names) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const index = await indexFor(file, fh);
    const byName = new Map(index.entries.map((e) => [e.name, e]));
    const entries = [];
    const missing = [];
    let bytes = 0;
    let i = 0;
    for (; i < names.length; i++) {
      const e = byName.get(names[i]);
      if (!e) {
        missing.push(names[i]);
        continue;
      }
      if (entries.length && bytes + e.size > READ_BATCH_BYTES) break;
      entries.push({ name: e.name, data: u8(await zipstore.readEntry(fh, e)) });
      bytes += e.size;
    }
    return { entries, missing, rest: names.slice(i) };
  } finally {
    await fh.close();
  }
}

/**
 * Saves a project as a new file built from the old one: project.json and `add` are written, the
 * entries named in `keep` are copied unchanged from `from` (default: `path` itself). The target is
 * replaced only after the new file is written, synced and verified (zipstore.writeFromParts).
 *
 * `expect` ({ size, mtimeMs }): the old file as the renderer last saw it. If it has changed since
 * (another program wrote it), or doesn't exist, or the zip store refuses it, nothing is written and
 * the answer is { ok: false, fallback: true, reason }: the renderer then saves the whole file.
 */
async function saveDelta({ path: target, from, json, add = [], keep = [], expect }) {
  const source = from || target;
  return zipstore.withFileLocks([target, source], async () => {
    if (!fs.existsSync(source)) return { ok: false, fallback: true, reason: 'no file to build on yet' };
    if (expect) {
      const st = await fs.promises.stat(source);
      if (st.size !== expect.size || st.mtimeMs !== expect.mtimeMs) return { ok: false, fallback: true, reason: 'the file changed on disk since it was last read' };
    }
    try {
      const { index } = await zipstore.writeFromParts(target, {
        from: source,
        keep,
        add: [{ name: 'project.json', data: json }, ...add.map((a) => ({ name: a.name, data: a.data, store: !!a.store }))],
        verifyJson: 'project.json',
      });
      rememberIndex(target, index);
      return { ok: true, entries: listOf(index), stat: statOf(index) };
    } catch (e) {
      forgetIndex(target);
      return { ok: false, fallback: true, reason: String((e && e.message) || e) };
    }
  });
}

module.exports = { read, write, rename, duplicate, trash, trashMany, writeThumb, backup, freePath, defaultDir, writeAtomic, openIndexed, indexOf, readEntries, saveDelta };
