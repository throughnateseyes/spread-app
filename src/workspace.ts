import { unzipSync } from 'fflate';
import { produce } from 'immer';
import { create } from 'zustand';
import { extFor, getAsset, removeAsset } from './assets';
import { clipAssetIds } from './clipboard';
import { renderSlidesBase64 } from './exporter';
import { brandById, defaultBrandFor, ensureBrandFonts, loadBrands, setProjectBrand, useBrands } from './brand';
import { createFromTemplate, useLibrary } from './library';
import { createEmailBoard } from './email/boards';
import { homeDir, native, writeToPath, type ProjectIndex, type ProjectRecord } from './platform';
import {
  clearAutosave,
  closedAssetBytes,
  closedAssetSize,
  flushSave,
  loadAssetBytes,
  loadProjectFromPath,
  moveFileRecord,
  openClosedProject,
  parseProjectJson,
  registerMeta,
  projectAssets,
  restoreAutosave,
  safeFileName,
  saveClosedProject,
  serializeProjectData,
  writeProjectFile,
} from './project';
import { assetsListedIn, setHeldElsewhere, sweepRetiredAssets, userDoneTyping, useStore } from './store';
import { cloneBoard, collectAssetIds, deepClone, makeDoc, makeDocumentBoard, makeEmailBoard, makeProject, uid, walk } from './tree';
import { adoptTokens, carriedBy, type CarriedTokens } from './tokens';
import type { AssetMeta, BoardKind, Doc, Project } from './types';

// The desktop app's projects: the Home list, its folders, and the open tabs. Every project is a
// .spread file. Tabs share this one window: switching parks the open project's state (its undo
// history and view too) and puts the other one's back, so switching is instant and nothing is lost.
// Folders only exist in the index; a project's file never moves.

export const fileName = (path: string) => path.split(/[\\/]/).pop()!.replace(/\.spread$/i, '');

const KIND_LABEL: Record<BoardKind, string> = { carousel: 'Social', email: 'Email', document: 'Pages' };
export const kindLabel = (k?: BoardKind) => (k ? KIND_LABEL[k] : 'Project');

interface Workspace {
  ready: boolean;
  /** A project is taking a moment to read from disk. */
  loading: boolean;
  folders: ProjectIndex['folders'];
  projects: ProjectRecord[];
  hidden: string[];
  /** Open tabs, as file paths, in strip order. */
  tabs: string[];
  /** The tab whose project is loaded in the editor. */
  active: string | null;
  /** In-app Claudes working outside their own project: chat's project → the project it moved to. Not saved. */
  claude: Record<string, string>;
}

export const useWorkspace = create<Workspace>(() => ({ ready: false, loading: false, folders: [], projects: [], hidden: [], tabs: [], active: null, claude: {} }));

const PARKED = ['project', 'doc', 'past', 'future', 'lastKey', 'lastKeyAt', 'editLog', 'selection', 'traySelection', 'view', 'comments', 'changes', 'filePath', 'dirty'] as const;
type Parked = Pick<ReturnType<typeof useStore.getState>, (typeof PARKED)[number]>;
const parked = new Map<string, Parked>();

/** Every state a parked tab can come back to: its project and its undo and redo. */
const parkedStates = () => [...parked.values()].flatMap((p) => [p.project, ...p.past, ...p.future]);
// A photo taken out of the open project keeps its file while another tab, or that tab's history, lists it.
setHeldElsewhere(() => ({ projects: parkedStates(), ids: clipAssetIds() }));

/** Old path → new, so a Claude started before a rename still finds its project. */
const renamed = new Map<string, string>();
let swapping = false;

/** Tab changes run one at a time, so a quick double switch can't interleave. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

// ---------- the index on disk ----------

let writeTimer: ReturnType<typeof setTimeout> | null = null;
function writeIndex() {
  const w = useWorkspace.getState();
  return native?.projectsWrite({ version: 1, folders: w.folders, projects: w.projects, hidden: w.hidden, tabs: w.tabs, activeTab: w.active, home: useStore.getState().homeOpen });
}

function persist() {
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = null;
    void writeIndex();
  }, 300);
}

function setWorkspace(patch: Partial<Workspace>) {
  useWorkspace.setState(patch);
  persist();
}

function patchRecord(path: string, patch: Partial<ProjectRecord>) {
  const { projects } = useWorkspace.getState();
  const known = projects.some((p) => p.path === path);
  setWorkspace({
    projects: known ? projects.map((p) => (p.path === path ? { ...p, ...patch } : p)) : [{ id: uid().slice(0, 8), path, folderId: null, openedAt: 0, ...patch }, ...projects],
    hidden: useWorkspace.getState().hidden.filter((h) => h !== path),
  });
}

function describe(p: Project) {
  const counts = new Map<BoardKind, number>();
  for (const b of p.boards) counts.set(b.kind, (counts.get(b.kind) ?? 0) + 1);
  // `empty` feeds Home's Empty filter: no layers on any board.
  return { kinds: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k), boards: p.boards.length, empty: p.boards.every((b) => !b.nodes.length) };
}

// ---------- the project's own name ----------
// Project.name is what Claude's context and the export folders call the project. It follows the
// file: set when a project is made, and again on a rename. It's metadata, so it changes without an
// undo step, and the undo history is renamed too (undo never brings an old name back).

/** A name nobody chose: the default a new project or board starts with. */
const DEFAULT_NAME = /^untitled\b/i;

/** Files renamed or copied while closed this session: their Project.name catches up when they open. */
const renamedClosed = new Set<string>();

const withName = (name: string) => (p: Project) => (p.name === name ? p : { ...p, name });

/** Sets the open project's name from its file (no undo step; it saves with the next autosave). */
function syncOpenName(path: string) {
  const s = useStore.getState();
  const name = fileName(path);
  if (s.filePath !== path || s.project.name === name) return;
  const rename = withName(name);
  useStore.setState({ project: rename(s.project), past: s.past.map(rename), future: s.future.map(rename), dirty: true });
}

/** After a project loads: an "Untitled…" name, or one from before a rename, takes the file's name. */
function catchUpName(path: string) {
  const { project } = useStore.getState();
  if (project.name !== fileName(path) && (renamedClosed.has(path) || DEFAULT_NAME.test(project.name ?? ''))) syncOpenName(path);
  renamedClosed.delete(path);
}

// ---------- thumbnails ----------

let thumbAt = 0;

/** Renders the active board's first slide for the Home card. */
async function captureThumb() {
  const s = useStore.getState();
  const path = s.filePath;
  if (!native || !path || (!s.doc.nodes.length && !s.doc.assetOrder.length)) return;
  thumbAt = Date.now();
  try {
    const [shot] = await renderSlidesBase64([0], Math.min(1, 720 / s.doc.slideWidth, 2400 / s.doc.slideHeight));
    await native.projectThumb({ path, data: Uint8Array.from(atob(shot.base64), (c) => c.charCodeAt(0)) });
    patchRecord(path, { thumbV: Date.now(), updatedAt: Date.now() });
  } catch (e) {
    console.warn('Could not render the thumbnail', e);
  }
}

/** After an autosave: refresh the card's details, and its picture every so often. */
export function noteSaved() {
  const s = useStore.getState();
  if (!s.filePath) return;
  patchRecord(s.filePath, { ...describe(s.project), updatedAt: Date.now() });
  if (Date.now() - thumbAt > 15_000) thumbSoon();
}

let thumbTimer: ReturnType<typeof setTimeout> | null = null;
/** Takes the card's picture once the user pauses: rendering a slide can cost a frame or two. */
function thumbSoon() {
  if (thumbTimer) return;
  const path = useStore.getState().filePath;
  const wait = () => {
    thumbTimer = null;
    const s = useStore.getState();
    // Another project is open now, or closing took the picture already.
    if (s.filePath !== path || Date.now() - thumbAt <= 15_000) return;
    if (s.editingTextId || s.croppingId) thumbTimer = setTimeout(wait, 2000);
    else void captureThumb();
  };
  thumbTimer = setTimeout(wait, 0);
}

/** Paths being read right now, so overlapping refreshes don't read a file twice. */
const reading = new Set<string>();

/** A file's project.json, and one asset on request, for its Home card. */
async function readForCard(path: string): Promise<{ json: Uint8Array; asset: (meta: AssetMeta) => Promise<Uint8Array> }> {
  const nameIn = (names: string[], meta: AssetMeta) => names.find((n) => n.startsWith(`assets/${meta.id}.`)) ?? `assets/${meta.id}.${extFor(meta)}`;
  try {
    const idx = await native!.projectOpenIndexed(path);
    const names = idx.entries.map((e) => e.name);
    return { json: idx.json, asset: (meta) => loadAssetBytes(path, nameIn(names, meta)) };
  } catch (e) {
    console.warn(`Reading all of ${path} for its card`, e);
    const { data } = await native!.readFile(path);
    const raw = unzipSync(data, { filter: (f) => f.name === 'project.json' })['project.json'];
    if (!raw) throw new Error('missing project.json');
    return {
      json: raw,
      asset: async (meta) => {
        const all = unzipSync(data, { filter: (f) => f.name.startsWith(`assets/${meta.id}.`) });
        const bytes = Object.values(all)[0];
        if (!bytes) throw new Error(`${meta.name} is not in the file`);
        return bytes;
      },
    };
  }
}

/**
 * Fills in cards for files that were never opened here, from the file itself. A file that already
 * has a card but no `empty` flag (an index from before it existed) only gets that flag, once: its
 * picture is left alone.
 */
async function backfill() {
  for (const p of [...useWorkspace.getState().projects]) {
    if (p.missing || !native || (p.kinds && p.empty !== undefined) || reading.has(p.path)) continue;
    reading.add(p.path);
    try {
      // project.json and the entry list only; then at most one photo. The file is never read whole,
      // unless the zip store refuses it (then it is read whole, as before).
      const file = await readForCard(p.path);
      const { project } = parseProjectJson(file.json);
      const patch: Partial<ProjectRecord> = p.kinds ? { empty: describe(project).empty } : describe(project);
      const board = project.boards.find((b) => b.id === project.activeBoardId) ?? project.boards[0];
      const meta = p.kinds ? undefined : board?.assetOrder.map((id) => board.assets[id]).find((m) => m?.kind === 'image');
      if (meta) {
        const bytes = await file.asset(meta);
        const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: meta.mime }), { resizeWidth: 720, resizeQuality: 'medium' });
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
        bitmap.close();
        const jpeg = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
        if (jpeg) {
          await native.projectThumb({ path: p.path, data: new Uint8Array(await jpeg.arrayBuffer()) });
          patch.thumbV = Date.now();
        }
      }
      patchRecord(p.path, patch);
    } catch (e) {
      console.warn('Could not read', p.path, e);
      patchRecord(p.path, p.kinds ? { empty: false } : { kinds: [], boards: 0, empty: false });
    } finally {
      reading.delete(p.path);
    }
  }
}

// ---------- tabs ----------

function park() {
  const s = useStore.getState();
  if (!s.filePath) return;
  parked.set(s.filePath, Object.fromEntries(PARKED.map((k) => [k, s[k]])) as Parked);
}

function fit() {
  requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));
}

const drafts = { commentDraft: null, openComment: null, editingTextId: null, croppingId: null, modal: null };

/** Loads a project into the editor: from its parked state, else from its file. */
async function bring(path: string): Promise<boolean> {
  const snap = parked.get(path);
  swapping = true;
  try {
    if (snap) {
      useStore.setState({ ...snap, ...drafts });
      parked.delete(path);
      return true;
    }
    const slow = setTimeout(() => useWorkspace.setState({ loading: true }), 150);
    try {
      return await loadProjectFromPath(path);
    } finally {
      clearTimeout(slow);
      useWorkspace.setState({ loading: false });
    }
  } catch (e) {
    useStore.getState().toast(`Couldn't open ${fileName(path)}: ${(e as Error).message}`, 'error');
    return false;
  } finally {
    swapping = false;
  }
}

function showEditor() {
  if (useStore.getState().homeOpen) useStore.setState({ homeOpen: false });
}

async function activate(path: string): Promise<boolean> {
  const w = useWorkspace.getState();
  if (w.active === path && useStore.getState().filePath === path) {
    showEditor();
    persist();
    return true;
  }
  await flushSave();
  if (useStore.getState().filePath) {
    if (Date.now() - thumbAt > 15_000 && useStore.getState().past.length) await captureThumb();
    park();
  }
  if (!(await bring(path))) {
    // Back to whatever was open.
    const back = useStore.getState().filePath;
    if (back) parked.delete(back);
    return false;
  }
  catchUpName(path);
  const { project } = useStore.getState();
  patchRecord(path, { ...describe(project), openedAt: Date.now() });
  setWorkspace({ active: path, tabs: w.tabs.includes(path) ? w.tabs : [...w.tabs, path] });
  showEditor();
  return true;
}

export const switchTo = (path: string) => serial(() => activate(path));
export const openInTab = switchTo;

/** Moves through the tabs: +1 next, -1 previous. */
export function cycleTab(by: number) {
  const { tabs, active } = useWorkspace.getState();
  if (tabs.length < 1) return;
  const i = tabs.indexOf(active ?? '');
  void switchTo(tabs[(i + by + tabs.length) % tabs.length]);
}

export function moveTab(path: string, to: number) {
  const tabs = useWorkspace.getState().tabs.filter((t) => t !== path);
  tabs.splice(to, 0, path);
  setWorkspace({ tabs });
}

function dropAssets(project: Project | undefined) {
  if (!project) return;
  const mine = new Set<string>();
  for (const b of project.boards) for (const id of Object.keys(b.assets)) mine.add(id);
  // Still needed: anything an open project, or a step of its undo history, lists.
  const s = useStore.getState();
  const open = parkedStates();
  if (s.filePath) open.push(s.project, ...s.past, ...s.future);
  const live = assetsListedIn(open, mine);
  for (const id of clipAssetIds()) live.add(id);
  for (const id of mine) if (!live.has(id)) removeAsset(id);
  // Photos the closed project had taken out but could still undo back: its history is gone now.
  sweepRetiredAssets();
}

function clearEditor() {
  swapping = true;
  useStore.getState().replaceProject(makeProject(), null);
  swapping = false;
}

export const closeTab = (path: string) =>
  serial(async () => {
    const w = useWorkspace.getState();
    const i = w.tabs.indexOf(path);
    if (i < 0) return;
    const tabs = w.tabs.filter((t) => t !== path);
    if (useStore.getState().filePath === path) {
      await flushSave();
      if (useStore.getState().past.length) await captureThumb();
      const closing = useStore.getState().project;
      const next = tabs[Math.min(i, tabs.length - 1)];
      const atHome = useStore.getState().homeOpen;
      if (next && !atHome) {
        await bring(next);
        setWorkspace({ tabs, active: next });
      } else {
        clearEditor();
        useStore.setState({ homeOpen: true });
        setWorkspace({ tabs, active: null });
      }
      dropAssets(closing);
    } else {
      const closing = parked.get(path)?.project;
      parked.delete(path);
      setWorkspace({ tabs });
      dropAssets(closing);
    }
  });

/** Shows Home. The open project stays loaded underneath. */
export const goHome = () =>
  serial(async () => {
    await flushSave();
    if (useStore.getState().filePath && Date.now() - thumbAt > 5_000 && useStore.getState().past.length) await captureThumb();
    useStore.setState({ homeOpen: true, ...drafts });
    persist();
    void refreshHome();
  });

/** Re-reads file dates and picks up files added to the default folder. */
export async function refreshHome() {
  if (!native) return;
  // A change still waiting to be written would otherwise come back from the old index.
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
    await writeIndex();
  }
  const idx = await native.projectsRead();
  const w = useWorkspace.getState();
  const mine = new Map(w.projects.map((p) => [p.path, p]));
  useWorkspace.setState({ projects: idx.projects.map((p) => ({ ...p, ...mine.get(p.path), updatedAt: p.updatedAt, missing: p.missing, thumbPath: p.thumbPath })) });
  void backfill();
}

// ---------- making projects ----------

const NEW_NAME: Record<BoardKind, string> = { carousel: 'Untitled social post', email: 'Untitled email', document: 'Untitled pages' };

// The blank row a new project starts on (an "Untitled social post" with no layers) is only a
// placeholder. Each new project's starter is remembered by path, and the first real row made in that
// project (the New board dialog, or Claude's create_board, create_email or create_from_template)
// takes it out, in the same undo step, as long as nobody has touched it.

interface Starter {
  boardId: string;
  /** What it looked like when it was made: any change to these means someone used it. */
  name: string;
  slides: number;
  size: string;
  background: Doc['background'];
  kind: BoardKind;
}
const starters = new Map<string, Starter>();
/** An email's height follows its content, so only its width counts. */
const starterSize = (b: Doc) => (b.autoHeight ? `${b.slideWidth}` : `${b.slideWidth}×${b.slideHeight}`);

function rememberStarter(path: string, b: Doc) {
  starters.set(path, { boardId: b.id, name: b.name, slides: b.slides.length, size: starterSize(b), background: b.background, kind: b.kind });
}

/** Still exactly as it was made: no layers, no design edit, same name and size, no note or verdict. */
function untouched(st: Starter, b: Doc) {
  const log = useStore.getState().editLog[b.id];
  return !b.nodes.length && !log && b.name === st.name && b.slides.length === st.slides && starterSize(b) === st.size && b.background === st.background && !b.note && !b.status && !b.finished;
}

/**
 * Makes a new project in its own tab and shows it. `board` is its first row (default: a blank
 * starter of `kind`). With `dialog` (the default) the New board dialog opens over the starter.
 * Returns the new file's path.
 */
export function newProjectOfKind(kind: BoardKind, opts: { name?: string; dialog?: boolean; board?: Doc } = {}): Promise<string | null> {
  return serial(async () => {
    if (!native) return null;
    const name = safeFileName(opts.name ?? NEW_NAME[kind]);
    const path = await native.projectFreePath({ name });
    await flushSave();
    if (useStore.getState().filePath) park();
    const board: Doc = opts.board ?? (kind === 'email' ? makeEmailBoard(name) : kind === 'document' ? makeDocumentBoard({ name }) : { ...makeDoc(), name });
    // The project's own name is the file's ("Untitled social post 2", not the board's).
    if (!useBrands.getState().loaded) await loadBrands();
    const brand = defaultBrandFor(board.kind);
    const project: Project = { ...makeProject(board), name: fileName(path), ...(brand ? { brandId: brand.id } : {}) };
    swapping = true;
    useStore.getState().replaceProject(project, path);
    // Its fonts are in the project before anything is typed in them.
    if (brand) await ensureBrandFonts(brand);
    useStore.setState({ dirty: true });
    swapping = false;
    await flushSave();
    patchRecord(path, { ...describe(useStore.getState().project), openedAt: Date.now(), updatedAt: Date.now() });
    setWorkspace({ tabs: [...useWorkspace.getState().tabs, path], active: path });
    showEditor();
    fit();
    if (!opts.board) rememberStarter(path, board);
    if (opts.dialog !== false) useStore.setState({ modal: 'new-board' });
    return path;
  });
}

/**
 * A real row was just made in the open project: its blank starter goes, folded into the same undo
 * step as the row that replaced it. Left alone if anyone drew on it, renamed it or noted it.
 */
export function consumeStarter(): string | null {
  const s = useStore.getState();
  const path = s.filePath;
  const st = path ? starters.get(path) : undefined;
  if (!path || !st) return null;
  const blank = s.project.boards.find((b) => b.id === st.boardId);
  if (!blank) {
    starters.delete(path);
    return null;
  }
  // Not yet: the starter is still the only row (a create that failed, say).
  if (s.project.boards.length < 2) return null;
  starters.delete(path);
  if (!untouched(st, blank)) return null;
  const made = s.project;
  s.deleteBoard(blank.id);
  const after = useStore.getState();
  if (after.project === made) return null;
  if (after.past[after.past.length - 1] === made) useStore.setState({ past: after.past.slice(0, -1) });
  // An email made in a project that started for posts takes the emails' brand, if the brand it has
  // is only there because new posts start with it.
  const now = after.doc.kind;
  if (now !== st.kind && after.project.brandId && after.project.brandId === defaultBrandFor(st.kind)?.id) {
    const brand = defaultBrandFor(now);
    const past = useStore.getState().past;
    useStore.getState().changeProject((p) => {
      p.brandId = brand?.id ?? null;
    });
    useStore.setState({ past });
    if (brand) void ensureBrandFonts(brand);
  }
  return blank.name;
}

/**
 * A new project whose first row is made by `build` (which adds it to the open project), with the
 * blank starter taken out and no undo history: the project starts as that row.
 */
async function newProjectWith(kind: BoardKind, name: string | undefined, build: () => Promise<unknown> | unknown): Promise<string | null> {
  const path = await newProjectOfKind(kind, { name, dialog: false });
  if (!path || useStore.getState().filePath !== path) return null;
  try {
    await build();
  } catch (e) {
    useStore.getState().toast((e as Error).message, 'error');
    return path;
  }
  consumeStarter();
  useStore.setState({ past: [], future: [] });
  fit();
  return path;
}

/** Home's size tiles: a new project of one built-in format, opened, with no dialog. */
export function newProjectFromPreset(preset: { kind: 'carousel'; w: number; h: number; label: string } | { kind: 'document'; w: number; h: number; label: string; units: 'pt' | 'px' } | { kind: 'email'; templateId: string }) {
  if (preset.kind === 'email') return newProjectWith('email', undefined, () => createEmailBoard(preset.templateId));
  if (preset.kind === 'document') return newProjectOfKind('document', { dialog: false, board: makeDocumentBoard({ name: preset.label, w: preset.w, h: preset.h, units: preset.units, pages: 1 }) });
  const b = makeDoc();
  b.name = preset.label;
  b.slideWidth = preset.w;
  b.slideHeight = preset.h;
  return newProjectOfKind('carousel', { dialog: false, board: b });
}

/**
 * A new project from a saved template: named after it ("Listing post", then "Listing post 2"), its
 * one row built through createFromTemplate, the template's brand taken for the project, and opened.
 */
export async function newProjectFromTemplate(templateId: string): Promise<string | null> {
  const t = useLibrary.getState().templates.find((x) => x.id === templateId.replace(/^saved:/, ''));
  if (!t) {
    useStore.getState().toast('That template isn’t in your library any more.', 'error');
    return null;
  }
  if (t.scope !== 'board') {
    useStore.getState().toast(`"${t.name}" is an email section: insert it into an email row instead.`, 'error');
    return null;
  }
  return newProjectWith(t.boardKind, t.name, async () => {
    // Brand first, so its fonts are in the project before the template's text lays out.
    if (t.brandId && brandById(t.brandId)) await setProjectBrand(t.brandId);
    await createFromTemplate(t.id);
  });
}

// ---------- Home actions ----------

export function createFolder(name: string) {
  const id = uid();
  setWorkspace({ folders: [...useWorkspace.getState().folders, { id, name }] });
  return id;
}

export function renameFolder(id: string, name: string) {
  setWorkspace({ folders: useWorkspace.getState().folders.map((f) => (f.id === id ? { ...f, name } : f)) });
}

/** Its projects stay on Home, just outside any folder. */
export function deleteFolder(id: string) {
  const w = useWorkspace.getState();
  setWorkspace({ folders: w.folders.filter((f) => f.id !== id), projects: w.projects.map((p) => (p.folderId === id ? { ...p, folderId: null } : p)) });
}

export const moveToFolder = (path: string, folderId: string | null) => patchRecord(path, { folderId });

/** Renames a project's file (and its chat, tab and card), and keeps Project.name in step. Returns the new path. Throws. */
async function renameFile(path: string, rawName: string): Promise<string> {
  const name = safeFileName(rawName.trim());
  if (!native) throw new Error('Renaming a project needs the desktop app.');
  if (!name || name === fileName(path)) return path;
  const live = useStore.getState().filePath === path;
  if (live) await flushSave();
  const to = await native.projectRename({ from: path, name });
  moveFileRecord(path, to);
  await native.chatRename({ from: path, to }).catch(() => {});
  renamed.set(path, to);
  const w = useWorkspace.getState();
  const snap = parked.get(path);
  if (snap) {
    parked.delete(path);
    const rename = withName(fileName(to));
    parked.set(to, { ...snap, filePath: to, project: rename(snap.project), past: snap.past.map(rename), future: snap.future.map(rename), dirty: true });
  }
  const st = starters.get(path);
  if (st) {
    starters.delete(path);
    starters.set(to, st);
  }
  swapping = true;
  if (live) useStore.setState({ filePath: to });
  swapping = false;
  if (live) syncOpenName(to);
  else if (!snap) renamedClosed.add(to);
  setWorkspace({
    projects: w.projects.map((p) => (p.path === path ? { ...p, path: to, thumbV: Date.now() } : p)),
    tabs: w.tabs.map((t) => (t === path ? to : t)),
    active: w.active === path ? to : w.active,
    claude: Object.fromEntries(Object.entries(w.claude).map(([home, at]) => [home === path ? to : home, at === path ? to : at])),
  });
  void refreshHome();
  return to;
}

export const renameProject = (path: string, rawName: string) =>
  serial(async () => {
    try {
      await renameFile(path, rawName);
    } catch (e) {
      useStore.getState().toast((e as Error).message, 'error');
    }
  });

/** spread_rename_project: renames the open project's file in place (never a second copy). */
export const renameProjectForClaude = (rawName: string) =>
  serial(async () => {
    const from = useStore.getState().filePath;
    if (!from) throw new Error('No project is open to rename.');
    if (!safeFileName(rawName.trim()) || !rawName.trim()) throw new Error('Pass name: the new project name.');
    const to = await renameFile(from, rawName);
    return { project: projectRef(to), renamedFrom: fileName(from), changed: to !== from };
  });

export async function duplicateProject(path: string) {
  if (!native) return;
  try {
    const to = await native.projectDuplicate(path);
    // The copy's file is "X copy"; its Project.name catches up when it's first opened.
    renamedClosed.add(to);
    const src = useWorkspace.getState().projects.find((p) => p.path === path);
    patchRecord(to, { folderId: src?.folderId ?? null, kinds: src?.kinds, boards: src?.boards, empty: src?.empty, thumbV: Date.now(), openedAt: Date.now() });
    await refreshHome();
  } catch (e) {
    useStore.getState().toast(`Couldn't duplicate: ${(e as Error).message}`, 'error');
  }
}

/** Takes it off Home. The file stays where it is. */
export async function removeFromHome(path: string) {
  await closeTab(path);
  const w = useWorkspace.getState();
  setWorkspace({ projects: w.projects.filter((p) => p.path !== path), hidden: [...w.hidden, path] });
}

/** Takes several off Home at once. The files stay where they are. */
export async function removeManyFromHome(paths: string[]) {
  for (const p of paths) await closeTab(p);
  const gone = new Set(paths);
  const w = useWorkspace.getState();
  setWorkspace({ projects: w.projects.filter((p) => !gone.has(p.path)), hidden: [...w.hidden, ...paths.filter((p) => !w.hidden.includes(p))] });
}

/**
 * Closes their tabs and moves the files to the Trash, along with each one's chat and safety copies
 * (all recoverable from the Trash). Returns the paths that couldn't be moved; those stay on Home.
 */
export async function trashProjects(paths: string[]): Promise<string[]> {
  if (!native || !paths.length) return paths;
  for (const p of paths) await closeTab(p);
  let failed: string[];
  try {
    failed = (await native.projectsTrash(paths)).failed;
  } catch {
    failed = paths;
  }
  const gone = new Set(paths.filter((p) => !failed.includes(p)));
  setWorkspace({ projects: useWorkspace.getState().projects.filter((p) => !gone.has(p.path)) });
  return failed;
}

export async function trashProject(path: string) {
  const failed = await trashProjects([path]);
  if (failed.length) useStore.getState().toast(`Couldn't move ${fileName(path)} to the Trash`, 'error');
  else useStore.getState().toast(`Moved ${fileName(path)} to the Trash`);
}

// ---------- moving and copying a row to another project ----------

// A row goes over whole: layers, slides, settings, email lines, note and status, plus the photos
// and uploaded fonts it uses and the styles it follows. Ids stay, so Claude's references still
// work; only a board id the other project already has gets a new one. The other project can be
// parked in a tab (its state is updated and saved, never overwritten from an old copy), closed on
// disk (the file is rewritten in place, after a safety copy), or new.

/** What leaves with a row. */
interface Outgoing {
  board: Doc;
  /** Photos its layers show and uploaded fonts its text uses: they join the other project's tray. */
  tray: AssetMeta[];
  /** The comparison picture laid over it, which stays out of the tray. */
  overlay: AssetMeta | null;
  tokens: CarriedTokens;
}

function outgoing(p: Project, src: Doc): Outgoing {
  const board = deepClone(src);
  const tokens = carriedBy(p, board.nodes);
  const images = collectAssetIds(board.nodes);
  const families = new Set<string>((tokens.textStyles ?? []).map((t) => t.fontFamily));
  walk(board.nodes, (n) => void (n.type === 'text' && families.add(n.fontFamily)));
  const tray = Object.values(src.assets).filter((m) => (m.kind === 'font' ? families.has(m.family ?? m.name.replace(/\.[^.]+$/, '')) : images.has(m.id)));
  const overlay = (board.overlay && src.assets[board.overlay.assetId]) || null;
  board.assets = {};
  board.assetOrder = [];
  return { board, tray, overlay, tokens };
}

type Bytes = Blob | Uint8Array;
const sizeOf = (b: Bytes) => (b instanceof Blob ? b.size : b.byteLength);
async function digest(b: Bytes) {
  const buf = b instanceof Blob ? await b.arrayBuffer() : b;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf as BufferSource))].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * Adds the row to `target` as its bottom row (and its active one). A photo the target already has,
 * by id or by identical bytes, is reused rather than added twice.
 */
async function mergeInto(target: Project, out: Outgoing, theirBytes: (id: string) => Bytes | undefined) {
  const have = new Map<string, AssetMeta>();
  for (const b of target.boards) for (const m of Object.values(b.assets)) have.set(m.id, m);
  const hashes = new Map<string, Promise<string>>();
  const hashOf = (key: string, b: Bytes) => hashes.get(key) ?? (hashes.set(key, digest(b)), hashes.get(key)!);
  const remap = new Map<string, string>();
  const added: AssetMeta[] = [];
  let reused = 0;
  for (const m of [...out.tray, ...(out.overlay ? [out.overlay] : [])]) {
    if (have.has(m.id)) {
      reused++;
      continue;
    }
    const mine = getAsset(m.id)?.blob;
    let twin: AssetMeta | undefined;
    if (mine) {
      for (const t of have.values()) {
        const theirs = t.kind === m.kind ? theirBytes(t.id) : undefined;
        if (theirs && sizeOf(theirs) === mine.size && (await hashOf(`t:${t.id}`, theirs)) === (await hashOf(`m:${m.id}`, mine))) {
          twin = t;
          break;
        }
      }
    }
    if (twin) {
      remap.set(m.id, twin.id);
      reused++;
    } else added.push(m);
  }
  const final = (m: AssetMeta) => have.get(remap.get(m.id) ?? m.id) ?? m;
  const board = out.board;
  const idChanged = target.boards.some((b) => b.id === board.id);
  if (idChanged) board.id = uid();
  walk(board.nodes, (n) => {
    if (n.type === 'image' && n.assetId && remap.has(n.assetId)) n.assetId = remap.get(n.assetId)!;
  });
  const tray = out.tray.map(final);
  const trayBoard = target.boards.find((b) => b.id === target.activeBoardId) ?? target.boards[0];
  board.assets = { ...trayBoard?.assets };
  board.assetOrder = [...(trayBoard?.assetOrder ?? [])];
  for (const m of tray) {
    board.assets[m.id] = m;
    if (m.kind === 'image' && !board.assetOrder.includes(m.id)) board.assetOrder.push(m.id);
  }
  if (board.overlay && out.overlay) {
    const o = final(out.overlay);
    board.overlay.assetId = o.id;
    board.assets[o.id] = o;
  }
  const project = produce(target, (p) => {
    adoptTokens(p, out.tokens, board.nodes);
    for (const d of p.boards) {
      for (const m of tray) {
        d.assets[m.id] = m;
        if (m.kind === 'image' && !d.assetOrder.includes(m.id)) d.assetOrder.push(m.id);
      }
    }
    p.boards.push(board);
    p.activeBoardId = board.id;
  });
  return { project, boardId: board.id, added, reused, idChanged };
}

const brandLabel = (id: string | null | undefined) => (id ? `the ${brandById(id)?.name ?? id} brand` : 'no brand');
const recordOf = (path: string) => useWorkspace.getState().projects.find((p) => p.path === path);
const projectRef = (path: string) => ({ id: recordOf(path)?.id ?? null, name: fileName(path), path });

export interface SentBoard {
  moved: boolean;
  board: { id: string; name: string; idChanged: boolean };
  from: { name: string; path: string | null };
  to: { id: string | null; name: string; path: string; was: 'open in a tab' | 'closed' | 'new' };
  photos: { added: number; reused: number };
  /** Set when the row's brand differs from the other project's. */
  brand?: string;
  activated: boolean;
}

/**
 * Moves (or copies) a row of the open project to another project: `to` is a project's path, or
 * null for a new project called `newName`. A move takes the row out of this project as one undo
 * step. `activate` then goes to the other project with the row selected.
 */
export function sendBoard(opts: { boardId: string; to: string | null; newName?: string; move: boolean; activate?: boolean; caller?: string | null }): Promise<SentBoard> {
  return serial(async () => {
    if (!native) throw new Error('Moving rows between projects needs the desktop app.');
    const s = useStore.getState();
    const from = s.filePath;
    const src = s.project.boards.find((b) => b.id === opts.boardId);
    if (!src) throw new Error(`There's no row "${opts.boardId}" in ${from ? fileName(from) : 'this project'}.`);
    if (opts.move && s.project.boards.length <= 1) throw new Error(`"${src.name}" is the only row in ${from ? fileName(from) : 'this project'}, so it can't move out. Copy it instead, or add another row here first.`);
    const out = outgoing(s.project, src);
    // A copy is new work: it leaves the original's "finished" stamp (and its library reference) behind.
    if (!opts.move) {
      delete out.board.finished;
      out.board.createdAt = Date.now();
    }
    let path: string;
    let was: SentBoard['to']['was'];
    let result: { project: Project; boardId: string; added: AssetMeta[]; reused: number; idChanged: boolean };

    if (opts.to === null) {
      path = await native.projectFreePath({ name: safeFileName(opts.newName?.trim() || src.name) });
      const board = out.board;
      const tray = out.tray;
      for (const m of tray) board.assets[m.id] = m;
      board.assetOrder = tray.filter((m) => m.kind === 'image').map((m) => m.id);
      if (out.overlay) board.assets[out.overlay.id] = out.overlay;
      const project: Project = { ...makeProject(board), name: fileName(path), brandId: s.project.brandId ?? null, ...out.tokens };
      await writeToPath(path, await serializeProjectData({ project }));
      was = 'new';
      result = { project, boardId: board.id, added: [...tray, ...(out.overlay ? [out.overlay] : [])], reused: 0, idChanged: false };
      patchRecord(path, { ...describe(project), openedAt: Date.now(), updatedAt: Date.now() });
    } else {
      path = renamed.get(opts.to) ?? opts.to;
      if (path === from) throw new Error(`"${src.name}" is already in ${fileName(path)}.`);
      const snap = parked.get(path);
      if (snap) {
        // Open in another tab: change its live state, so nothing there is lost, then save it.
        result = await mergeInto(snap.project, out, (id) => getAsset(id)?.blob);
        await writeProjectFile(path, { project: result.project, comments: snap.comments, changes: snap.changes });
        const doc = result.project.boards.find((b) => b.id === result.boardId)!;
        parked.set(path, { ...snap, project: result.project, doc, past: [...snap.past, snap.project], future: [], lastKey: null, selection: [], dirty: false });
        was = 'open in a tab';
      } else {
        let file: Awaited<ReturnType<typeof openClosedProject>>;
        try {
          file = await openClosedProject(path);
        } catch (e) {
          throw new Error(`Couldn't read ${fileName(path)}: ${(e as Error).message}`);
        }
        // Only photos the same size as one of the row's can be its twin, so only those are read.
        const sizes = new Set([...out.tray, ...(out.overlay ? [out.overlay] : [])].map((m) => getAsset(m.id)?.blob.size).filter((n) => n !== undefined));
        const twins = [...projectAssets(file.project).keys()].filter((id) => sizes.has(closedAssetSize(file, id) ?? -1));
        const theirs = await closedAssetBytes(file, twins);
        result = await mergeInto(file.project, out, (id) => theirs.get(id));
        await native.projectBackup(path).catch(() => {});
        await saveClosedProject(file, result.project, result.added);
        was = 'closed';
      }
      patchRecord(path, { ...describe(result.project), updatedAt: Date.now() });
    }

    // Only once the other project has it safely: take it out of this one (undo puts it back).
    if (opts.move && useStore.getState().filePath === from) useStore.getState().deleteBoard(src.id);
    const fromBrand = s.project.brandId ?? null;
    const toBrand = result.project.brandId ?? null;
    let activated = false;
    if (opts.activate) {
      // Steer first, so the chat panel stays on this Claude's conversation through the switch.
      const before = useWorkspace.getState().claude;
      steerClaude(opts.caller ?? null, path);
      activated = await activate(path);
      if (activated) {
        useStore.getState().setActiveBoard(result.boardId);
        fit();
      } else useWorkspace.setState({ claude: before });
    }
    return {
      moved: opts.move,
      board: { id: result.boardId, name: src.name, idChanged: result.idChanged },
      from: { name: from ? fileName(from) : 'this project', path: from },
      to: { ...projectRef(path), was },
      photos: { added: result.added.length, reused: result.reused },
      ...(fromBrand !== toBrand ? { brand: `This row was made with ${brandLabel(fromBrand)}, and ${fileName(path)} uses ${brandLabel(toBrand)}. Its fonts and colors weren't changed.` } : {}),
      activated,
    };
  });
}

/**
 * Copies a row of another project into the open one, as a new row below the active row (one undo
 * step), and returns its id. With no `from`, it is made from loose `layers` whose photos aren't there
 * any more, so their places are empty. `fix` can rename it or clear what shouldn't come along.
 */
export function copyRowHere(from: { path: string; boardId: string } | null, layers: Partial<Doc> | null, fix: (b: Doc) => void): Promise<string> {
  return serial(async () => {
    const home = useStore.getState().filePath;
    let source: Project;
    const loaded = new Set<string>();
    if (from) {
      const snap = parked.get(from.path);
      if (snap) source = snap.project;
      else {
        const file = await openClosedProject(from.path);
        source = file.project;
        const src = source.boards.find((b) => b.id === from.boardId);
        const need = src ? outgoing(source, src) : null;
        const metas = need ? [...need.tray, ...(need.overlay ? [need.overlay] : [])].filter((m) => !getAsset(m.id)) : [];
        const bytes = await closedAssetBytes(file, metas.map((m) => m.id));
        for (const m of metas) {
          const data = bytes.get(m.id);
          if (!data) continue;
          await registerMeta(m, new Blob([data as BlobPart], { type: m.mime }));
          loaded.add(m.id);
        }
      }
    } else source = makeProject({ ...makeDoc(), ...layers, id: uid() } as Doc);
    const src = from ? source.boards.find((b) => b.id === from.boardId) : source.boards[0];
    if (!src) throw new Error("That row isn't in its project any more.");
    const out = outgoing(source, src);
    if (!from) walk(out.board.nodes, (n) => void (n.type === 'image' && n.assetId && !getAsset(n.assetId) && (n.assetId = null)));
    out.board = cloneBoard(out.board);
    fix(out.board);
    // Matching photos takes a moment; if the project changed meanwhile, match again so nothing is lost.
    for (let i = 0; i < 5; i++) {
      const base = useStore.getState();
      if (base.filePath !== home) throw new Error('The project changed before the row was ready. Try again.');
      const merged = await mergeInto(base.project, { ...out, board: deepClone(out.board) }, (id) => getAsset(id)?.blob);
      if (useStore.getState().project !== base.project) continue;
      const boards = [...merged.project.boards];
      const row = boards.pop()!;
      boards.splice(boards.findIndex((b) => b.id === base.project.activeBoardId) + 1, 0, row);
      base.changeProject((p) => void Object.assign(p, { ...merged.project, boards }));
      useStore.setState({ selection: [], editingTextId: null, croppingId: null });
      // A photo this project already had under another id isn't needed twice.
      const added = new Set(merged.added.map((m) => m.id));
      for (const id of loaded) if (!added.has(id)) removeAsset(id);
      if (merged.added.some((m) => m.kind === 'font')) useStore.getState().bumpFonts();
      return merged.boardId;
    }
    throw new Error("Couldn't add the row while the project was changing. Try again.");
  });
}

/** The row menu's Move to / Copy to: does it and says what happened. */
export async function sendBoardFromMenu(boardId: string, to: string | null, move: boolean, newName?: string) {
  const { toast } = useStore.getState();
  try {
    const r = await sendBoard({ boardId, to, move, newName });
    toast(`${r.moved ? 'Moved' : 'Copied'} "${r.board.name}" to ${r.to.was === 'new' ? 'a new project, ' : ''}${r.to.name}`, 'success');
    if (r.brand) toast(r.brand);
  } catch (e) {
    toast((e as Error).message, 'error');
  }
}

// ---------- Claude ----------

/**
 * Where each Claude in Spread's own chat is working, when it moved itself to another project
 * (open_project, new_project, move_board with activate). Keyed by the project its chat belongs to,
 * which is what its tool calls carry. Without this, every next call pulled Claude back to its home
 * project, so work meant for the project it had just opened landed in the old one.
 */
export function steerClaude(home: string | null, path: string) {
  if (!home) return;
  const h = renamed.get(home) ?? home;
  const { claude } = useWorkspace.getState();
  const { [h]: _was, ...rest } = claude;
  useWorkspace.setState({ claude: h === path ? rest : { ...rest, [h]: path } });
}

/** The project a Claude's calls act on. */
function claudePath(home: string | null) {
  if (!home) return null;
  const h = renamed.get(home) ?? home;
  const at = useWorkspace.getState().claude[h];
  return at ? (renamed.get(at) ?? at) : h;
}

/** The chat whose Claude moved itself into this project, if one did: the panel stays on that conversation. */
export function claudeChatIn(path: string | null) {
  if (!path) return null;
  const hit = Object.entries(useWorkspace.getState().claude).find(([home, at]) => at === path && home !== path);
  return hit?.[0] ?? null;
}

/** The project in the editor, which every board tool acts on. */
export function currentProjectForClaude() {
  const path = useStore.getState().filePath;
  return path ? projectRef(path) : null;
}

/** active: the project this Claude's board tools act on (its chat's, or where it moved itself; else the editor's). */
export function projectsForClaude(caller: string | null = null) {
  const { projects, folders, tabs } = useWorkspace.getState();
  const open = claudePath(caller) ?? useStore.getState().filePath;
  return projects
    .filter((p) => !p.missing)
    .map((p) => ({
      id: p.id ?? null,
      name: fileName(p.path),
      path: p.path,
      active: p.path === open,
      open: tabs.includes(p.path),
      kinds: p.kinds ?? [],
      boards: p.boards ?? null,
      folder: folders.find((f) => f.id === p.folderId)?.name ?? null,
      updatedAt: p.updatedAt ?? null,
    }));
}

/**
 * A path as people paste it: wrapped in quotes or backticks, as a file:// link, with a Terminal's
 * "\ " for spaces, or starting at ~. Anything else comes back trimmed.
 */
export function cleanPastedPath(ref: string): string {
  let want = ref.trim().replace(/^(['"`])(.*)\1$/s, '$2').trim();
  if (/^file:\/\//i.test(want)) {
    try {
      want = decodeURIComponent(new URL(want).pathname);
    } catch {
      /* not a URL after all: leave it */
    }
  }
  if (homeDir && want.startsWith('~/')) want = homeDir + want.slice(1);
  if (want.startsWith('/')) want = want.replace(/\\(.)/g, '$1');
  return want;
}

/** "Copy project path": the .spread file's full path, for pasting to Claude (spread_open_project takes it). */
export function copyProjectPath(path: string) {
  const { toast } = useStore.getState();
  navigator.clipboard.writeText(path).then(
    () => toast(`Copied the path to ${fileName(path)}. Paste it to Claude to work in this project.`, 'success'),
    () => toast('Couldn’t copy the path.', 'error'),
  );
}

/** A project's path from its id, name or path. Names match whole first, then in part; more than one match is an error. */
export function resolveProject(ref: string): string {
  const want = cleanPastedPath(ref);
  if (!want) throw new Error('Pass a project: its id, name or path (spread_list_projects lists them).');
  const all = useWorkspace.getState().projects.filter((p) => !p.missing);
  const path = renamed.get(want) ?? want;
  const exact = all.find((p) => p.id === want || p.path === path);
  if (exact) return exact.path;
  if (/[\\/]/.test(want)) return path; // a file that isn't on Home yet
  const name = want.replace(/\.spread$/i, '').toLowerCase();
  const whole = all.filter((p) => fileName(p.path).toLowerCase() === name);
  const part = whole.length ? whole : all.filter((p) => fileName(p.path).toLowerCase().includes(name));
  if (part.length === 1) return part[0].path;
  const list = (ps: ProjectRecord[]) => ps.slice(0, 12).map((p) => `"${fileName(p.path)}" (${p.id ?? p.path})`).join(', ');
  if (part.length > 1) throw new Error(`Several projects match "${want}": ${list(part)}. Pass the id.`);
  throw new Error(`No project matches "${want}". Projects: ${list(all) || 'none yet'}.`);
}

/** Switches the editor to a project and waits until it's loaded. Claude's next calls act on it. */
export async function openProjectForClaude(ref: string, caller: string | null) {
  const path = resolveProject(ref);
  // Steer first, so the chat panel stays on this Claude's conversation through the switch.
  const before = useWorkspace.getState().claude;
  steerClaude(caller, path);
  if (!(await switchTo(path)) || useStore.getState().filePath !== path) {
    useWorkspace.setState({ claude: before });
    throw new Error(`Couldn't open ${fileName(path)}. Spread showed why; ${currentProjectForClaude() ? `${currentProjectForClaude()!.name} is still the open project.` : 'no project is open.'}`);
  }
  return currentProjectForClaude()!;
}

/** A new project in its own tab, made the one Claude works in. */
export async function newProjectForClaude(name: string | undefined, caller: string | null, kind: BoardKind = 'carousel') {
  await newProjectOfKind(kind, { name, dialog: false });
  const now = currentProjectForClaude();
  if (now) steerClaude(caller, now.path);
  return now;
}

/** Before Claude acts: its edits land in its own project, and never in a hidden or missing one. */
export async function focusForClaude(project: string | null, readOnly: boolean) {
  if (!native) return;
  const path = claudePath(project);
  if (path && useWorkspace.getState().projects.some((p) => p.path === path) && useStore.getState().filePath !== path) {
    await userDoneTyping();
    await switchTo(path);
    useStore.getState().toast(`Claude is working in ${fileName(path)}`);
  }
  if (readOnly) return;
  if (!useStore.getState().filePath) await newProjectOfKind('carousel', { dialog: false });
  showEditor();
}

// ---------- start up ----------

export async function initWorkspace() {
  if (!native) return;
  const idx = await native.projectsRead();
  useWorkspace.setState({ folders: idx.folders, projects: idx.projects, hidden: idx.hidden, tabs: idx.tabs.filter((t) => idx.projects.some((p) => p.path === t && !p.missing)) });
  // Work left in the old browser-storage autosave moves into a file, once.
  const restored = await restoreAutosave();
  if (restored) {
    const s = useStore.getState();
    const path = s.filePath ?? (await native.projectFreePath({ name: safeFileName(s.project.name?.trim() || s.project.boards[0]?.name || 'Recovered') }));
    useStore.setState({ filePath: path, dirty: s.dirty || !s.filePath });
    await flushSave();
    patchRecord(path, { ...describe(s.project), openedAt: Date.now() });
    const { tabs } = useWorkspace.getState();
    setWorkspace({ active: path, tabs: tabs.includes(path) ? tabs : [...tabs, path] });
    useStore.setState({ homeOpen: idx.home });
    fit();
  } else {
    useStore.setState({ homeOpen: true });
    if (!idx.home && idx.activeTab && useWorkspace.getState().tabs.includes(idx.activeTab)) await switchTo(idx.activeTab);
  }
  await clearAutosave();
  useWorkspace.setState({ ready: true });
  useStore.subscribe((s, prev) => {
    // Save As gave the open project a new file.
    if (swapping || s.filePath === prev.filePath || !s.filePath || !prev.filePath) return;
    const w = useWorkspace.getState();
    patchRecord(s.filePath, { ...describe(s.project), openedAt: Date.now() });
    setWorkspace({ tabs: w.tabs.map((t) => (t === prev.filePath ? s.filePath! : t)), active: s.filePath });
  });
  void backfill();
}
