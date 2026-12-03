import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { create } from 'zustand';
import { isElectron, native, type ProjectRecord } from '../platform';
import { useStore } from '../store';
import { Menu, useMenuButton, type MenuItem } from '../ui/Menu';
import { IconArrowUp, IconCheck, IconChevronDown, IconChevronRight, IconClose, IconFile, IconFolderSimple, IconImage, IconMore, IconPlus, IconSearch } from '../ui/icons';
import { KIND_ICON, NameInput, newProjectItems } from './TabBar';
import { fillChatDraft, toggleChat } from './ClaudePanel';
import { LibraryThumb } from './LibraryDialogs';
import { sendChat } from '../chat';
import { isChatImage, prepareChatImage, type ChatImage } from '../chatImages';
import { useLibrary } from '../library';
import { EMAIL_TEMPLATES } from '../email/templates';
import { FORMAT_PRESETS, PAGE_PRESETS } from '../types';
import {
  copyProjectPath,
  createFolder,
  deleteFolder,
  duplicateProject,
  fileName,
  kindLabel,
  moveToFolder,
  newProjectFromPreset,
  newProjectFromTemplate,
  newProjectOfKind,
  openInTab,
  removeFromHome,
  removeManyFromHome,
  renameFolder,
  renameProject,
  trashProjects,
  useWorkspace,
} from '../workspace';
import type { BoardKind } from '../types';
import { importBrandFile, isBrandFile } from '../brandfile';
import './home.css';

const DRAG = 'text/spread-project';

// ---------- Move to Trash, with Undo ----------
// Trashing hides the cards and shows a toast. The files only move when the toast runs out, so Undo
// never touches the disk. The hidden paths live outside the component so a flush that happens as
// Home unmounts still finds them, and a card can't flash back while its file is on its way.

const useHidden = create<{ paths: Set<string> }>(() => ({ paths: new Set() }));
function setHidden(paths: string[], hidden: boolean) {
  const next = new Set(useHidden.getState().paths);
  for (const p of paths) hidden ? next.add(p) : next.delete(p);
  useHidden.setState({ paths: next });
}

/** Toasts whose files haven't moved yet. */
const pendingTrash = new Set<string>();

/** Runs every waiting delete now (the toast closes and its files move to the Trash). */
function flushTrash() {
  for (const id of [...pendingTrash]) useStore.getState().dismissToast(id);
}

function trashWithUndo(all: { path: string; missing?: boolean }[]) {
  const store = useStore.getState();
  const paths = all.filter((p) => !p.missing).map((p) => p.path);
  if (!native) return;
  if (!paths.length) {
    if (all.length) store.toast('A file that isn’t there can’t go to the Trash. Use Remove from Home.', 'error');
    return;
  }
  setHidden(paths, true);
  const text = paths.length === 1 ? `Moved ${fileName(paths[0])} to the Trash` : `Moved ${paths.length} projects to the Trash`;
  const id = store.toast(text, 'info', {
    ms: 7000,
    action: {
      label: 'Undo',
      run: () => {
        pendingTrash.delete(id);
        setHidden(paths, false);
      },
    },
    onExpire: () => {
      pendingTrash.delete(id);
      void trashProjects(paths).then((failed) => {
        setHidden(paths, false);
        if (failed.length) useStore.getState().toast(failed.length === 1 ? `Couldn't move ${fileName(failed[0])} to the Trash` : `Couldn't move ${failed.length} projects to the Trash`, 'error');
      });
    },
  });
  pendingTrash.add(id);
}

/** True while a text field has the keyboard, so Home's shortcuts stay out of the way. */
function typing() {
  const el = document.activeElement as HTMLElement | null;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

function ago(ms?: number) {
  if (!ms) return '';
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'Edited just now';
  if (min < 60) return `Edited ${min}m ago`;
  if (min < 60 * 24) return `Edited ${Math.round(min / 60)}h ago`;
  if (min < 60 * 24 * 7) return `Edited ${Math.round(min / 1440)}d ago`;
  return `Edited ${new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

const urls = new Map<string, Promise<string | null>>();

function useThumb(p: ProjectRecord) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!p.thumbPath || !native) return;
    const key = `${p.thumbPath}|${p.thumbV ?? 0}`;
    if (!urls.has(key)) {
      urls.set(
        key,
        native.readFile(p.thumbPath).then(
          (f) => URL.createObjectURL(new Blob([f.data as BlobPart], { type: 'image/jpeg' })),
          () => null,
        ),
      );
    }
    let live = true;
    void urls.get(key)!.then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [p.thumbPath, p.thumbV]);
  return url;
}

interface Bulk {
  paths: string[];
  records: ProjectRecord[];
  move: (folderId: string | null) => void;
  newFolder: () => void;
  remove: () => void;
  trash: () => void;
}

function Card({ p, selected, selecting, onSelect, bulk, onNewFolder }: { p: ProjectRecord; selected: boolean; selecting: boolean; onSelect: (path: string, range: boolean) => void; bulk: Bulk; onNewFolder: (path: string) => void }) {
  const url = useThumb(p);
  const folders = useWorkspace((w) => w.folders);
  const open = useWorkspace((w) => w.tabs.includes(p.path));
  const [renaming, setRenaming] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const name = fileName(p.path);
  const kind = p.kinds?.[0];
  const Icon = KIND_ICON[kind ?? 'carousel'];
  const many = selected && bulk.paths.length > 1;
  const n = bulk.paths.length;
  const manyItems: MenuItem[] = [
    ...folders.map((f) => ({ label: `Move ${n} to ${f.name}`, fn: () => bulk.move(f.id) })),
    { label: `Move ${n} to new folder`, fn: bulk.newFolder },
    ...(bulk.records.some((r) => r.folderId) ? [{ label: `Take ${n} out of folders`, fn: () => bulk.move(null) }] : []),
    null,
    { label: `Remove ${n} from Home`, fn: bulk.remove },
    { label: `Move ${n} to Trash`, danger: true, fn: bulk.trash },
  ];
  const items: MenuItem[] = many ? manyItems : [
    { label: 'Rename', disabled: p.missing, fn: () => setRenaming(true) },
    { label: 'Duplicate', disabled: p.missing, fn: () => void duplicateProject(p.path) },
    { label: 'Copy project path', disabled: p.missing, fn: () => copyProjectPath(p.path) },
    { label: 'Show in Finder', disabled: p.missing, fn: () => void native?.reveal(p.path) },
    null,
    ...folders.filter((f) => f.id !== p.folderId).map((f) => ({ label: `Move to ${f.name}`, fn: () => moveToFolder(p.path, f.id) })),
    { label: 'Move to new folder', fn: () => onNewFolder(p.path) },
    ...(p.folderId ? [{ label: 'Take out of folder', fn: () => moveToFolder(p.path, null) }] : []),
    null,
    { label: 'Remove from Home', fn: () => void removeFromHome(p.path) },
    { label: 'Move to Trash', danger: true, disabled: p.missing, fn: () => trashWithUndo([p]) },
  ];
  const openIt = (e: ReactMouseEvent) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey || selecting) {
      onSelect(p.path, e.shiftKey);
      return;
    }
    if (p.missing) useStore.getState().toast(`${name} isn't at ${p.path} any more. Remove it from Home, or put the file back.`, 'error');
    else void openInTab(p.path);
  };
  return (
    <article
      className={`hp-card ${p.missing ? 'missing' : ''} ${selected ? 'selected' : ''} ${selecting ? 'selecting' : ''}`}
      draggable={!renaming}
      onDragStart={(e) => e.dataTransfer.setData(DRAG, p.path)}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <button className="hp-thumb" aria-label={selecting ? `Select ${name}` : `Open ${name}`} onClick={openIt}>
        {url ? <img src={url} alt="" draggable={false} /> : <Icon size={24} />}
      </button>
      <button
        className="hp-check"
        role="checkbox"
        aria-checked={selected}
        aria-label={`Select ${name}`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => onSelect(p.path, e.shiftKey)}
      >
        <span>{selected && <IconCheck size={12} weight="bold" />}</span>
      </button>
      <button
        className="hp-more"
        aria-label={`More for ${name}`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenu((m) => (m ? null : { x: r.left, y: r.bottom + 4 }));
        }}
      >
        <IconMore size={16} />
      </button>
      <div className="hp-info">
        {renaming ? (
          <NameInput
            value={name}
            label="Project name"
            onDone={(n) => {
              setRenaming(false);
              if (n) void renameProject(p.path, n);
            }}
          />
        ) : (
          <strong title={name} onDoubleClick={() => setRenaming(true)}>
            {name}
          </strong>
        )}
        <span>{p.missing ? 'File not found' : [kindLabel(kind), open ? 'Open' : ago(p.updatedAt)].filter(Boolean).join(' · ')}</span>
      </div>
      {menu && <Menu at={menu} items={items} onClose={() => setMenu(null)} />}
    </article>
  );
}

function RailItem({ on, count, onClick, onDropProject, onMenu, children }: { on: boolean; count: number; onClick: () => void; onDropProject: (path: string) => void; onMenu?: (x: number, y: number) => void; children: ReactNode }) {
  const [over, setOver] = useState(false);
  return (
    <button
      className={`hp-rail-item ${on ? 'on' : ''} ${over ? 'over' : ''}`}
      onClick={onClick}
      onContextMenu={(e) => {
        if (!onMenu) return;
        e.preventDefault();
        onMenu(e.clientX, e.clientY);
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(DRAG)) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        const path = e.dataTransfer.getData(DRAG);
        if (path) onDropProject(path);
      }}
    >
      {children}
      <small>{count || ''}</small>
    </button>
  );
}

// ---------- the start band: a prompt for Claude, and sizes and templates to start from ----------

/** Remembered per computer; Home works without storage. */
function stored(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable
  }
}

const KIND_KEY = 'spread.startKind';
const COLLAPSED_KEY = 'spread.startCollapsed';
const START_KINDS: { id: BoardKind; label: string }[] = [
  { id: 'carousel', label: 'Social post' },
  { id: 'email', label: 'Email' },
  { id: 'document', label: 'Pages' },
];

/** Words that ask for something rather than name it: "Make me a…", "I need an…". */
const FILLER = new Set('a an the make me create design build do draft i i’d i\'d id we want wanted need please can could would you some new our my us let lets let’s let\'s like help get give just quick'.split(' '));
/** Words a title shouldn't end on. */
const DANGLING = new Set('a an the for of to and with in on at from by about or that this my our'.split(' '));

/**
 * A short project name from a prompt: its first few meaningful words ("Make me a carousel for the
 * Pac Heights open house on Saturday" → "Carousel for the Pac Heights open house"). Empty when
 * there's nothing to use, so the caller falls back to "Untitled…".
 */
function titleFromPrompt(text: string) {
  const words = text
    .split(/\n/)[0]
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}'’&+\-# ]+/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  let i = 0;
  while (i < words.length && FILLER.has(words[i].toLowerCase())) i++;
  const picked = words.slice(i, i + 7);
  while (picked.length && DANGLING.has(picked[picked.length - 1].toLowerCase())) picked.pop();
  let title = picked.join(' ');
  if (title.length > 48) title = title.slice(0, 48).replace(/\s+\S*$/, '');
  return title ? title[0].toUpperCase() + title.slice(1) : '';
}

/** Something dropped on the prompt: a folder or a picture, by its path on disk. */
interface Dropped {
  path: string;
  file: File;
}

/**
 * Prompt → a new project of that kind, named from the prompt and opened without the New board
 * dialog; the Claude panel opens and the prompt goes as its first message. Without Claude Code the
 * project is still made and the prompt waits in the panel's box. Returns false if nothing was made.
 */
async function startFromPrompt(text: string, kind: BoardKind, dropped: Dropped[]): Promise<boolean> {
  const { toast } = useStore.getState();
  if (!native) {
    toast('Starting a project needs the Spread desktop app.', 'error');
    return false;
  }
  const path = await newProjectOfKind(kind, { name: titleFromPrompt(text) || undefined, dialog: false });
  if (!path || useStore.getState().filePath !== path) return false;
  // Pictures go the way the panel sends them (Claude sees them, and gets their paths); folders and
  // anything else go by path.
  const pics = dropped.filter((d) => isChatImage(d.file)).slice(0, 10);
  const paths = dropped.filter((d) => !pics.includes(d)).map((d) => d.path);
  const status = await native.claudeStatus().catch(() => null);
  toggleChat(true, false);
  if (status && !status.code.cli) {
    fillChatDraft(text, dropped.map((d) => d.path));
    toast('Claude isn’t connected: Claude Code wasn’t found on this computer. Your prompt is waiting in the Claude panel.', 'error', { ms: 8000 });
    return true;
  }
  try {
    const images = (await Promise.all(pics.map((d) => prepareChatImage(d.file, d.file.name, d.path)))).filter((im): im is ChatImage => !!im);
    // A picture that couldn't be read still goes by its path.
    const unread = pics.filter((d) => !images.some((im) => im.path === d.path)).map((d) => d.path);
    await sendChat(text, [...paths, ...unread], images);
  } catch (e) {
    fillChatDraft(text, dropped.map((d) => d.path));
    toast(`Couldn’t reach Claude (${(e as Error).message}). Your prompt is waiting in the Claude panel.`, 'error', { ms: 8000 });
  }
  return true;
}

/** A built-in size, drawn as its outline. */
type Builtin = { id: string; label: string; w: number; h: number; start: Parameters<typeof newProjectFromPreset>[0]; lines?: boolean };

function builtins(): Builtin[] {
  const fmt = (id: string, label: string) => {
    const p = FORMAT_PRESETS.find((f) => f.id === id)!;
    return { id: `fmt-${id}`, label, w: p.w, h: p.h, start: { kind: 'carousel' as const, w: p.w, h: p.h, label: p.label } };
  };
  const letter = PAGE_PRESETS.find((p) => p.id === 'letter')!;
  return [
    fmt('portrait', 'Portrait 4:5'),
    fmt('square', 'Square'),
    fmt('story', 'Story 9:16'),
    ...EMAIL_TEMPLATES.map((t) => ({ id: `email-${t.id}`, label: t.name, w: 600, h: 900, lines: true, start: { kind: 'email' as const, templateId: t.id } })),
    { id: 'letter', label: 'Letter page', w: letter.w, h: letter.h, start: { kind: 'document' as const, w: letter.w, h: letter.h, label: letter.label, units: 'pt' as const } },
  ];
}

/** The format's outline, fitted into a 36px box. */
function Outline({ w, h, lines }: { w: number; h: number; lines?: boolean }) {
  const k = 32 / Math.max(w, h);
  const rw = w * k;
  const rh = h * k;
  const x = (36 - rw) / 2;
  const y = (36 - rh) / 2;
  return (
    <svg className="hp-tile-art" viewBox="0 0 36 36" aria-hidden>
      <rect x={x} y={y} width={rw} height={rh} rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
      {lines && (
        <>
          <rect x={x + 3} y={y + 3} width={rw - 6} height={rh * 0.32} rx="0.5" fill="currentColor" opacity="0.35" />
          <rect x={x + 3} y={y + 5 + rh * 0.32} width={rw - 6} height="2" rx="0.5" fill="currentColor" opacity="0.35" />
          <rect x={x + 3} y={y + 9 + rh * 0.32} width={(rw - 6) * 0.6} height="2" rx="0.5" fill="currentColor" opacity="0.35" />
        </>
      )}
    </svg>
  );
}

function StartBand({ onMore }: { onMore: (at: { x: number; y: number }) => void }) {
  const [text, setText] = useState('');
  const [kind, setKind] = useState<BoardKind>(() => {
    const k = stored(KIND_KEY);
    return k === 'email' || k === 'document' || k === 'carousel' ? k : 'carousel';
  });
  const [dropped, setDropped] = useState<Dropped[]>([]);
  const [over, setOver] = useState(false);
  const [collapsed, setCollapsed] = useState(() => stored(COLLAPSED_KEY) === '1');
  const [busy, setBusy] = useState(false);
  // One send per press: a second Enter while the project is being made does nothing.
  const sending = useRef(false);
  const templates = useLibrary((l) => l.templates);
  const saved = useMemo(() => templates.filter((t) => t.scope === 'board').sort((a, b) => b.createdAt - a.createdAt), [templates]);
  const sizes = useMemo(builtins, []);

  const pickKind = (k: BoardKind) => {
    setKind(k);
    store(KIND_KEY, k);
  };
  const collapse = (v: boolean) => {
    setCollapsed(v);
    store(COLLAPSED_KEY, v ? '1' : '');
  };

  const send = async () => {
    const t = text.trim();
    if (!t || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      if (await startFromPrompt(t, kind, dropped)) {
        setText('');
        setDropped([]);
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    e.stopPropagation();
    setOver(false);
    const files = [...e.dataTransfer.files];
    // A .spread file opens, as it does anywhere on Home.
    for (const f of files) if (f.name.toLowerCase().endsWith('.spread') && native) void openInTab(native.pathForFile(f));
    // A brand file installs the brand.
    for (const f of files) if (isBrandFile(f.name) && native) void importBrandFile(native.pathForFile(f)).catch((err) => useStore.getState().toast((err as Error).message, 'error'));
    const add = files.filter((f) => !f.name.toLowerCase().endsWith('.spread') && !isBrandFile(f.name)).map((f) => ({ path: native?.pathForFile(f) ?? '', file: f })).filter((d) => d.path);
    if (add.length) setDropped((cur) => [...cur, ...add.filter((d) => !cur.some((c) => c.path === d.path))]);
  };

  const run = (p: Promise<unknown>) => void p.catch((e) => useStore.getState().toast((e as Error).message, 'error'));

  if (collapsed) {
    return (
      <section className="hp-start collapsed" aria-label="Start a project">
        <button className="hp-start-toggle" aria-expanded={false} aria-label="Show the start area" onClick={() => collapse(false)}>
          <IconChevronRight size={12} />
          <span>Start a project</span>
        </button>
      </section>
    );
  }
  return (
    <section className="hp-start" aria-label="Start a project">
      <div className="hp-start-top">
        <div
          className={`hp-prompt ${over ? 'over' : ''}`}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            e.stopPropagation();
            setOver(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
          }}
          onDrop={onDrop}
        >
          <textarea
            className="hp-prompt-input"
            rows={2}
            value={text}
            placeholder="Describe what you want to make"
            aria-label="Describe what you want to make"
            spellCheck
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
              if (e.key === 'Escape') {
                // Leaves the box without also clearing Home's selection.
                e.stopPropagation();
                e.currentTarget.blur();
              }
            }}
          />
          <div className="hp-prompt-row">
            <div className="hp-kinds" role="radiogroup" aria-label="Kind of project">
              {START_KINDS.map((k) => (
                <button key={k.id} role="radio" aria-checked={kind === k.id} className={kind === k.id ? 'on' : ''} onClick={() => pickKind(k.id)}>
                  {k.label}
                </button>
              ))}
            </div>
            {dropped.length > 0 && (
              <div className="hp-dropped" aria-label="Attached">
                {dropped.map((d) => {
                  const name = d.path.split(/[\\/]/).pop() || d.path;
                  const Icon = isChatImage(d.file) ? IconImage : /\.[a-z0-9]{1,5}$/i.test(name) ? IconFile : IconFolderSimple;
                  return (
                    <span key={d.path} className="hp-drop-chip" title={d.path}>
                      <Icon size={12} />
                      <span>{name}</span>
                      <button aria-label={`Remove ${name}`} onClick={() => setDropped((cur) => cur.filter((c) => c.path !== d.path))}>
                        <IconClose size={10} />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            <span className="hp-spacer" />
            <button className="hp-send" aria-label="Start with Claude" title="Start with Claude (Enter)" disabled={!text.trim() || busy} onClick={() => void send()}>
              <IconArrowUp size={14} weight="bold" />
            </button>
          </div>
        </div>
        <button className="hp-start-toggle icon" aria-expanded aria-label="Hide the start area" onClick={() => collapse(true)}>
          <IconChevronDown size={12} />
        </button>
      </div>
      <div className="hp-tiles" role="group" aria-label="Start from a size or template">
        {sizes.map((b) => (
          <button key={b.id} className="hp-tile" aria-label={`New project: ${b.label}`} title={b.label} onClick={() => run(newProjectFromPreset(b.start))}>
            <Outline w={b.w} h={b.h} lines={b.lines} />
            <span>{b.label}</span>
          </button>
        ))}
        {saved.map((t) => (
          <button key={t.id} className="hp-tile saved" aria-label={`New project from your template ${t.name}`} title={t.description ? `${t.name}: ${t.description}` : t.name} onClick={() => run(newProjectFromTemplate(t.id))}>
            <LibraryThumb path={t.thumb ? `${t.dir}/${t.thumb}` : undefined} className="hp-tile-thumb" />
            <span>{t.name}</span>
          </button>
        ))}
        <button
          className="hp-tile more"
          aria-label="More kinds of project"
          aria-haspopup="menu"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onMore({ x: r.left, y: r.bottom + 4 });
          }}
        >
          <IconMore size={16} />
          <span>More…</span>
        </button>
      </div>
    </section>
  );
}

type Filter = 'all' | 'empty' | BoardKind;
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'carousel', label: 'Social' },
  { id: 'email', label: 'Email' },
  { id: 'document', label: 'Pages' },
  { id: 'empty', label: 'Empty' },
];

/** Everything you've made. Covers the editor, which stays loaded underneath. */
export default function Home() {
  const { projects, folders, ready } = useWorkspace();
  const [folder, setFolder] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [folderMenu, setFolderMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const moveNext = useRef<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const { at, close, triggerProps } = useMenuButton();
  const [moreAt, setMoreAt] = useState<{ x: number; y: number } | null>(null);
  const set = useStore((s) => s.set);
  const hidden = useHidden((s) => s.paths);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [bulkMenu, setBulkMenu] = useState<{ x: number; y: number } | null>(null);
  const anchor = useRef<string | null>(null);

  const addFolder = (path?: string | string[]) => {
    moveNext.current = typeof path === 'string' ? path : null;
    const id = createFolder('New folder');
    for (const x of typeof path === 'string' ? [path] : (path ?? [])) moveToFolder(x, id);
    setEditing(id);
  };

  const shown = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return projects
      .filter((p) => !hidden.has(p.path) && (folder === null || p.folderId === folder) && (filter === 'all' || (filter === 'empty' ? p.empty === true : p.kinds?.includes(filter))) && words.every((w) => fileName(p.path).toLowerCase().includes(w)))
      .sort((a, b) => Math.max(b.openedAt, b.updatedAt ?? 0) - Math.max(a.openedAt, a.updatedAt ?? 0));
  }, [projects, folder, filter, q, hidden]);

  const emptyCount = useMemo(() => projects.filter((p) => p.empty === true && !hidden.has(p.path) && (folder === null || p.folderId === folder)).length, [projects, hidden, folder]);

  // A changed folder, filter or search keeps only the selected cards that are still on screen.
  useEffect(() => {
    setSel((cur) => {
      if (!cur.size) return cur;
      const visible = new Set(shown.map((p) => p.path));
      const next = [...cur].filter((x) => visible.has(x));
      return next.length === cur.size ? cur : new Set(next);
    });
  }, [shown]);
  useEffect(() => {
    if (!sel.size) anchor.current = null;
  }, [sel]);

  const selectedRecords = shown.filter((p) => sel.has(p.path));
  const selecting = selectedRecords.length > 0;

  const onSelect = (path: string, range: boolean) => {
    const ids = shown.map((p) => p.path);
    if (range && anchor.current && ids.includes(anchor.current)) {
      const a = ids.indexOf(anchor.current);
      const b = ids.indexOf(path);
      setSel(new Set([...sel, ...ids.slice(Math.min(a, b), Math.max(a, b) + 1)]));
      return;
    }
    const next = new Set(sel);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setSel(next);
    anchor.current = path;
  };

  const clear = () => setSel(new Set());
  const bulk: Bulk = {
    paths: selectedRecords.map((p) => p.path),
    records: selectedRecords,
    move: (folderId) => {
      for (const p of selectedRecords) moveToFolder(p.path, folderId);
    },
    newFolder: () => addFolder(selectedRecords.map((p) => p.path)),
    remove: () => {
      void removeManyFromHome(selectedRecords.map((p) => p.path));
      clear();
    },
    trash: () => {
      trashWithUndo(selectedRecords);
      clear();
    },
  };

  // The key handler is installed once, so it reads the current selection from here.
  const live = useRef({ shown, selected: selectedRecords, trash: bulk.trash });
  live.current = { shown, selected: selectedRecords, trash: bulk.trash };

  // Leaving Home, or closing the window, finishes any delete that's still waiting on its Undo.
  useEffect(() => {
    window.addEventListener('beforeunload', flushTrash);
    return () => {
      window.removeEventListener('beforeunload', flushTrash);
      flushTrash();
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Typing in search or the start prompt keeps its "/" (and ⌘F) to itself.
      if ((e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key === 'f')) && !typing()) {
        e.preventDefault();
        search.current?.focus();
        return;
      }
      if (typing() || useStore.getState().modal || document.querySelector('[role="menu"]')) return;
      const { shown: visible, selected, trash } = live.current;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === 'a' && visible.length) {
        e.preventDefault();
        setSel(new Set(visible.map((p) => p.path)));
      } else if (e.key === 'Escape' && selected.length) {
        e.preventDefault();
        setSel(new Set());
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.length) {
        e.preventDefault();
        trash();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const onFiles = async (e: DragEvent) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    for (const f of [...e.dataTransfer.files]) {
      if (!native) break;
      if (f.name.toLowerCase().endsWith('.spread')) await openInTab(native.pathForFile(f));
      else if (isBrandFile(f.name)) await importBrandFile(native.pathForFile(f)).catch((err) => useStore.getState().toast((err as Error).message, 'error'));
    }
  };

  const title = folder ? (folders.find((f) => f.id === folder)?.name ?? 'Folder') : 'All projects';
  const none = ready && !projects.length;
  return (
    <div className="home" onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()} onDrop={onFiles}>
      <nav className="hp-rail" aria-label="Folders">
        <RailItem on={folder === null} count={projects.length} onClick={() => setFolder(null)} onDropProject={(p) => moveToFolder(p, null)}>
          <span>All projects</span>
        </RailItem>
        <div className="hp-rail-head">
          <span>Folders</span>
          <button aria-label="New folder" onClick={() => addFolder()}>
            <IconPlus size={14} />
          </button>
        </div>
        {folders.map((f) =>
          editing === f.id ? (
            <div key={f.id} className="hp-rail-item editing">
              <IconFolderSimple size={16} />
              <NameInput
                value={f.name}
                label="Folder name"
                onDone={(n) => {
                  if (n) renameFolder(f.id, n);
                  setEditing(null);
                }}
              />
            </div>
          ) : (
            <RailItem
              key={f.id}
              on={folder === f.id}
              count={projects.filter((p) => p.folderId === f.id).length}
              onClick={() => setFolder(f.id)}
              onDropProject={(p) => moveToFolder(p, f.id)}
              onMenu={(x, y) => setFolderMenu({ id: f.id, x, y })}
            >
              <IconFolderSimple size={16} />
              <span>{f.name}</span>
            </RailItem>
          ),
        )}
        {!folders.length && <p className="hp-rail-hint">Group work by client, campaign or anything else.</p>}
        <div className="hp-rail-foot">
          {isElectron && (
            <>
              <button onClick={() => set({ modal: 'library' })}>Library</button>
              <button onClick={() => set({ modal: 'brands' })}>Brands</button>
            </>
          )}
        </div>
      </nav>

      <main className={`hp-main ${selecting ? 'with-bar' : ''}`}>
        <header className="hp-head">
          <h1>{title}</h1>
          <label className="hp-search">
            <IconSearch size={14} />
            <input ref={search} value={q} placeholder="Search" spellCheck={false} aria-label="Search projects" onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQ('')} />
          </label>
          <button className="btn primary" {...triggerProps}>
            <IconPlus size={14} /> New project
          </button>
        </header>

        <StartBand onMore={setMoreAt} />

        {none ? (
          <p className="hp-none">Your projects show up here. Describe one above, or start from a size.</p>
        ) : (
          <>
            <div className="hp-filters" role="tablist" aria-label="Project type">
              {FILTERS.map((f) => (
                <button key={f.id} role="tab" aria-selected={filter === f.id} className={filter === f.id ? 'on' : ''} onClick={() => setFilter(f.id)}>
                  {f.label}
                  {f.id === 'empty' && <small>{emptyCount}</small>}
                </button>
              ))}
            </div>
            {shown.length ? (
              <div className="hp-grid">
                {shown.map((p) => (
                  <Card key={p.path} p={p} selected={sel.has(p.path)} selecting={selecting} onSelect={onSelect} bulk={bulk} onNewFolder={addFolder} />
                ))}
              </div>
            ) : (
              <p className="hp-none">{q ? `Nothing called "${q}".` : folder ? 'Drag projects here, or use a project’s menu.' : 'Nothing of this type yet.'}</p>
            )}
          </>
        )}
      </main>
      {selecting && (
        <div className="hp-bulk-wrap">
          <div className="hp-bulk" role="toolbar" aria-label="Selected projects">
            <span className="hp-bulk-count">{selectedRecords.length} selected</span>
            <button
              onMouseDown={(e) => e.stopPropagation()}
              aria-haspopup="menu"
              aria-expanded={!!bulkMenu}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setBulkMenu((m) => (m ? null : { x: r.left, y: Math.max(8, r.top - 8 - (folders.length + 3) * 32) }));
              }}
            >
              Move to folder
            </button>
            <button onClick={bulk.remove}>Remove from Home</button>
            <button className="danger" onClick={bulk.trash}>
              Move to Trash
            </button>
            <button onClick={clear}>Cancel</button>
          </div>
        </div>
      )}
      {bulkMenu && selecting && (
        <Menu
          at={bulkMenu}
          onClose={() => setBulkMenu(null)}
          items={[
            ...folders.map((f) => ({ label: f.name, fn: () => bulk.move(f.id) })),
            { label: 'New folder', fn: bulk.newFolder },
            ...(selectedRecords.some((r) => r.folderId) ? [null, { label: 'Take out of folders', fn: () => bulk.move(null) }] : []),
          ]}
        />
      )}
      {at && <Menu at={at} items={newProjectItems()} onClose={close} />}
      {moreAt && <Menu at={moreAt} items={newProjectItems()} onClose={() => setMoreAt(null)} />}
      {folderMenu && (
        <Menu
          at={folderMenu}
          onClose={() => setFolderMenu(null)}
          items={[
            { label: 'Rename', fn: () => setEditing(folderMenu.id) },
            {
              label: 'Delete folder',
              danger: true,
              fn: () => {
                if (folder === folderMenu.id) setFolder(null);
                deleteFolder(folderMenu.id);
              },
            },
          ]}
        />
      )}
    </div>
  );
}
