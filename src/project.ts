import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { del, get, keys, set } from 'idb-keyval';
import { brandById, installBrandFromProject } from './brand';
import { clearAssets, extFor, getAsset, markThumbStored, registerFont, registerImage, setStoredThumb } from './assets';
import { isElectron, native, openProjectFile, saveBytes, setDirtyFlag, writeToPath, type FileStamp, type ZipEntryInfo } from './platform';
import { newProjectOfKind, noteSaved, openInTab } from './workspace';
import { importBrandFile, isBrandFile } from './brandfile';
import { useStore } from './store';
import { makeProject, migrateProject } from './tree';
import { readComments, savableComments } from './comments';
import { readChanges, type ChangeEntry } from './history';
import type { AssetMeta, Brand, CanvasComment, Doc, Project } from './types';

// .spread project files are zips: project.json + assets/<id>.<ext>, plus brand.json (a copy of the
// project's brand kit, so the file opens on-brand on a computer that doesn't have the kit yet), plus
// optional thumbs/<id>.jpg (a ≤320 px JPEG of each photo, so opening shows the tray without decoding
// every original). Thumbnails are optional both ways: files without them open (they are made lazily
// and written on the next save), and older builds read only assets/ entries, so they ignore them and
// simply don't write them back.
// A project holds one or more boards (carousel variations, emails). Version 1 files held a
// single board under `doc`; they still open (migrated to a one-board project).
// In the desktop app every project has a file, and changes are written to it a moment after they
// happen (workspace.ts keeps the tabs and the Home list). In the browser there's no file, so the
// working session is autosaved to IndexedDB instead.

interface ProjectJson {
  app: 'spread';
  /** 1: one board under `doc`. 2: `project`, a full photo table on every board. 3: `packed` plus the shared table below. */
  version: 1 | 2 | 3;
  doc?: Doc;
  project?: Project;
  /**
   * Version 3: the project with the photo table written once (see packProject). It has its own key
   * on purpose: builds up to 0.4.0 only open files with `project` or `doc`, so they refuse this
   * shape ("not a Spread project") instead of opening it without photos and saving them away.
   */
  packed?: Project;
  /**
   * The photo table, written once for every board (0.5 and later). Boards in the file then carry no
   * `assets`, and `assetOrder` only when theirs differs from the shared one below. Files without it
   * are the older shape: a full table on every board.
   */
  assets?: Record<string, AssetMeta>;
  /** The ids most boards hold (a board's own `assetsAdd` / `assetsDrop` say where it differs). Unset: all of `assets`. */
  assetIds?: string[];
  /** The tray order most boards share. */
  assetOrder?: string[];
  /** Notes pinned on the canvas (see comments.ts). */
  comments?: CanvasComment[];
  /** Who changed what (see history.ts). */
  changes?: ChangeEntry[];
}

// ---------- the photo table on disk ----------
// Every board in memory carries the same table (`assets`, `assetOrder`); dozens of callers read it
// from whichever board they hold. Written that way the file grew as boards × photos, so the file
// holds the table once and each board is given it back when the file is read. Boards can differ a
// little (a comparison overlay sits in one board's table only), so a board that differs from the
// shared set and order writes just the difference.

/**
 * A board as it is written to the file. `assetsAdd` / `assetsDrop`: ids it has beyond the shared set,
 * or lacks from it. `assets`: its whole table, only when one of its entries differs from the shared one.
 */
type PackedBoard = Omit<Doc, 'assets' | 'assetOrder'> & { assets?: Record<string, AssetMeta>; assetOrder?: string[]; assetsAdd?: string[]; assetsDrop?: string[] };

const sameMeta = (a: AssetMeta, b: AssetMeta) => a === b || JSON.stringify(a) === JSON.stringify(b);
const sameList = (a: string[], b: string[]) => a === b || (a.length === b.length && a.every((x, i) => x === b[i]));

/** The value most boards share, by a key. */
function mostCommon<T>(items: T[], keyOf: (t: T) => string): T | undefined {
  const counts = new Map<string, { item: T; n: number }>();
  let best: { item: T; n: number } | undefined;
  for (const item of items) {
    const k = keyOf(item);
    const c = counts.get(k) ?? { item, n: 0 };
    c.n++;
    counts.set(k, c);
    if (!best || c.n > best.n) best = c;
  }
  return best?.item;
}

/** The project as project.json holds it: the photo table once, boards without their copies. */
export function packProject(project: Project): { project: Project; assets: Record<string, AssetMeta>; assetIds: string[]; assetOrder: string[] } {
  const table: Record<string, AssetMeta> = {};
  for (const b of project.boards) for (const m of Object.values(b.assets)) table[m.id] ??= m;
  const keysOf = new Map(project.boards.map((b) => [b, Object.keys(b.assets)]));
  const shared = mostCommon([...keysOf.values()], (k) => [...k].sort().join('\n')) ?? [];
  const sharedSet = new Set(shared);
  const order = mostCommon(project.boards.map((b) => b.assetOrder), (o) => o.join('\n')) ?? [];
  const boards = project.boards.map((b): PackedBoard => {
    const { assets, assetOrder, ...rest } = b;
    const out: PackedBoard = rest;
    const mine = keysOf.get(b)!;
    if (!mine.every((id) => sameMeta(assets[id], table[id]))) out.assets = assets;
    else {
      const mineSet = new Set(mine);
      const add = mine.filter((id) => !sharedSet.has(id));
      const drop = shared.filter((id) => !mineSet.has(id));
      if (add.length) out.assetsAdd = add;
      if (drop.length) out.assetsDrop = drop;
    }
    if (!sameList(assetOrder, order)) out.assetOrder = assetOrder;
    return out;
  });
  return { project: { ...project, boards: boards as unknown as Doc[] }, assets: table, assetIds: [...shared], assetOrder: [...order] };
}

/**
 * The project in a parsed project.json, in its in-memory shape: every board holds the photo table
 * again. Reads both the shared-table files and older ones with a table on every board.
 */
export function unpackProject(json: Pick<ProjectJson, 'packed' | 'project' | 'doc' | 'assets' | 'assetIds' | 'assetOrder'>): Project {
  const raw = json.packed ?? json.project ?? json.doc;
  const table = json.assets ?? {};
  if (json.packed && Array.isArray(json.packed.boards)) {
    const shared = json.assetIds ?? Object.keys(table);
    const order = json.assetOrder ?? [];
    const entry = (id: string): [string, AssetMeta][] => (table[id] ? [[id, table[id]]] : []);
    for (const b of (raw as Project).boards as unknown as PackedBoard[]) {
      // Each board gets its own table object; the entries are shared (nothing edits one in place).
      if (!b.assets) {
        const drop = new Set(b.assetsDrop ?? []);
        b.assets = Object.fromEntries([...shared.filter((id) => !drop.has(id)), ...(b.assetsAdd ?? [])].flatMap(entry));
      }
      if (!b.assetOrder) b.assetOrder = [...order];
      delete b.assetsAdd;
      delete b.assetsDrop;
    }
  }
  return migrateProject(raw);
}

/** The project.json format this build writes. A file with a higher version is refused, not guessed at. */
const FILE_VERSION = 3;

/** project.json's text. */
function projectJsonText(project: Project, rest: Omit<ProjectJson, 'app' | 'version' | 'packed' | 'project' | 'doc' | 'assets' | 'assetIds' | 'assetOrder'> = {}) {
  const packed = packProject(project);
  const json: ProjectJson = { ...rest, app: 'spread', version: FILE_VERSION, packed: packed.project, assets: packed.assets, assetIds: packed.assetIds, assetOrder: packed.assetOrder };
  return JSON.stringify(json);
}

/** Reads project.json from a .spread file's bytes. */
export function parseProjectJson(raw: Uint8Array): { json: ProjectJson; project: Project } {
  const json: ProjectJson = JSON.parse(strFromU8(raw));
  if (json.app !== 'spread') throw new Error('not a Spread project');
  if (typeof json.version === 'number' && json.version > FILE_VERSION) throw new Error('This file was saved by a newer version of Spread');
  if (!(json.packed || json.project || json.doc)) throw new Error('not a Spread project');
  return { json, project: unpackProject(json) };
}

const DOC_KEY = 'spread.doc';
const ASSET_PREFIX = 'spread.asset.';

function requestFit() {
  requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));
}

export function safeFileName(name: string) {
  return name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Untitled';
}

/** Every asset referenced by any board (boards share one tray, but be defensive). */
function allAssetMetas(p: Project): AssetMeta[] {
  const m = new Map<string, AssetMeta>();
  for (const b of p.boards) for (const a of Object.values(b.assets)) m.set(a.id, a);
  return [...m.values()];
}

function projectIsEmpty(p: Project) {
  return p.boards.every((b) => !b.nodes.length && !b.assetOrder.length);
}

/** The project's own name (what its file is called), never a row's unless it has none. */
export function projectName(p: Project = useStore.getState().project) {
  return p.name?.trim() || p.boards[0]?.name || 'Untitled';
}

// ---------- serialise ----------

/** What a project file is written from: the project and what travels with it. */
export interface ProjectSaveData {
  project: Project;
  comments?: CanvasComment[];
  changes?: ChangeEntry[];
}

/** An asset's entry name in the file. Readers find assets by the id before the first dot. */
const entryName = (meta: AssetMeta) => `assets/${meta.id}.${extFor(meta)}`;
const ASSET_ENTRY = /^assets\/([^./]+)\./;
/** The asset id an entry holds, if it is an asset. */
const entryAssetId = (name: string) => ASSET_ENTRY.exec(name)?.[1];
/** A photo's thumbnail entry (optional; see the top of the file). */
const thumbEntryName = (id: string) => `thumbs/${id}.jpg`;
const THUMB_ENTRY = /^thumbs\/([^./]+)\.jpg$/;
/** The asset id a thumbnail entry belongs to, if it is one. */
const entryThumbId = (name: string) => THUMB_ENTRY.exec(name)?.[1];

const projectJsonBytes = ({ project, comments = [], changes = [] }: ProjectSaveData) => strToU8(projectJsonText(project, { comments: savableComments(project, comments), changes }));

function brandJsonBytes(project: Project): Uint8Array | null {
  const brand = brandById(project.brandId);
  if (!brand) return null;
  const { dir: _dir, ...copy } = brand;
  return strToU8(JSON.stringify(copy));
}

export async function serializeProject(): Promise<Uint8Array> {
  return serializeProjectData(useStore.getState());
}

/** Any project as file bytes: the open one, a parked tab, or a new one made from a moved row. */
export async function serializeProjectData(data: ProjectSaveData): Promise<Uint8Array> {
  return (await buildWholeFile(data)).bytes;
}

/** The whole file, and which blob each asset entry was written from. */
async function buildWholeFile(data: ProjectSaveData): Promise<{ bytes: Uint8Array; written: Map<string, DiskAsset>; writtenThumbs: Map<string, DiskAsset> }> {
  const { project } = data;
  const files: Zippable = {};
  const written = new Map<string, DiskAsset>();
  const writtenThumbs = new Map<string, DiskAsset>();
  files['project.json'] = [projectJsonBytes(data), { level: 6 }];
  const brand = brandJsonBytes(project);
  if (brand) files['brand.json'] = [brand, { level: 6 }];
  for (const meta of allAssetMetas(project)) {
    const rec = getAsset(meta.id);
    if (!rec) continue;
    const blob = rec.blob;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const name = entryName(meta);
    files[name] = [bytes, { level: meta.kind === 'font' ? 6 : 0 }];
    written.set(meta.id, { name, size: bytes.byteLength, blob });
    // Every thumbnail known now. A photo without one simply has no entry (it is made lazily).
    const thumb = meta.kind === 'image' ? rec.thumbBlob : undefined;
    if (thumb) {
      const tname = thumbEntryName(meta.id);
      files[tname] = [new Uint8Array(await thumb.arrayBuffer()), { level: 0 }];
      writtenThumbs.set(meta.id, { name: tname, size: thumb.size, blob: thumb });
    }
  }
  return { bytes: zipSync(files), written, writtenThumbs };
}

// ---------- what each file on disk already holds ----------
// Saving sends project.json and only the assets the file doesn't have yet; everything else is copied
// inside the main process from the old file (electron/zipstore.cjs). This record says, per file,
// which asset entries it holds and which in-memory blob each one was read from or written from. An
// asset is kept from disk only while its registry blob is still that same blob with the same size,
// so bytes replaced in place (shrinkAsset swaps the blob) are always sent again. The file's size and
// mtime go with every save: if anything else wrote the file since, the main process refuses the
// delta and the whole file is saved instead.

interface DiskAsset {
  /** Its entry name in the file. */
  name: string;
  size: number;
  /** The registry blob these bytes were read into or written from; unknown after some saves. */
  blob?: Blob;
}

interface DiskRecord {
  stat: FileStamp;
  /** Asset entries by asset id. */
  byId: Map<string, DiskAsset>;
  /** Thumbnail entries by asset id (`blob`: the registry thumbnail they were read into or written from). */
  thumbs: Map<string, DiskAsset>;
}

const onDisk = new Map<string, DiskRecord>();

function recordFrom(
  entries: ZipEntryInfo[],
  stat: FileStamp,
  blobOf: (id: string, name: string) => Blob | undefined,
  thumbOf: (id: string, name: string) => Blob | undefined = () => undefined,
): DiskRecord {
  const byId = new Map<string, DiskAsset>();
  const thumbs = new Map<string, DiskAsset>();
  for (const e of entries) {
    const id = entryAssetId(e.name);
    if (id) byId.set(id, { name: e.name, size: e.size, blob: blobOf(id, e.name) });
    const tid = entryThumbId(e.name);
    if (tid) thumbs.set(tid, { name: e.name, size: e.size, blob: thumbOf(tid, e.name) });
  }
  return { stat, byId, thumbs };
}

/**
 * An asset's bytes changed in place (same id, new blob): every file record forgets it, so the next
 * save of any file that holds it sends the new bytes. Call it right after `shrinkAsset` (assets.ts)
 * returns a result. Saving also notices a swapped blob by itself; this makes it explicit.
 */
export function markAssetDirty(id: string) {
  for (const r of onDisk.values()) {
    r.byId.delete(id);
    r.thumbs.delete(id);
  }
}

/** The entry name an asset has in a file read or saved this session (for loadAssetBytes). */
export function assetEntryOnDisk(path: string, id: string): string | undefined {
  return onDisk.get(path)?.byId.get(id)?.name;
}

/**
 * An asset was just registered from `path`'s bytes after the file opened (lazy loading): ties the
 * file's record to the new registry blob, so the next save keeps the file's copy instead of sending it.
 */
export function bindLoadedAsset(path: string, id: string) {
  const d = onDisk.get(path)?.byId.get(id);
  const blob = getAsset(id)?.blob;
  if (d && blob && blob.size === d.size) d.blob = blob;
}

/** A project file was renamed: its record follows it. */
export function moveFileRecord(from: string, to: string) {
  const r = onDisk.get(from);
  onDisk.delete(from);
  if (r) onDisk.set(to, r);
}

/** Saves to one path run one after another in this window too, so each starts from the last one's record. */
const fileQueues = new Map<string, Promise<unknown>>();
function queued<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const run = (fileQueues.get(path) ?? Promise.resolve()).then(fn, fn);
  const settled = run.catch(() => {});
  fileQueues.set(path, settled);
  void settled.then(() => fileQueues.get(path) === settled && fileQueues.delete(path));
  return run;
}

/**
 * Writes a project to `path`. In the desktop app, when `from` (default: `path`) was read or saved in
 * this session, only project.json and the assets that file doesn't hold yet cross over; the rest is
 * copied from it in the main process, and the result is verified before it replaces `path`. Anything
 * that stops that (no record, the file changed on disk, a file the zip store refuses, any error)
 * falls back, in the same call, to writing the whole file as before. Throws only if that fails too.
 */
export function writeProjectFile(path: string, data: ProjectSaveData, from: string = path): Promise<'delta' | 'whole'> {
  return queued(path, async () => {
    const rec = native ? onDisk.get(from) : undefined;
    if (rec) {
      try {
        if (await saveDelta(path, from, rec, data)) return 'delta';
      } catch (e) {
        console.warn(`Saving all of ${path}: the quick save failed`, e);
      }
    }
    const { bytes, written, writtenThumbs } = await buildWholeFile(data);
    await writeToPath(path, bytes);
    for (const [id, t] of writtenThumbs) if (t.blob) markThumbStored(id, t.blob);
    await reindex(path, written, writtenThumbs);
    return 'whole';
  });
}

/** True when it saved; false (with the reason logged) when the whole file should be written instead. */
async function saveDelta(path: string, from: string, rec: DiskRecord, data: ProjectSaveData): Promise<boolean> {
  const json = projectJsonBytes(data);
  const add: { name: string; data: Uint8Array; store?: boolean }[] = [];
  const keep: string[] = [];
  const sent = new Map<string, DiskAsset>();
  const brand = brandJsonBytes(data.project);
  if (brand) add.push({ name: 'brand.json', data: brand });
  const sentThumbs = new Map<string, DiskAsset>();
  for (const meta of allAssetMetas(data.project)) {
    const live = getAsset(meta.id);
    const disk = rec.byId.get(meta.id);
    const diskThumb = rec.thumbs.get(meta.id);
    if (!live) {
      // Not in memory (it failed to load, or isn't loaded yet): the file's copies stay.
      if (disk) keep.push(disk.name);
      if (disk && diskThumb) keep.push(diskThumb.name);
      continue;
    }
    const blob = live.blob;
    const keptBytes = !!disk && disk.blob === blob && disk.size === blob.size;
    if (keptBytes) keep.push(disk.name);
    else {
      const name = entryName(meta);
      add.push({ name, data: new Uint8Array(await blob.arrayBuffer()), store: meta.kind !== 'font' });
      sent.set(meta.id, { name, size: blob.size, blob });
    }
    // Thumbnails ride along like assets: kept while the file's copy is the one in memory, added when
    // new. One the file has but memory doesn't stays only beside the same photo bytes. A photo no
    // longer in the project isn't listed here, so its thumbnail entry goes with it.
    if (meta.kind !== 'image') continue;
    const thumb = live.thumbBlob;
    if (thumb) {
      if (diskThumb && diskThumb.blob === thumb && diskThumb.size === thumb.size) keep.push(diskThumb.name);
      else {
        const tname = thumbEntryName(meta.id);
        add.push({ name: tname, data: new Uint8Array(await thumb.arrayBuffer()), store: true });
        sentThumbs.set(meta.id, { name: tname, size: thumb.size, blob: thumb });
      }
    } else if (diskThumb && keptBytes) keep.push(diskThumb.name);
  }
  const r = await native!.projectSaveDelta({ path, from, json, add, keep, expect: rec.stat });
  if (!r.ok) {
    console.warn(`Saving all of ${path}: ${r.reason}`);
    if (from === path) onDisk.delete(path);
    return false;
  }
  onDisk.set(
    path,
    recordFrom(
      r.entries,
      r.stat,
      (id, name) => {
        const s = sent.get(id) ?? rec.byId.get(id);
        return s && s.name === name ? s.blob : undefined;
      },
      (id, name) => {
        const t = sentThumbs.get(id) ?? rec.thumbs.get(id);
        return t && t.name === name ? t.blob : undefined;
      },
    ),
  );
  for (const [id, t] of sentThumbs) if (t.blob) markThumbStored(id, t.blob);
  return true;
}

/** After a whole-file write: what the file now holds, so the next save can be a delta. */
async function reindex(path: string, written: Map<string, DiskAsset>, writtenThumbs: Map<string, DiskAsset> = new Map()) {
  if (!native) return;
  try {
    const r = await native.projectIndex(path);
    onDisk.set(
      path,
      recordFrom(
        r.entries,
        r.stat,
        (id, name) => (written.get(id)?.name === name ? written.get(id)!.blob : undefined),
        (id, name) => (writtenThumbs.get(id)?.name === name ? writtenThumbs.get(id)!.blob : undefined),
      ),
    );
  } catch (e) {
    // The zip store can't read it: later saves write the whole file too.
    onDisk.delete(path);
    console.warn(`Later saves of ${path} will write the whole file`, e);
  }
}

// ---------- reading a file in parts ----------

/**
 * One entry's bytes from a project file on disk (an asset: `assets/<id>.<ext>`), without reading the
 * rest of the file. This is the per-asset loader lazy loading builds on.
 */
export async function loadAssetBytes(path: string, name: string): Promise<Uint8Array> {
  if (!native) throw new Error('Reading a project file needs the desktop app');
  const r = await native.projectReadEntries(path, [name]);
  const hit = r.entries.find((e) => e.name === name);
  if (!hit) throw new Error(`${name} is not in the file`);
  return hit.data;
}

/**
 * Many entries, in batches of about 64 MB so no single allocation holds the file. `onEntry` runs for
 * each as it arrives; an entry that can't be read is reported to `onError` and the rest go on.
 */
async function loadAssetsBytes(path: string, names: string[], onEntry: (name: string, data: Uint8Array) => Promise<void>, onError: (name: string, e: unknown) => void) {
  let rest = names;
  while (rest.length) {
    let r: Awaited<ReturnType<NonNullable<typeof native>['projectReadEntries']>>;
    try {
      r = await native!.projectReadEntries(path, rest);
    } catch (e) {
      // One bad entry fails its batch: read that batch's first entry alone, then carry on.
      const [first, ...after] = rest;
      try {
        await onEntry(first, await loadAssetBytes(path, first));
      } catch (e2) {
        onError(first, e2);
      }
      rest = after;
      continue;
    }
    for (const name of r.missing) onError(name, new Error('not in the file'));
    for (const e of r.entries) await onEntry(e.name, e.data);
    rest = r.rest;
  }
}

// ---------- a project that isn't open ----------

/** A .spread file read apart, so a closed project can take a row without being opened. */
export interface ProjectFile {
  project: Project;
  json: ProjectJson;
  entries: Record<string, Uint8Array>;
  /** Asset bytes by asset id. */
  assets: Map<string, Uint8Array>;
}

export function readProjectFile(data: Uint8Array): ProjectFile {
  const entries = unzipSync(data);
  const raw = entries['project.json'];
  if (!raw) throw new Error('missing project.json');
  const { json, project } = parseProjectJson(raw);
  const assets = new Map<string, Uint8Array>();
  for (const [name, bytes] of Object.entries(entries)) {
    const m = name.match(/^assets\/([^.]+)\./);
    if (m) assets.set(m[1], bytes);
  }
  return { project, json, entries, assets };
}

const FONT_FILE = /\.(ttf|otf|woff2?)$/i;

/** Everything in a project.json besides the project itself (comments, history…), carried over on a rewrite. */
function jsonExtras(json: ProjectJson) {
  const { doc: _legacy, project: _old, packed: _packed, assets: _table, assetIds: _ids, assetOrder: _order, app: _app, version: _v, ...rest } = json;
  return rest;
}

/**
 * A closed project file opened for a change (a row moved into it): project.json and the entry list,
 * asset bytes only on request. `whole` is set when the zip store refused the file and it was read
 * whole instead (the old way).
 */
export interface ClosedProjectFile {
  path: string;
  project: Project;
  json: ProjectJson;
  entries: ZipEntryInfo[];
  stat: FileStamp | null;
  whole?: ProjectFile;
}

export async function openClosedProject(path: string): Promise<ClosedProjectFile> {
  if (!native) throw new Error('Reading a project file needs the desktop app');
  try {
    const idx = await native.projectOpenIndexed(path);
    const { json, project } = parseProjectJson(idx.json);
    return { path, project, json, entries: idx.entries, stat: idx.stat };
  } catch (e) {
    console.warn(`Reading all of ${path}`, e);
    const whole = readProjectFile((await native.readFile(path)).data);
    const entries = Object.entries(whole.entries).map(([name, data]) => ({ name, size: data.byteLength }));
    return { path, project: whole.project, json: whole.json, entries, stat: null, whole };
  }
}

/** The size of an asset's entry in a closed file, if it has one. */
export function closedAssetSize(file: ClosedProjectFile, id: string): number | undefined {
  return file.entries.find((e) => entryAssetId(e.name) === id)?.size;
}

/** Some assets' bytes from a closed file, by asset id. */
export async function closedAssetBytes(file: ClosedProjectFile, ids: string[]): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  if (file.whole) {
    for (const id of ids) if (file.whole.assets.has(id)) out.set(id, file.whole.assets.get(id)!);
    return out;
  }
  const want = new Set(ids);
  const names = file.entries.filter((e) => want.has(entryAssetId(e.name) ?? '')).map((e) => e.name);
  await loadAssetsBytes(
    file.path,
    names,
    async (name, data) => void out.set(entryAssetId(name)!, data),
    (name, e) => console.warn(`Couldn't read ${name}`, e),
  );
  return out;
}

/**
 * Writes a closed file back with a new project.json and any added assets; everything else in it stays
 * as it was. Copies the rest inside the main process when it can, else rewrites the whole file.
 */
export async function saveClosedProject(file: ClosedProjectFile, project: Project, added: AssetMeta[]): Promise<void> {
  if (!native) throw new Error('Writing a project file needs the desktop app');
  await queued(file.path, async () => {
    if (!file.whole && file.stat) {
      try {
        const add: { name: string; data: Uint8Array; store?: boolean }[] = [];
        for (const meta of added) {
          const rec = getAsset(meta.id);
          if (rec) add.push({ name: entryName(meta), data: new Uint8Array(await rec.blob.arrayBuffer()), store: meta.kind !== 'font' });
          if (rec?.thumbBlob && meta.kind === 'image') add.push({ name: thumbEntryName(meta.id), data: new Uint8Array(await rec.thumbBlob.arrayBuffer()), store: true });
        }
        const adding = new Set(add.map((a) => a.name));
        const keep = file.entries.map((e) => e.name).filter((n) => n !== 'project.json' && !adding.has(n));
        const json = strToU8(projectJsonText(project, jsonExtras(file.json)));
        const r = await native!.projectSaveDelta({ path: file.path, json, add, keep, expect: file.stat });
        if (r.ok) return;
        console.warn(`Rewriting all of ${file.path}: ${r.reason}`);
      } catch (e) {
        console.warn(`Rewriting all of ${file.path}`, e);
      }
    }
    const whole = file.whole ?? readProjectFile((await native!.readFile(file.path)).data);
    await writeToPath(file.path, await rewriteProjectFile(whole, project, added));
  });
  onDisk.delete(file.path);
}

/** The same file with a new project.json and any added assets. Everything else in it stays as it was. */
export async function rewriteProjectFile(file: ProjectFile, project: Project, added: AssetMeta[]): Promise<Uint8Array> {
  const files: Zippable = {};
  for (const [name, bytes] of Object.entries(file.entries)) {
    if (name !== 'project.json') files[name] = [bytes, { level: name.startsWith('assets/') && !FONT_FILE.test(name) ? 0 : 6 }];
  }
  files['project.json'] = [strToU8(projectJsonText(project, jsonExtras(file.json))), { level: 6 }];
  for (const meta of added) {
    const rec = getAsset(meta.id);
    if (rec) files[`assets/${meta.id}.${extFor(meta)}`] = [new Uint8Array(await rec.blob.arrayBuffer()), { level: meta.kind === 'font' ? 6 : 0 }];
    if (rec?.thumbBlob && meta.kind === 'image') files[thumbEntryName(meta.id)] = [new Uint8Array(await rec.thumbBlob.arrayBuffer()), { level: 0 }];
  }
  return zipSync(files);
}

export async function registerMeta(meta: AssetMeta, blob: Blob) {
  if (meta.kind === 'font') await registerFont(blob, meta.name, meta.id, meta.family);
  // Bytes and meta only: the preview is decoded when a row near the view needs it (assets.ts).
  else await registerImage(blob, meta.name, meta.id, { meta });
}

/** After the assets are registered: the project goes into the editor, and a brand it carries is installed. */
async function showOpened(o: { project: Project; path: string | null; comments: CanvasComment[]; changes: ChangeEntry[]; missing: string[]; brandJson?: Uint8Array; fontBytes: (id: string) => Uint8Array | undefined }) {
  const { project } = o;
  const { toast } = useStore.getState();
  useStore.getState().replaceProject(project, o.path, o.comments, o.changes);
  requestFit();
  if (project.brandId && o.brandJson && !brandById(project.brandId)) {
    try {
      const brand: Brand = JSON.parse(strFromU8(o.brandJson));
      const files = new Set(brand.fonts.flatMap((f) => f.files ?? []));
      const fonts = allAssetMetas(project)
        .filter((m) => m.kind === 'font' && files.has(m.name) && o.fontBytes(m.id))
        .map((m) => ({ file: m.name, data: o.fontBytes(m.id)! }));
      await installBrandFromProject(brand, fonts);
    } catch (e) {
      console.warn('Could not install the project brand', e);
    }
  }
  if (o.missing.length) toast(`${o.missing.length} asset(s) couldn't be loaded: ${o.missing.slice(0, 3).join(', ')}`, 'error');
}

/**
 * Opens a project file in the desktop app without reading it whole: project.json and the entry list
 * first, then the assets in batches (each registered as it arrives). A file the zip store refuses is
 * read whole instead (loadProjectBytes). Returns whether it opened. Throws only if the file can't be
 * read at all.
 */
export async function loadProjectFromPath(path: string): Promise<boolean> {
  if (!native) throw new Error('Opening a project file needs the desktop app');
  let idx: Awaited<ReturnType<NonNullable<typeof native>['projectOpenIndexed']>>;
  try {
    idx = await native.projectOpenIndexed(path);
  } catch (e) {
    console.warn(`Reading all of ${path}`, e);
    onDisk.delete(path);
    return loadProjectBytes((await native.readFile(path)).data, path);
  }
  const { toast } = useStore.getState();
  let project: Project;
  let comments: CanvasComment[];
  let changes: ChangeEntry[];
  try {
    const parsed = parseProjectJson(idx.json);
    project = parsed.project;
    comments = readComments(parsed.json.comments, project);
    changes = readChanges(parsed.json.changes);
  } catch (e) {
    toast(`Couldn't open project: ${(e as Error).message}`, 'error');
    return false;
  }
  // Entry names by asset id (a reader takes the id before the first dot, so the last one wins).
  const nameOf = new Map<string, string>();
  for (const e of idx.entries) {
    const id = entryAssetId(e.name);
    if (id) nameOf.set(id, e.name);
  }
  const metaOf = new Map<string, AssetMeta>();
  const missing: string[] = [];
  for (const meta of allAssetMetas(project)) {
    const name = nameOf.get(meta.id);
    if (name) metaOf.set(name, meta);
    else missing.push(meta.name);
  }
  const fonts = new Map<string, Uint8Array>();
  const registered = new Set<string>();
  // Stored thumbnails of the project's photos, read with the assets (about 12 KB each).
  const thumbNames = new Map<string, string>();
  const imageIds = new Set([...metaOf.values()].filter((m) => m.kind === 'image').map((m) => m.id));
  for (const e of idx.entries) {
    const id = entryThumbId(e.name);
    if (id && imageIds.has(id)) thumbNames.set(e.name, id);
  }
  const thumbBytes = new Map<string, Uint8Array>();
  await loadAssetsBytes(
    path,
    [...metaOf.keys(), ...thumbNames.keys()],
    async (name, bytes) => {
      const tid = thumbNames.get(name);
      if (tid) return void thumbBytes.set(tid, bytes);
      const meta = metaOf.get(name)!;
      try {
        await registerMeta(meta, new Blob([bytes as BlobPart], { type: meta.mime }));
        registered.add(meta.id);
        if (meta.kind === 'font') fonts.set(meta.id, bytes);
      } catch {
        missing.push(meta.name);
      }
    },
    // A thumbnail that can't be read is only made again later; an asset is reported missing.
    (name) => void (thumbNames.has(name) || missing.push(metaOf.get(name)?.name ?? name)),
  );
  const thumbsRead = new Set<string>();
  for (const [id, bytes] of thumbBytes) {
    if (!registered.has(id)) continue;
    setStoredThumb(id, new Blob([bytes as BlobPart], { type: 'image/jpeg' }));
    thumbsRead.add(id);
  }
  let brandJson: Uint8Array | undefined;
  if (project.brandId && !brandById(project.brandId) && idx.entries.some((e) => e.name === 'brand.json')) {
    brandJson = await loadAssetBytes(path, 'brand.json').catch(() => undefined);
  }
  // What the file holds, tied to the blobs just registered: the next save sends only what changes.
  onDisk.set(
    path,
    recordFrom(
      idx.entries,
      idx.stat,
      (id) => (registered.has(id) ? getAsset(id)?.blob : undefined),
      (id) => (thumbsRead.has(id) ? getAsset(id)?.thumbBlob : undefined),
    ),
  );
  await showOpened({ project, path, comments, changes, missing, brandJson, fontBytes: (id) => fonts.get(id) });
  return true;
}

/** Returns whether it opened. Tabs share one asset registry, so the desktop app keeps what's loaded. */
export async function loadProjectBytes(data: Uint8Array, path: string | null): Promise<boolean> {
  const { toast } = useStore.getState();
  let entries: Record<string, Uint8Array>;
  let project: Project;
  let comments: CanvasComment[];
  let changes: ChangeEntry[];
  try {
    entries = unzipSync(data);
    const raw = entries['project.json'];
    if (!raw) throw new Error('missing project.json');
    const parsed = parseProjectJson(raw);
    const json = parsed.json;
    project = parsed.project;
    comments = readComments(json.comments, project);
    changes = readChanges(json.changes);
  } catch (e) {
    toast(`Couldn't open project: ${(e as Error).message}`, 'error');
    return false;
  }
  const byId = new Map<string, Uint8Array>();
  const thumbs = new Map<string, Uint8Array>();
  for (const [name, bytes] of Object.entries(entries)) {
    const m = name.match(/^assets\/([^.]+)\./);
    if (m) byId.set(m[1], bytes);
    const tid = entryThumbId(name);
    if (tid) thumbs.set(tid, bytes);
  }
  if (!isElectron) clearAssets();
  const missing: string[] = [];
  for (const meta of allAssetMetas(project)) {
    const bytes = byId.get(meta.id);
    if (!bytes) {
      missing.push(meta.name);
      continue;
    }
    try {
      await registerMeta(meta, new Blob([bytes as BlobPart], { type: meta.mime }));
      const thumb = meta.kind === 'image' ? thumbs.get(meta.id) : undefined;
      if (thumb) setStoredThumb(meta.id, new Blob([thumb as BlobPart], { type: 'image/jpeg' }));
    } catch {
      missing.push(meta.name);
    }
  }
  await showOpened({ project, path, comments, changes, missing, brandJson: entries['brand.json'], fontBytes: (id) => byId.get(id) });
  return true;
}

// ---------- save / open / new ----------

/** Saves the open project to `path` for Claude: into its own file like autosave, else as a new file. */
export async function saveProjectTo(path: string): Promise<void> {
  const s = useStore.getState();
  if (isElectron && s.filePath === path) {
    s.set({ dirty: true });
    if (!(await flushSave())) throw new Error(`Couldn't save ${path}.`);
    return;
  }
  await writeProjectFile(path, s, s.filePath ?? path);
  const now = useStore.getState();
  s.set({ filePath: path, dirty: now.project !== s.project || now.comments !== s.comments });
}

export async function saveProject(saveAs = false): Promise<boolean> {
  const s = useStore.getState();
  // The desktop app's ⌘S: the same save autosave makes (safety copy first, quick save when it can).
  if (isElectron && s.filePath && !saveAs) {
    if (timer) clearTimeout(timer);
    timer = null;
    if (saving) await saving;
    saving = writeProject().finally(() => (saving = null));
    const ok = await saving;
    if (ok) s.toast('Saved', 'success');
    return ok;
  }
  try {
    const suggestedName = `${safeFileName(projectName(s.project))}.spread`;
    let path: string | null;
    if (native) {
      // Save As: the new file is built from the current one when it can be (only changes cross over).
      path = await native.pickSavePath({ defaultPath: suggestedName, filters: [{ name: 'SPREAD', extensions: ['spread'] }] });
      if (!path) return false;
      await writeProjectFile(path, s, s.filePath ?? path);
    } else {
      path = await saveBytes({ suggestedName, data: await serializeProject(), mime: 'application/zip', ext: 'spread' });
      if (!path) return false;
    }
    const now = useStore.getState();
    useStore.setState({ filePath: isElectron ? path : null, dirty: now.project === s.project && now.comments === s.comments ? false : now.dirty });
    s.toast('Saved', 'success');
    return true;
  } catch (e) {
    s.toast(`Save failed: ${(e as Error).message}`, 'error');
    return false;
  }
}

function confirmDiscard() {
  const s = useStore.getState();
  return !s.dirty || projectIsEmpty(s.project) || window.confirm('Discard unsaved changes to the current project?');
}

export async function openProject() {
  if (!isElectron && !confirmDiscard()) return;
  try {
    const f = await openProjectFile();
    if (f?.path && isElectron) await openInTab(f.path);
    else if (f) await loadProjectBytes(f.data, f.path);
  } catch (e) {
    useStore.getState().toast(`Couldn't open: ${(e as Error).message}`, 'error');
  }
}

export async function newProject() {
  if (isElectron) return void (await newProjectOfKind('carousel'));
  if (!confirmDiscard()) return;
  clearAssets();
  useStore.getState().replaceProject(makeProject());
  await clearAutosave();
  requestFit();
}

// ---------- autosave ----------

const persisted = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;

let saving: Promise<boolean> | null = null;
const backedUp = new Set<string>();
/** How long the last write to a file took (serialise + write), in ms. */
let lastSaveMs = 0;

/**
 * How long autosave waits after a change: ten times the last save, between 2 and 30 s, so a big
 * file isn't rewritten back to back while the user works. Tab switches, Home and close save at once.
 */
export const autosaveDelay = () => Math.min(30_000, Math.max(2_000, lastSaveMs * 10));

async function writeProject(): Promise<boolean> {
  const state = useStore.getState();
  const { project, comments, filePath } = state;
  if (!filePath) return false;
  const started = performance.now();
  try {
    // A safety copy from before this session's first change, since saving is automatic.
    if (!backedUp.has(filePath)) {
      backedUp.add(filePath);
      await native?.projectBackup(filePath).catch(() => {});
    }
    // Only what changed crosses over when it can; the whole file otherwise (writeProjectFile).
    await writeProjectFile(filePath, state);
    // Pacing (autosaveDelay) follows what the save really cost, whichever way it went.
    lastSaveMs = performance.now() - started;
    const now = useStore.getState();
    if (now.filePath === filePath && now.project === project && now.comments === comments) useStore.setState({ dirty: false });
    return true;
  } catch (e) {
    useStore.getState().toast(`Couldn't save: ${(e as Error).message}`, 'error');
    return false;
  }
}

/** Writes the open project to its file now, waiting for any save already running. */
export async function flushSave(): Promise<boolean> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (saving) await saving;
  if (!useStore.getState().dirty || !useStore.getState().filePath) return true;
  saving = writeProject().finally(() => (saving = null));
  return saving;
}

async function persistNow() {
  const { project, comments, changes, filePath, dirty } = useStore.getState();
  try {
    await set(DOC_KEY, { project, comments, changes, filePath, dirty });
    const metas = allAssetMetas(project);
    const live = new Set(metas.map((m) => m.id));
    for (const meta of metas) {
      if (persisted.has(meta.id)) continue;
      const rec = getAsset(meta.id);
      if (!rec) continue;
      await set(ASSET_PREFIX + meta.id, { meta, blob: rec.blob });
      persisted.add(meta.id);
    }
    for (const id of [...persisted]) {
      if (!live.has(id)) {
        await del(ASSET_PREFIX + id);
        persisted.delete(id);
      }
    }
  } catch (e) {
    console.warn('Autosave failed', e);
  }
}

export function startAutosave() {
  if (started) return;
  started = true;
  useStore.subscribe((s, prev) => {
    if (s.dirty !== prev.dirty) setDirtyFlag(s.dirty);
    if (isElectron) {
      if (!s.filePath || s.filePath !== prev.filePath) return;
      if (s.dirty && (s.project !== prev.project || s.comments !== prev.comments)) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => void flushSave().then((ok) => ok && noteSaved()), autosaveDelay());
      }
      return;
    }
    if (s.project !== prev.project || s.comments !== prev.comments || s.filePath !== prev.filePath || s.dirty !== prev.dirty) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(persistNow, 1500);
    }
  });
  setDirtyFlag(useStore.getState().dirty);
  native?.onOpenPath((p) => {
    // A double-clicked .spreadbrand installs the brand; anything else is a project.
    if (isBrandFile(p)) void importBrandFile(p).catch((e) => useStore.getState().toast((e as Error).message, 'error'));
    else void openInTab(p);
  });
  native?.onFlushClose(() => void flushSave().then((ok) => native!.flushed(ok)));
  native?.onUpdateReady?.((info) => showUpdateReady(info.version));
}

let readyToast: string | null = null;

/**
 * A downloaded update: stays on screen until Restart now or the close button, so it isn't missed.
 * Closing it is fine: it installs the next time Spread quits either way.
 */
export function showUpdateReady(version: string) {
  const s = useStore.getState();
  if (readyToast && s.toasts.some((t) => t.id === readyToast)) s.dismissToast(readyToast);
  readyToast = s.toast(`Spread ${version} is downloaded. Restart to update now, or it installs the next time you quit.`, 'success', {
    sticky: true,
    action: { label: 'Restart now', run: () => void flushSave().then((ok) => { if (ok) void native?.updateInstall?.(); }) },
  });
}

export async function restoreAutosave(): Promise<boolean> {
  try {
    const all = (await keys()).map(String);
    for (const k of all) if (k.startsWith(ASSET_PREFIX)) persisted.add(k.slice(ASSET_PREFIX.length));
    const saved = (await get(DOC_KEY)) as { project?: Project; doc?: Doc; comments?: CanvasComment[]; changes?: ChangeEntry[]; filePath: string | null; dirty?: boolean } | undefined;
    if (!saved || !(saved.project || saved.doc)) return false;
    const project = migrateProject(saved.project ?? saved.doc);
    if (projectIsEmpty(project)) return false;
    clearAssets();
    for (const meta of allAssetMetas(project)) {
      const rec = (await get(ASSET_PREFIX + meta.id)) as { meta: AssetMeta; blob: Blob } | undefined;
      if (!rec) continue;
      try {
        await registerMeta(meta, rec.blob);
      } catch (e) {
        console.warn('Could not restore asset', meta.name, e);
      }
    }
    useStore.getState().replaceProject(project, saved.filePath ?? null, readComments(saved.comments, project), readChanges(saved.changes));
    useStore.setState({ dirty: saved.dirty ?? saved.filePath == null });
    requestFit();
    return true;
  } catch (e) {
    console.warn('Restore failed', e);
    return false;
  }
}

export async function clearAutosave() {
  try {
    const all = (await keys()).map(String);
    await Promise.all(all.filter((k) => k === DOC_KEY || k.startsWith(ASSET_PREFIX)).map((k) => del(k)));
    persisted.clear();
  } catch {
    // IndexedDB unavailable
  }
}

// ---------- storage: what the file holds, and what it uses ----------

/** What one board refers to, cached per board object (an untouched board keeps its object). */
interface BoardRefs {
  /** Every short string in the board's design: any of them may name an asset. */
  tokens: Set<string>;
  /** Font families its text is set in. */
  families: Set<string>;
}
const refsCache = new WeakMap<Doc, BoardRefs>();
/** Keys whose strings never name an asset: layer and slide ids, and the board's own copy of the table. */
const SKIP_KEYS = new Set(['id', 'cloneOf', 'assets', 'assetOrder']);

function boardRefs(b: Doc): BoardRefs {
  const hit = refsCache.get(b);
  if (hit) return hit;
  const tokens = new Set<string>();
  const families = new Set<string>();
  // Image layers, repeat rows, the overlay and anything added later all hold asset ids as plain
  // strings, so every string in the design is a candidate: a reference this misses can't exist.
  const visit = (v: unknown, key: string) => {
    if (typeof v === 'string') {
      if (v.length >= 4 && v.length <= 64 && !/\s/.test(v)) tokens.add(v);
      if (key === 'fontFamily') families.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) visit(x, key);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) if (!SKIP_KEYS.has(k)) visit(x, k);
    }
  };
  for (const [k, v] of Object.entries(b)) if (!SKIP_KEYS.has(k)) visit(v, k);
  const refs = { tokens, families };
  refsCache.set(b, refs);
  return refs;
}

/** The family an uploaded font is drawn under (the same test row copy uses to decide which fonts travel). */
const fontFamilyOf = (m: AssetMeta) => m.family ?? m.name.replace(/\.[^.]+$/, '');

/** Every asset in any board's table, once. */
export function projectAssets(p: Project): Map<string, AssetMeta> {
  const m = new Map<string, AssetMeta>();
  for (const b of p.boards) for (const a of Object.values(b.assets)) if (!m.has(a.id)) m.set(a.id, a);
  return m;
}

/** The assets one board uses: photos and the overlay by id, uploaded fonts by the families its text is set in. */
function usedBy(b: Doc, all: Map<string, AssetMeta>): Set<string> {
  const { tokens, families } = boardRefs(b);
  const out = new Set<string>();
  for (const [id, m] of all) if (tokens.has(id) || (m.kind === 'font' && families.has(fontFamilyOf(m)))) out.add(id);
  return out;
}

/** Uploaded fonts the project's text styles are set in: used even before a layer follows the style. */
function styleFonts(p: Project, all: Map<string, AssetMeta>): string[] {
  const fams = new Set((p.textStyles ?? []).map((t) => t.fontFamily));
  return [...all.values()].filter((m) => m.kind === 'font' && fams.has(fontFamilyOf(m))).map((m) => m.id);
}

/**
 * The asset ids any board uses: image layers at any depth, repeat rows, each board's overlay (any
 * string in a board's design that equals an asset id counts), and uploaded fonts that a text layer
 * or a text style is set in. Finished rows count like any other. `also`: ids used outside the
 * project, e.g. layers on the clipboard.
 */
export function usedAssetIds(p: Project, also: Iterable<string> = []): Set<string> {
  const all = projectAssets(p);
  const used = new Set<string>([...[...also].filter((id) => all.has(id)), ...styleFonts(p, all)]);
  for (const b of p.boards) for (const id of usedBy(b, all)) used.add(id);
  return used;
}

export interface StorageReport {
  /** Bytes of the whole file, roughly: every asset plus project.json. */
  total: number;
  usedPhotos: { count: number; bytes: number };
  unusedPhotos: { count: number; bytes: number };
  fonts: { count: number; bytes: number };
  /** project.json and everything else that isn't a photo or a font. */
  other: number;
  /** Unused photos, tray order first. Their files are what a cleanup removes. */
  unused: AssetMeta[];
  used: Set<string>;
  /** Bytes per asset id (0 when its file isn't loaded). */
  sizes: Map<string, number>;
  /** Bytes of the assets each row uses, largest first. A photo on two rows counts on both. */
  boards: { id: string; name: string; letter: string; bytes: number; photos: number }[];
  /** Assets in the table whose file is missing. */
  missing: number;
}

const rowLetter = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : rowLetter(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));

/**
 * What a project's file holds and what it uses. `sizeOf` gives an asset's bytes (the registry blob
 * by default); `jsonBytes` the size of project.json when the caller already knows it.
 */
export function storageReport(
  p: Project,
  opts: { sizeOf?: (id: string) => number | undefined; also?: Iterable<string>; jsonBytes?: number } = {},
): StorageReport {
  const sizeOf = opts.sizeOf ?? ((id: string) => getAsset(id)?.blob.size);
  const all = projectAssets(p);
  const sizes = new Map<string, number>();
  let missing = 0;
  for (const id of all.keys()) {
    const n = sizeOf(id);
    if (n === undefined) missing++;
    sizes.set(id, n ?? 0);
  }
  const used = new Set<string>([...[...(opts.also ?? [])].filter((id) => all.has(id)), ...styleFonts(p, all)]);
  const boards = p.boards.map((b, i) => {
    const mine = usedBy(b, all);
    let bytes = 0;
    let photos = 0;
    for (const id of mine) {
      used.add(id);
      bytes += sizes.get(id) ?? 0;
      if (all.get(id)!.kind === 'image') photos++;
    }
    return { id: b.id, name: b.name, letter: rowLetter(i), bytes, photos };
  });
  const usedPhotos = { count: 0, bytes: 0 };
  const unusedPhotos = { count: 0, bytes: 0 };
  const fonts = { count: 0, bytes: 0 };
  const unusedIds: string[] = [];
  for (const [id, m] of all) {
    const n = sizes.get(id) ?? 0;
    if (m.kind === 'font') {
      fonts.count++;
      fonts.bytes += n;
    } else if (used.has(id)) {
      usedPhotos.count++;
      usedPhotos.bytes += n;
    } else {
      unusedPhotos.count++;
      unusedPhotos.bytes += n;
      unusedIds.push(id);
    }
  }
  // Tray order first, then anything kept out of the tray.
  const active = p.boards.find((b) => b.id === p.activeBoardId) ?? p.boards[0];
  const rank = new Map((active?.assetOrder ?? []).map((id, i) => [id, i]));
  unusedIds.sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
  const other = opts.jsonBytes ?? projectJsonText(p).length;
  return {
    total: usedPhotos.bytes + unusedPhotos.bytes + fonts.bytes + other,
    usedPhotos,
    unusedPhotos,
    fonts,
    other,
    unused: unusedIds.map((id) => all.get(id)!),
    used,
    sizes,
    boards: boards.sort((a, b) => b.bytes - a.bytes),
    missing,
  };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Takes photos nothing uses out of every board's tray and table, as one undo step, and says so with
 * an Undo button. Ids something uses (checked again now) stay. Their files are kept in memory while
 * an undo step can bring them back (see `retireAssets` in store.ts).
 */
export function removeUnusedPhotos(ids: string[], also: Iterable<string> = []): { count: number; bytes: number } {
  const s = useStore.getState();
  const used = usedAssetIds(s.project, also);
  const all = projectAssets(s.project);
  const doomed = ids.filter((id) => all.get(id)?.kind === 'image' && !used.has(id));
  if (!doomed.length) return { count: 0, bytes: 0 };
  const bytes = doomed.reduce((t, id) => t + (getAsset(id)?.blob.size ?? 0), 0);
  s.forgetAssets(doomed);
  const after = useStore.getState().project;
  const label = `Removed ${doomed.length} unused photo${doomed.length === 1 ? '' : 's'}${bytes ? ` · ${formatBytes(bytes)}` : ''}`;
  s.toast(label, 'success', {
    action: {
      label: 'Undo',
      run: () => {
        const now = useStore.getState();
        // Nothing has happened since: step back. Otherwise put the photos back without undoing later work.
        if (now.project === after) now.undo();
        else now.addAssets(doomed.map((id) => all.get(id)!).filter((m) => getAsset(m.id)));
      },
    },
  });
  return { count: doomed.length, bytes };
}
