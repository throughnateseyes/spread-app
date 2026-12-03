import Konva from 'konva';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useStore } from '../store';
import { canvasRefs } from '../render';
import { ensureThumb, getAsset, peekPreview, peekThumbBitmap, PRIORITY } from '../assets';
import { walk } from '../tree';
import type { Doc } from '../types';
import { isTyping } from '../typing';
import { finishedDate, reopenBoard } from '../library';
import { Menu, type MenuItem } from '../ui/Menu';
import { Tooltip } from '../ui/Tooltip';
import { EmptyState } from '../ui/controls';
import { ICON_DENSE, IconBoard, IconCarousel, IconCheck, IconChevronDown, IconClose, IconEmail, IconLock, IconPage, IconSearch } from '../ui/icons';
import { FinishPopover, TagsPopover, deleteRow, duplicateRow, finishRow, moveToTop, projectTags, renameRow, rowLetter, zoomToRow } from './SlideHeaders';
import './rows.css';

// The Rows tab: every row (board) of the project in one list, to find a row in a big project.
// Newest first or in canvas order, with search (name, note, tags, the words on its text layers),
// status and tag filters, a small picture of each row's first slide, and drag to reorder.
// Only the entries near the scroll position are mounted, and only those render a picture.

// ---------------- search text ----------------

/** Lowercase text a row is found by. Built once per board object: an unchanged row is never walked again. */
const searchCache = new WeakMap<Doc, string>();
function searchText(b: Doc): string {
  let t = searchCache.get(b);
  if (t === undefined) {
    const parts = [b.name, b.note ?? '', ...(b.tags ?? [])];
    walk(b.nodes, (n) => {
      if (n.type === 'text') parts.push(n.text);
    });
    t = parts.join('\n').toLowerCase();
    searchCache.set(b, t);
  }
  return t;
}

// ---------------- row pictures ----------------
// The same source the exporter renders from: the row's own group (`board:<id>`) in the live content
// layer, cloned onto an offscreen layer and drawn at a small pixel ratio. Unlike the exporter's
// functions this never switches the active row or clears text editing, so it can run while you work.

const PIC_W = 96;
const PER_FRAME = 3;
/** Pictures by board object: an unchanged row is never rendered twice. null = couldn't render (kind icon). */
const pics = new WeakMap<Doc, string | null>();
/** The last picture of each row id, shown while an edited row waits for its new one. */
const stale = new Map<string, string>();
const tries = new WeakMap<Doc, number>();
/** Boards waiting for a picture, with the entries to tell. Only mounted (on-screen) entries are in here. */
const waiting = new Map<Doc, Set<() => void>>();
let frame = 0;
let backoff: ReturnType<typeof setTimeout> | null = null;
let off: { host: HTMLDivElement; stage: Konva.Stage; layer: Konva.Layer } | null = null;

function offscreenLayer(live: Konva.Layer): Konva.Layer {
  if (!off) {
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-100000px;top:0;width:10px;height:10px;overflow:hidden;';
    document.body.appendChild(host);
    const stage = new Konva.Stage({ container: host, width: 10, height: 10 });
    const layer = new Konva.Layer({ ...live.getAttrs(), listening: false });
    stage.add(layer);
    off = { host, stage, layer };
  }
  return off.layer;
}

/**
 * A photo on the row with nothing to draw yet. Pictures are 96 px wide, so a thumbnail is plenty:
 * the canvas draws it where the preview isn't decoded (NodeView). Missing thumbnails are asked for
 * at background priority (a stored one only needs a tiny decode); the caller gives up waiting after
 * a few tries and draws placeholders rather than block the list.
 */
function photosPending(b: Doc): boolean {
  let pending = false;
  walk(b.nodes, (n) => {
    if (!n.visible) return false;
    if (n.type !== 'image' || !n.assetId || !getAsset(n.assetId)) return;
    if (peekPreview(n.assetId) || peekThumbBitmap(n.assetId)) return;
    pending = true;
    if (!getAsset(n.assetId)!.thumbBlob) void ensureThumb(n.assetId, PRIORITY.background);
  });
  return pending;
}

/** The row's first slide as a small JPEG, null when it can't be drawn, 'later' when the canvas isn't ready for it yet. */
function renderPicture(board: Doc): string | null | 'later' {
  const live = canvasRefs.content;
  const own = live?.getChildren().find((g) => g.id() === 'board:' + board.id) as Konva.Group | undefined;
  const n = tries.get(board) ?? 0;
  if (!live || !own) return n < 20 ? 'later' : null;
  if (photosPending(board) && n < 6) return 'later';
  const W = board.slideWidth;
  // Tall rows (emails) show their top.
  const H = Math.min(board.slideHeight, Math.round(W * 1.25));
  const layer = offscreenLayer(live);
  try {
    const g = own.clone() as Konva.Group;
    // The canvas hides off-screen rows and dims rejected ones; the picture shows the design as it is.
    g.visible(true);
    g.opacity(1);
    layer.add(g);
    const c = layer.toCanvas({ x: own.x(), y: own.y(), width: W, height: H, pixelRatio: PIC_W / W }) as HTMLCanvasElement;
    return c.toDataURL('image/jpeg', 0.82);
  } catch (e) {
    console.warn('Could not render the row picture', e);
    return null;
  } finally {
    layer.destroyChildren();
  }
}

function schedule(delay = 0) {
  if (frame || backoff) return;
  if (delay) backoff = setTimeout(() => ((backoff = null), schedule()), delay);
  else frame = requestAnimationFrame(pump);
}

/** Renders a few waiting pictures per frame. Rows the canvas isn't ready for wait and are tried again shortly. */
function pump() {
  frame = 0;
  let rendered = 0;
  let later = 0;
  for (const [board, cbs] of [...waiting]) {
    if (rendered >= PER_FRAME) break;
    if (!pics.has(board)) {
      const r = renderPicture(board);
      rendered++;
      if (r === 'later') {
        tries.set(board, (tries.get(board) ?? 0) + 1);
        // To the back of the line, so it doesn't hold up the rest.
        waiting.delete(board);
        waiting.set(board, cbs);
        later++;
        continue;
      }
      pics.set(board, r);
      if (r) stale.set(board.id, r);
    }
    waiting.delete(board);
    cbs.forEach((f) => f());
  }
  if (!waiting.size) return;
  // Everything left is waiting on the canvas or on photos: look again in a moment, not every frame.
  schedule(later === rendered ? 500 : 0);
}

function want(board: Doc, cb: () => void): () => void {
  let set = waiting.get(board);
  if (!set) waiting.set(board, (set = new Set()));
  set.add(cb);
  schedule();
  return () => {
    const s = waiting.get(board);
    s?.delete(cb);
    if (s && !s.size) waiting.delete(board);
  };
}

/** Frees the offscreen stage and stops rendering (the tab closed). Pictures stay cached by board. */
function releasePictures() {
  waiting.clear();
  stale.clear();
  if (frame) cancelAnimationFrame(frame);
  if (backoff) clearTimeout(backoff);
  frame = 0;
  backoff = null;
  if (off) {
    off.stage.destroy();
    off.host.remove();
    off = null;
  }
}

/** The row's picture: a URL, or undefined while there is none to show (the kind icon stands in). */
function usePicture(board: Doc): string | undefined {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    if (pics.has(board)) return;
    let stop: (() => void) | undefined;
    // An edited row keeps its old picture a moment, so a drag on the canvas doesn't re-render it every frame.
    const t = setTimeout(() => (stop = want(board, bump)), stale.has(board.id) ? 400 : 0);
    return () => {
      clearTimeout(t);
      stop?.();
    };
  }, [board]);
  const pic = pics.get(board);
  return pic === undefined ? stale.get(board.id) : (pic ?? undefined);
}

// ---------------- list model ----------------

type Filter = 'all' | 'progress' | 'finished' | 'rejected';
type Sort = 'date' | 'canvas';
type Item = { kind: 'month'; key: string; label: string } | { kind: 'row'; key: string; board: Doc; index: number };

const FILTERS: [Filter, string][] = [
  ['all', 'All'],
  ['progress', 'In progress'],
  ['finished', 'Finished'],
  ['rejected', 'Rejected'],
];

const ENTRY_H = 48;
const MONTH_H = 28;
const OVERSCAN = 6 * ENTRY_H;

const matchesFilter = (b: Doc, f: Filter) =>
  f === 'all' ? true : f === 'finished' ? !!b.finished : f === 'rejected' ? b.status === 'rejected' && !b.finished : !b.finished && b.status !== 'rejected';

const monthLabel = (at: number) => new Date(at).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

function kindLine(b: Doc): string {
  const n = b.slides.length;
  if (b.kind === 'email') return 'Email';
  if (b.kind === 'document') return `Pages · ${n}`;
  return `Carousel · ${n} slide${n === 1 ? '' : 's'}`;
}

function KindIcon({ b }: { b: Doc }) {
  const Icon = b.kind === 'email' ? IconEmail : b.kind === 'document' ? IconPage : IconCarousel;
  return <Icon size={ICON_DENSE} />;
}

/** Search, filters and sort survive switching tabs (not reloads). */
const remembered = { query: '', filter: 'all' as Filter, tag: null as string | null, sort: 'date' as Sort };

// ---------------- the tab ----------------

type At = { x: number; y: number };

export function RowsTab() {
  const project = useStore((s) => s.project);
  const boards = project.boards;
  const activeId = project.activeBoardId;
  const multi = boards.length > 1;

  const [query, setQuery] = useState(remembered.query);
  const [filter, setFilter] = useState<Filter>(remembered.filter);
  const [tag, setTag] = useState<string | null>(remembered.tag);
  const [sort, setSort] = useState<Sort>(remembered.sort);
  useEffect(() => void Object.assign(remembered, { query, filter, tag, sort }), [query, filter, tag, sort]);

  const [cursor, setCursor] = useState<string>(activeId);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; at: At } | null>(null);
  const [tagMenu, setTagMenu] = useState<At | null>(null);
  const [tagsFor, setTagsFor] = useState<{ id: string; at: At } | null>(null);
  const [finishFor, setFinishFor] = useState<{ id: string; at: At } | null>(null);
  const [drop, setDrop] = useState<{ id: string; where: 'above' | 'below' } | null>(null);
  const [dragHint, setDragHint] = useState<At | null>(null);
  const dragId = useRef<string | null>(null);

  const scroller = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(600);

  useEffect(() => releasePictures, []);

  const tags = useMemo(() => projectTags(project), [project]);
  // A tag filter for a tag no row has any more shows nothing: drop it.
  useEffect(() => {
    if (tag && !tags.some(([t]) => t === tag)) setTag(null);
  }, [tag, tags]);

  const words = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const filtered = words.length > 0 || filter !== 'all' || !!tag;
  const canReorder = sort === 'canvas' && !filtered && multi;

  const { items, tops, total, rowCount } = useMemo(() => {
    let rows = boards.map((board, index) => ({ board, index }));
    if (filtered)
      rows = rows.filter(({ board: b }) => {
        if (!matchesFilter(b, filter)) return false;
        if (tag && !b.tags?.includes(tag)) return false;
        if (!words.length) return true;
        const t = searchText(b);
        return words.every((w) => t.includes(w));
      });
    const items: Item[] = [];
    if (sort === 'canvas') for (const r of rows) items.push({ kind: 'row', key: r.board.id, ...r });
    else {
      // Newest first by when the row was made; rows from before dates were kept follow in canvas order.
      const dated = rows.filter((r) => r.board.createdAt).sort((a, b) => b.board.createdAt! - a.board.createdAt! || a.index - b.index);
      const undated = rows.filter((r) => !r.board.createdAt);
      let month = '';
      for (const r of dated) {
        const m = monthLabel(r.board.createdAt!);
        if (m !== month) items.push({ kind: 'month', key: 'm:' + m, label: (month = m) });
        items.push({ kind: 'row', key: r.board.id, ...r });
      }
      if (undated.length) {
        if (dated.length) items.push({ kind: 'month', key: 'm:earlier', label: 'Earlier' });
        for (const r of undated) items.push({ kind: 'row', key: r.board.id, ...r });
      }
    }
    const tops: number[] = [];
    let y = 0;
    for (const it of items) {
      tops.push(y);
      y += it.kind === 'row' ? ENTRY_H : MONTH_H;
    }
    return { items, tops, total: y, rowCount: rows.length };
  }, [boards, filtered, filter, tag, words, sort]);

  const rowIndex = useMemo(() => {
    const m = new Map<string, number>();
    items.forEach((it, i) => it.kind === 'row' && m.set(it.board.id, i));
    return m;
  }, [items]);

  // ----- scrolling -----
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    setViewH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  /** Scrolls just enough to show the entry at item index `i` (the month above it too, when it's the first). */
  const reveal = useCallback(
    (i: number | undefined, center = false) => {
      const el = scroller.current;
      if (!el || i === undefined) return;
      const top = i > 0 && items[i - 1].kind === 'month' ? tops[i - 1] : tops[i];
      const bottom = tops[i] + ENTRY_H;
      if (center && (top < el.scrollTop || bottom > el.scrollTop + el.clientHeight)) el.scrollTop = Math.max(0, top - (el.clientHeight - ENTRY_H) / 2);
      else if (top < el.scrollTop) el.scrollTop = top;
      else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
      setScrollTop(el.scrollTop);
    },
    [items, tops],
  );

  // The active row changed (here, on the canvas, Alt+↑/↓, Claude): highlight it and bring it into view.
  const lastActive = useRef<string | null>(null);
  useEffect(() => {
    if (lastActive.current === activeId) return;
    const first = lastActive.current === null;
    lastActive.current = activeId;
    setCursor(activeId);
    reveal(rowIndex.get(activeId), first);
  }, [activeId, rowIndex, reveal]);

  // "/" finds rows while this tab is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const s = useStore.getState();
      if (isTyping() || s.editingTextId || s.modal || s.homeOpen) return;
      e.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // ----- windowing: only the entries near the scroll position -----
  let first = 0;
  {
    let lo = 0;
    let hi = items.length - 1;
    const y = scrollTop - OVERSCAN;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] < y) lo = mid + 1;
      else hi = mid - 1;
    }
    first = Math.max(0, lo - 1);
  }
  const shown: number[] = [];
  for (let i = first; i < items.length && tops[i] < scrollTop + viewH + OVERSCAN; i++) shown.push(i);

  // ----- actions -----
  const activate = (id: string) => {
    setCursor(id);
    zoomToRow(id);
  };

  const moveCursor = (delta: number | 'first' | 'last') => {
    const ids = items.filter((it): it is Extract<Item, { kind: 'row' }> => it.kind === 'row').map((it) => it.board.id);
    if (!ids.length) return;
    const cur = ids.indexOf(cursor);
    const next = delta === 'first' ? 0 : delta === 'last' ? ids.length - 1 : cur < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, cur + delta));
    setCursor(ids[next]);
    reveal(rowIndex.get(ids[next]));
  };

  const openMenuFor = (id: string, at: At) => {
    setCursor(id);
    setMenu({ id, at });
  };

  const menuItems = (id: string): MenuItem[] => {
    const i = boards.findIndex((b) => b.id === id);
    const b = boards[i];
    if (!b) return [];
    const at = menu?.at ?? { x: 0, y: 0 };
    return [
      { label: 'Rename', fn: () => setRenaming(id) },
      { label: 'Tags…', fn: () => setTagsFor({ id, at }) },
      { label: 'Duplicate', fn: () => duplicateRow(id) },
      b.finished ? { label: 'Reopen', fn: () => reopenBoard(id) } : { label: 'Finish…', fn: () => setFinishFor({ id, at }) },
      ...(multi ? [{ label: 'Move to top', fn: () => moveToTop(id), disabled: i === 0 }, null, { label: 'Delete row', fn: () => deleteRow(id), danger: true }] : []),
    ];
  };

  const onDropOn = (targetId: string, where: 'above' | 'below') => {
    const id = dragId.current;
    dragId.current = null;
    setDrop(null);
    if (!id || id === targetId || !canReorder) return;
    const from = boards.findIndex((b) => b.id === id);
    let to = boards.findIndex((b) => b.id === targetId) + (where === 'below' ? 1 : 0);
    if (from < 0 || to < 0) return;
    if (from < to) to--;
    if (to !== from) useStore.getState().moveBoardTo(id, to);
  };

  const clearFilters = () => {
    setQuery('');
    setFilter('all');
    setTag(null);
  };

  useEffect(() => {
    if (!dragHint) return;
    const t = setTimeout(() => setDragHint(null), 2600);
    return () => clearTimeout(t);
  }, [dragHint]);

  const finishTarget = finishFor ? boards.find((b) => b.id === finishFor.id) : undefined;
  const cursorOk = rowIndex.has(cursor);

  return (
    <div className="rows-tab">
      <div className="rows-head">
        <div className="rows-search">
          <IconSearch size={ICON_DENSE} className="rows-search-icon" />
          <input
            ref={search}
            className="rows-search-input"
            type="search"
            aria-label="Search rows"
            placeholder="Search rows"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Only the keys handled here stay here: Cmd+S and the like still reach the app.
              if (e.key === 'Escape' || e.key === 'ArrowDown' || e.key === 'Enter') e.stopPropagation();
              if (e.key === 'Escape') {
                e.preventDefault();
                if (query) setQuery('');
                else e.currentTarget.blur();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                scroller.current?.focus();
                if (!cursorOk) moveCursor('first');
              } else if (e.key === 'Enter') {
                const firstRow = items.find((it) => it.kind === 'row');
                if (firstRow?.kind === 'row') activate(cursorOk ? cursor : firstRow.board.id);
              }
            }}
          />
          {query && (
            <button type="button" className="rows-search-clear" aria-label="Clear search" onClick={() => (setQuery(''), search.current?.focus())}>
              <IconClose size={10} weight="bold" />
            </button>
          )}
        </div>
        <div className="rows-filters" role="group" aria-label="Show rows">
          {FILTERS.map(([f, label]) => (
            <button key={f} type="button" className={`rows-chip ${filter === f ? 'on' : ''}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {label}
            </button>
          ))}
          {tags.length > 0 && (
            <button
              type="button"
              className={`rows-chip rows-tag-btn ${tag ? 'on' : ''}`}
              aria-haspopup="menu"
              aria-expanded={!!tagMenu}
              aria-label={tag ? `Tag filter: ${tag}` : 'Filter by tag'}
              onMouseDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setTagMenu(tagMenu ? null : { x: r.left, y: r.bottom + 4 });
              }}
            >
              <span className="ellipsis">{tag ?? 'Tag'}</span>
              <IconChevronDown size={10} weight="bold" />
            </button>
          )}
        </div>
        <div className="rows-meta">
          <span className="rows-count" aria-live="polite">
            {filtered ? `${rowCount} of ${boards.length} rows` : `${boards.length} row${boards.length === 1 ? '' : 's'}`}
          </span>
          <Tooltip label={sort === 'date' ? 'Newest first. Click for canvas order (A, B, C…), where you can drag rows to reorder them.' : 'Canvas order (A, B, C…): drag a row to move it. Click for newest first.'}>
            <button type="button" className="rows-sort" aria-label={sort === 'date' ? 'Sorted newest first. Sort in canvas order' : 'Sorted in canvas order. Sort newest first'} onClick={() => setSort(sort === 'date' ? 'canvas' : 'date')}>
              {sort === 'date' ? 'Newest first' : 'Canvas order'}
              <IconChevronDown size={10} weight="bold" />
            </button>
          </Tooltip>
        </div>
      </div>
      <div
        ref={scroller}
        className="panel-scroll rows-list"
        role="listbox"
        aria-label="Rows"
        tabIndex={0}
        aria-activedescendant={cursorOk ? `row-opt-${cursor}` : undefined}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onFocus={(e) => {
          // No scrolling here: a click focuses the list too, and the list mustn't move under the pointer.
          const firstRow = items.find((it) => it.kind === 'row');
          if (e.target === e.currentTarget && !cursorOk && firstRow?.kind === 'row') setCursor(firstRow.board.id);
        }}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey) return;
          const k = e.key;
          if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Home' || k === 'End' || k === 'PageDown' || k === 'PageUp') {
            e.preventDefault();
            e.stopPropagation();
            const page = Math.max(1, Math.floor(viewH / ENTRY_H) - 1);
            moveCursor(k === 'Home' ? 'first' : k === 'End' ? 'last' : k === 'ArrowDown' ? 1 : k === 'ArrowUp' ? -1 : k === 'PageDown' ? page : -page);
          } else if (k === 'Enter' && cursorOk) {
            e.preventDefault();
            e.stopPropagation();
            activate(cursor);
          } else if ((k === 'ContextMenu' || (k === 'F10' && e.shiftKey)) && cursorOk) {
            e.preventDefault();
            e.stopPropagation();
            const el = document.getElementById(`row-opt-${cursor}`)?.getBoundingClientRect();
            openMenuFor(cursor, el ? { x: el.left + 48, y: el.bottom } : { x: 120, y: 120 });
          }
        }}
        onDragOver={(e) => dragId.current && e.preventDefault()}
        onDrop={() => {
          dragId.current = null;
          setDrop(null);
        }}
      >
        {!items.length ? (
          <EmptyState icon={<IconBoard size={28} weight="light" />} title={filtered ? 'No rows match' : 'No rows yet'}>
            {filtered ? (
              <button type="button" className="link-btn" onClick={clearFilters}>
                Clear search and filters
              </button>
            ) : null}
          </EmptyState>
        ) : (
          <div className="rows-space" style={{ height: total }}>
            {shown.map((i) => {
              const it = items[i];
              if (it.kind === 'month')
                return (
                  <div key={it.key} className="rows-month" role="presentation" style={{ top: tops[i], height: MONTH_H }}>
                    {it.label}
                  </div>
                );
              const id = it.board.id;
              return (
                <RowEntry
                  key={it.key}
                  board={it.board}
                  index={it.index}
                  top={tops[i]}
                  active={id === activeId}
                  cursor={id === cursor}
                  renaming={renaming === id}
                  menuOpen={menu?.id === id}
                  drop={drop?.id === id ? drop.where : null}
                  onActivate={activate}
                  onMenu={openMenuFor}
                  onRenamed={() => setRenaming(null)}
                  onDragStart={(e) => {
                    if (!canReorder) {
                      e.preventDefault();
                      setDragHint({ x: e.clientX, y: e.clientY });
                      return;
                    }
                    dragId.current = id;
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', `row ${rowLetter(it.index)}`);
                  }}
                  onDragOver={(e) => {
                    if (!dragId.current) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    const where = e.clientY - r.top < r.height / 2 ? 'above' : 'below';
                    if (drop?.id !== id || drop.where !== where) setDrop({ id, where });
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    onDropOn(id, e.clientY - r.top < r.height / 2 ? 'above' : 'below');
                  }}
                  onDragEnd={() => {
                    dragId.current = null;
                    setDrop(null);
                  }}
                />
              );
            })}
          </div>
        )}
      </div>
      {dragHint && (
        <div className="rows-drag-hint" role="status" style={{ left: dragHint.x + 12, top: dragHint.y + 12 }}>
          {multi ? 'To reorder, sort in canvas order and clear the search and filters.' : 'A project with one row has nothing to reorder.'}
        </div>
      )}
      {menu && <Menu at={menu.at} items={menuItems(menu.id)} onClose={() => setMenu(null)} className="board-menu" />}
      {tagMenu && (
        <Menu
          at={tagMenu}
          onClose={() => setTagMenu(null)}
          items={[{ label: 'Any tag', checked: !tag, fn: () => setTag(null) }, null, ...tags.map(([t, n]) => ({ label: t, kbd: String(n), checked: tag === t, fn: () => setTag(t) }))]}
        />
      )}
      {tagsFor && <TagsPopover boardId={tagsFor.id} at={tagsFor.at} onClose={() => setTagsFor(null)} />}
      {finishFor && finishTarget && !finishTarget.finished && (
        <FinishPopover
          at={finishFor.at}
          initial={finishTarget.status === 'picked' ? (finishTarget.statusReason ?? '') : ''}
          onClose={() => setFinishFor(null)}
          onFinish={(why) => {
            setFinishFor(null);
            finishRow(finishTarget.id, why);
          }}
        />
      )}
    </div>
  );
}

// ---------------- one entry ----------------

const RowEntry = memo(function RowEntry({
  board: b,
  index,
  top,
  active,
  cursor,
  renaming,
  menuOpen,
  drop,
  onActivate,
  onMenu,
  onRenamed,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: {
  board: Doc;
  index: number;
  top: number;
  active: boolean;
  cursor: boolean;
  renaming: boolean;
  menuOpen: boolean;
  drop: 'above' | 'below' | null;
  onActivate: (id: string) => void;
  onMenu: (id: string, at: At) => void;
  onRenamed: () => void;
  onDragStart: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragOver: (e: React.DragEvent<HTMLDivElement>) => void;
  onDrop: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}) {
  const pic = usePicture(b);
  const cancel = useRef(false);
  const letter = rowLetter(index);
  const status = b.finished ? 'finished' : b.status === 'rejected' ? 'rejected' : b.status === 'picked' ? 'picked' : null;
  const date = b.finished?.at ?? b.createdAt;
  const dateTitle = b.finished ? `Finished ${new Date(b.finished.at).toLocaleDateString()}` : b.createdAt ? `Made ${new Date(b.createdAt).toLocaleDateString()}` : undefined;
  return (
    <div
      id={`row-opt-${b.id}`}
      role="option"
      aria-selected={active}
      aria-label={`Row ${letter}, ${b.name}${status ? `, ${status}` : ''}`}
      className={`row-entry ${active ? 'active' : ''} ${cursor ? 'cursor' : ''} ${status ?? ''} ${menuOpen ? 'menu-open' : ''} ${drop ? `drop-${drop}` : ''}`}
      style={{ top, height: ENTRY_H }}
      draggable={!renaming}
      onClick={() => onActivate(b.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(b.id, { x: e.clientX, y: e.clientY });
      }}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <span className="row-pic" aria-hidden>
        {pic ? <img src={pic} alt="" draggable={false} /> : <KindIcon b={b} />}
      </span>
      <span className="row-main">
        <span className="row-line">
          <span className="row-letter">{letter}</span>
          {renaming ? (
            <input
              className="row-rename"
              autoFocus
              aria-label={`Rename row ${letter}`}
              defaultValue={b.name}
              spellCheck={false}
              onFocus={(e) => e.currentTarget.select()}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') e.currentTarget.blur();
                if (e.key === 'Escape') {
                  cancel.current = true;
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                if (!cancel.current) renameRow(b.id, e.target.value);
                cancel.current = false;
                onRenamed();
              }}
            />
          ) : (
            <span className="row-name">{b.name}</span>
          )}
        </span>
        <span className="row-line row-sub">
          <span className="row-kind">{kindLine(b)}</span>
          {date !== undefined && (
            <span className="row-date" title={dateTitle}>
              {finishedDate(date)}
            </span>
          )}
          {b.tags?.map((t) => (
            <span key={t} className="row-tag">
              {t}
            </span>
          ))}
        </span>
      </span>
      {status === 'finished' ? (
        <span className="row-mark finished" title={b.finished?.why ? `Finished · ${b.finished.why}` : 'Finished'}>
          <IconLock size={12} weight="bold" />
        </span>
      ) : status === 'picked' ? (
        <span className="row-mark picked" title="Picked">
          <IconCheck size={12} weight="bold" />
        </span>
      ) : status === 'rejected' ? (
        <span className="row-mark rejected" title="Rejected">
          <IconClose size={12} />
        </span>
      ) : null}
    </div>
  );
});
