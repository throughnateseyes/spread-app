import { isTyping } from '../typing';
import { openSwitcher } from './Switcher';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Floating } from '../ui/Floating';
import { useStore, boardFrames, BOARD_GAP, EMAIL_GAP, MOD, type ViewState } from '../store';
import { Tooltip } from '../ui/Tooltip';
import { Menu, type MenuItem } from '../ui/Menu';
import { ICON_DENSE, IconCheck, IconClose, IconMore, IconPlus } from '../ui/icons';
import { MAX_TAGS, cleanTag, cleanTags } from '../tree';
import { emailRootOf } from '../email/boards';
import type { Doc, Project } from '../types';
import { isElectron } from '../platform';
import { askSaveToLibrary } from './LibraryDialogs';
import { doneDate, markDone, markNotDone, setDoneWhy } from '../library';
import { startFromRow } from '../doneShelf';
import { openListingCards } from './ListingCardsDialog';
import { openListing } from './ListingDialog';
import { openPhotoSwap } from './PhotoSwapDialog';
import { REASON_SEP, splitReasons } from '../taste';
import { addFormatRows, formatLabel } from '../formatRows';
import { FORMAT_IDS, type FormatId } from '../formats';
import { numbersLine } from '../performance';
import { isCoverOption, swapCover } from '../covers';

// HTML chrome around every board on the canvas: a quiet header row (row letter, name, note, one chip
// when the row is done, picked or set aside, one actions menu) and, for carousels, slide numbers under
// the slides plus an "add slide" tab.

/** Row letter shown in the header chip: A, B, … Z, AA, AB, … (by position, top row = A). */
export function rowLetter(i: number): string {
  return i < 26 ? String.fromCharCode(65 + i) : rowLetter(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26));
}

/** Lays a carousel out again as a Story, Reel cover and/or email header, in new rows right below it. */
async function makeFormats(id: string, formats: FormatId[]) {
  const s = useStore.getState();
  const i = s.project.boards.findIndex((b) => b.id === id);
  try {
    const made = await addFormatRows(id, formats, { activate: true });
    const notes = made.flatMap((m) => m.notes);
    s.toast(`${made.map((m) => formatLabel(m.format)).join(', ')} made below row ${rowLetter(i)}. A first layout: check it before posting.${notes.length ? ` ${notes[0]}` : ''}`, 'success');
  } catch (e) {
    s.toast((e as Error).message ?? String(e), 'error');
  }
}

/** Puts a cover option's cover and closing slide into the post it was made for (one undo step). */
function putCoverOn(id: string, toId: string) {
  const s = useStore.getState();
  const L = rowLetter(s.project.boards.findIndex((b) => b.id === toId));
  try {
    const done = swapCover(id, toId);
    s.setActiveBoard(toId);
    s.toast(`Row ${L} has this ${done.parts.length > 1 ? 'cover and closing slide' : 'cover'} now. ${MOD}+Z puts the old one back.`, 'success');
  } catch (e) {
    s.toast((e as Error).message ?? String(e), 'error');
  }
}

/** Where a row stands. 'done' went out (or was marked done), 'aside' isn't being worked on, 'picked' is a chosen cover option. */
type State = 'done' | 'picked' | 'aside' | null;
export const rowState = (b: Pick<Doc, 'finished' | 'status'>): State => (b.finished ? 'done' : b.status === 'rejected' ? 'aside' : b.status === 'picked' ? 'picked' : null);

/** Marks a row done, with any failure as a toast. */
function done(id: string) {
  void markDone(id).catch((e) => useStore.getState().toast((e as Error).message ?? String(e), 'error'));
}

/** Sets a row aside (kept, dimmed) or brings it back. */
function toggleAside(id: string) {
  const s = useStore.getState();
  const i = s.project.boards.findIndex((b) => b.id === id);
  const b = s.project.boards[i];
  if (!b || b.finished) return;
  // A reason belongs to the verdict it explains.
  s.updateBoard(id, { status: b.status === 'rejected' ? null : 'rejected', statusReason: null });
}

/** The menu lines that change where a row stands, for the row header and the Rows tab. */
export function stateItems(b: Doc): MenuItem[] {
  const s = useStore.getState();
  if (b.finished)
    return [
      { label: 'Start a new post from this', fn: () => void startFromRow(b.id) },
      { label: 'Not done', kbd: `${MOD}+Enter`, fn: () => markNotDone(b.id) },
    ];
  return [
    ...(isCoverOption(b) || b.status === 'picked' ? [b.status === 'picked' ? { label: 'Clear pick', fn: () => s.updateBoard(b.id, { status: null, statusReason: null }) } : { label: 'Pick this cover', fn: () => s.updateBoard(b.id, { status: 'picked', statusReason: null }) }] : []),
    { label: 'Mark as done', kbd: `${MOD}+Enter`, fn: () => done(b.id) },
    { label: b.status === 'rejected' ? 'Bring back' : 'Set aside', kbd: `${MOD}+Backspace`, fn: () => toggleAside(b.id) },
  ];
}

// One-tap reasons for a verdict. Claude reads them (get_feedback) and, when one keeps coming up,
// offers to make it a rule of the project's brand.
// Specific enough that Spread can measure what they mean (Your taste): "Too busy" rows turn out to
// have more things on a slide, "Type too small" rows a smaller small size. Several can be ticked.
const WORKS = ['Strong idea', 'Love the type', 'Clean and calm', 'Clear hierarchy', 'Great color', 'Great crop', 'Feels like us'];
const REASONS: Record<'aside' | 'picked' | 'done', string[]> = {
  aside: ['Too busy', 'Too much text', 'Type too small', 'Hierarchy unclear', 'Colors off', 'Generic', 'Off-brand', 'Weak crop', 'Wrong tone'],
  picked: WORKS,
  done: WORKS,
};

/** Ticks a preset reason on or off, keeping the others (and any in the user's own words). */
function toggleReason(current: string | null | undefined, r: string): string | null {
  const have = splitReasons(current);
  const next = have.includes(r) ? have.filter((x) => x !== r) : [...have, r];
  return next.length ? next.join(REASON_SEP) : null;
}

// Row actions shared by the row header and the Rows tab (RowsTab.tsx).

/** Moves a board to the top row in one undo step. Never deletes or reorders the others. */
export function moveToTop(id: string) {
  const s = useStore.getState();
  s.changeProject((p) => {
    const i = p.boards.findIndex((b) => b.id === id);
    if (i <= 0) return;
    const [b] = p.boards.splice(i, 1);
    p.boards.unshift(b);
  });
  s.setActiveBoard(id);
  requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));
}

/** Makes a row active and fits it on the canvas. */
export function zoomToRow(id: string) {
  useStore.getState().setActiveBoard(id);
  requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));
}

/** Copies a row below itself (open to edit, even when the original is done) and shows the copy. */
export function duplicateRow(id: string) {
  useStore.getState().duplicateBoard(id);
  requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));
}

/** Deletes a row; a done one asks first. The last row never goes. */
export function deleteRow(id: string) {
  const s = useStore.getState();
  const i = s.project.boards.findIndex((b) => b.id === id);
  const b = s.project.boards[i];
  if (!b || s.project.boards.length < 2) return;
  if (b.finished && !window.confirm(`Row ${rowLetter(i)} "${b.name}" is done. Delete it anyway? Its copy in your library stays.`)) return;
  s.deleteBoard(id);
}

/** Renames a row; an empty name keeps the old one. */
export function renameRow(id: string, value: string) {
  const s = useStore.getState();
  const b = s.project.boards.find((x) => x.id === id);
  const v = value.trim();
  if (b && v && v !== b.name) s.updateBoard(id, { name: v });
}

/** Every tag used in the project with how many rows carry it, most used first, then A–Z. */
export function projectTags(project: Project): [string, number][] {
  const m = new Map<string, number>();
  for (const b of project.boards) for (const t of b.tags ?? []) m.set(t, (m.get(t) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/** Size of the canvas element in px (the area the HTML chrome is drawn over). */
export function useCanvasSize() {
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  useEffect(() => {
    const el = document.querySelector('.canvas-wrap') as HTMLElement | null;
    if (!el) return;
    const read = () => setSize((p) => (p.w === el.clientWidth && p.h === el.clientHeight ? p : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return size;
}

/**
 * Ids (joined by "|") of the boards at or near the viewport: the same test Canvas uses to cull Konva
 * drawing (a margin of one board height), plus one extra viewport on every side so chrome is mounted
 * before it scrolls in. The active board and `extra` ids are always included. A string, so a store
 * selector that returns it only re-renders its component when the set of boards changes, not on every
 * pan frame.
 */
export function nearBoardKey(project: Project, view: ViewState, size: { w: number; h: number }, extra?: string | null): string {
  const frames = boardFrames(project);
  const vw = size.w / view.zoom;
  const vh = size.h / view.zoom;
  const x0 = -view.panX / view.zoom - vw;
  const y0 = -view.panY / view.zoom - vh;
  const x1 = x0 + vw * 3;
  const y1 = y0 + vh * 3;
  const out: string[] = [];
  for (const b of project.boards) {
    const f = frames.get(b.id);
    const m = f ? f.h : 0;
    if (b.id === project.activeBoardId || b.id === extra || !f || (f.x - m < x1 && f.x + f.w + m > x0 && f.y - m < y1 && f.y + f.h + m > y0)) out.push(b.id);
  }
  return out.join('|');
}

/**
 * Ref for a zero-size container that follows the view with no React render per frame: pan is one CSS
 * transform, and zoom is the --z variable that sizes inside it are written in (see `cz`).
 */
export function usePanLayer() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    let z = 0;
    const apply = (v: ViewState) => {
      const st = ref.current?.style;
      if (!st) return;
      st.transform = `translate(${v.panX}px, ${v.panY}px)`;
      if (v.zoom !== z) st.setProperty('--z', String((z = v.zoom)));
    };
    apply(useStore.getState().view);
    return useStore.subscribe((s, prev) => {
      if (s.view !== prev.view) apply(s.view);
    });
  }, []);
  return ref;
}

/** A length in canvas px as it shows at the current zoom, plus fixed screen px. */
const cz = (canvas: number, screen = 0) => `calc(${canvas}px * var(--z) + ${screen}px)`;

const NO_BUSY: ReadonlySet<string> = new Set();

export default function SlideHeaders() {
  const project = useStore((s) => s.project);
  // Pan and zoom move and size the chrome in CSS. A row only re-renders when zoom changes what it shows.
  const zoom = useStore((s) => s.view.zoom);
  const size = useCanvasSize();
  const nearKey = useStore((s) => nearBoardKey(s.project, s.view, size));
  const layer = usePanLayer();
  const frames = boardFrames(project);
  const multi = project.boards.length > 1;
  const near = useMemo(() => new Set(nearKey ? nearKey.split('|') : []), [nearKey]);

  // Rows with an open menu, popover or rename field stay mounted even when panned off screen.
  const [busy, setBusy] = useState<ReadonlySet<string>>(NO_BUSY);
  const setBusyFor = useCallback((id: string, on: boolean) => {
    setBusy((prev) => {
      if (prev.has(id) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next.size ? next : NO_BUSY;
    });
  }, []);

  // Ctrl/Cmd+Enter = the active row is done, Ctrl/Cmd+Backspace = set it aside (both toggle; never delete).
  // Reads the store, not the chrome, so it works while the active row is scrolled off screen.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key !== 'Enter' && e.key !== 'Backspace') return;
      const s = useStore.getState();
      if (isTyping() || s.editingTextId || s.croppingId || s.modal) return;
      e.preventDefault();
      const i = s.project.boards.findIndex((b) => b.id === s.project.activeBoardId);
      const b = s.project.boards[i];
      const L = `Row ${rowLetter(i)}`;
      if (e.key === 'Enter') {
        if (!b.finished) return done(b.id);
        markNotDone(b.id);
        s.toast(`${L} isn't marked done any more`);
      } else if (b.finished) s.toast(`${L} is done, so it can't be set aside`);
      else {
        toggleAside(b.id);
        s.toast(b.status === 'rejected' ? `Brought row ${rowLetter(i)} back` : `Set row ${rowLetter(i)} aside`);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div ref={layer} className="pan-layer">
      {project.boards.map((b, i) => {
        if (!near.has(b.id) && !busy.has(b.id)) return null;
        const f = frames.get(b.id)!;
        return (
          <BoardChrome
            key={b.id}
            board={b}
            index={i}
            count={project.boards.length}
            fx={f.x}
            fy={f.y}
            fw={f.w}
            fh={f.h}
            active={b.id === project.activeBoardId}
            multi={multi}
            // Slide labels need vertical room; when zoomed far out with several rows, show only the board header.
            slideLabels={b.kind !== 'email' && (!multi || BOARD_GAP * zoom >= 64)}
            // The button needs its own height plus the next row's header, or the two collide.
            sectionRoom={!multi || BOARD_GAP * zoom >= 96}
            sectionLabel={f.w * zoom >= 120}
            tight={b.kind === 'email' && (f.w + EMAIL_GAP) * zoom < 280}
            setBusyFor={setBusyFor}
          />
        );
      })}
    </div>
  );
}

const BoardChrome = memo(function BoardChrome({
  board,
  index,
  count,
  fx,
  fy,
  fw,
  fh,
  active,
  multi,
  slideLabels,
  sectionRoom,
  sectionLabel,
  tight,
  setBusyFor,
}: {
  board: Doc;
  index: number;
  count: number;
  /** The board's frame in canvas px. */
  fx: number;
  fy: number;
  fw: number;
  fh: number;
  active: boolean;
  multi: boolean;
  slideLabels: boolean;
  sectionRoom: boolean;
  sectionLabel: boolean;
  tight: boolean;
  setBusyFor: (id: string, on: boolean) => void;
}) {
  const frame = { x: fx, y: fy, w: fw, h: fh };
  const s = useStore.getState;
  const [editing, setEditing] = useState<null | 'name' | 'note' | 'reason'>(null);
  const [menu, setMenu] = useState<null | { x: number; y: number }>(null);
  const [stateMenu, setStateMenu] = useState<null | { x: number; y: number }>(null);
  const [tagsAt, setTagsAt] = useState<null | { x: number; y: number }>(null);
  // Positions are relative to the pan layer, which carries the view.
  const left = cz(frame.x);
  const busy = editing !== null || !!menu || !!stateMenu || !!tagsAt;
  useEffect(() => {
    setBusyFor(board.id, busy);
  }, [busy, board.id, setBusyFor]);
  useEffect(() => () => setBusyFor(board.id, false), [board.id, setBusyFor]);
  const W = board.slideWidth;
  const isEmail = board.kind === 'email';
  const unit = board.kind === 'document' ? 'page' : 'slide';
  const addSection = isEmail && !!emailRootOf(board) && sectionRoom;
  const n = board.slides.length;
  const meta = isEmail ? `Email · ${W} wide` : board.kind === 'document' ? `Pages · ${n}` : `${isCoverOption(board) ? 'Cover option' : 'Carousel'} · ${n} slide${n === 1 ? '' : 's'}`;
  const letter = rowLetter(index);
  const state = rowState(board);
  // Why, in the user's words or ticked reasons: on the done stamp, or beside the verdict.
  const why = state === 'done' ? board.finished!.why : board.statusReason;
  const setWhy = (r: string | null) => (state === 'done' ? setDoneWhy(board.id, r) : s().updateBoard(board.id, { statusReason: r }));

  const activate = () => s().setActiveBoard(board.id);
  const zoomTo = () => zoomToRow(board.id);
  // Instagram posts: carousels and screen-size pages can be made into other formats and given their numbers.
  const social = board.kind === 'carousel' || (board.kind === 'document' && board.page?.units === 'px');
  const numbers = () => (activate(), s().set({ modal: 'post-numbers' }));
  // A row that is already 9:16 (a Story) only gets the email header.
  const offered = board.slideHeight / board.slideWidth > 1.7 ? FORMAT_IDS.filter((f) => f === 'email-header') : FORMAT_IDS;
  const formatItems: MenuItem[] = social
    ? [
        null,
        ...offered.map((f) => ({ label: `Make ${f === 'email-header' ? 'an email header' : `a ${formatLabel(f)}`}`, fn: () => void makeFormats(board.id, [f]) })),
        ...(offered.length > 1 ? [{ label: offered.length === FORMAT_IDS.length ? 'Make all three' : 'Make both', fn: () => void makeFormats(board.id, offered) }] : []),
        { label: board.performance ? 'Edit Instagram numbers…' : 'Add Instagram numbers…', fn: numbers },
      ]
    : [];
  const openMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setMenu(menu ? null : { x: r.left, y: r.bottom + 4 });
  };
  const commitText = (field: 'name' | 'note' | 'reason', value: string) => {
    const v = value.trim();
    if (field === 'reason') setWhy(v || null);
    else if (field === 'name') renameRow(board.id, v);
    else if (v !== (board.note ?? '')) s().updateBoard(board.id, { note: v || undefined });
    setEditing(null);
  };
  const editKeys = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'Enter') e.currentTarget.blur();
    if (e.key === 'Escape') setEditing(null);
  };

  // The chip's menu: what to do next, then what worked (or didn't), which is how Spread learns their taste.
  const currentWhy = () => {
    const b = s().project.boards.find((x) => x.id === board.id);
    return b?.finished ? b.finished.why : b?.statusReason;
  };
  const chipItems: MenuItem[] = state
    ? [
        ...(state === 'done'
          ? [
              { label: 'Start a new post from this', fn: () => void startFromRow(board.id) },
              ...(social || isEmail ? [{ label: 'Start from a listing link…', fn: () => openListing(board.id) }] : []),
            ]
          : [state === 'aside' ? { label: 'Bring back', fn: () => toggleAside(board.id) } : { label: 'Clear pick', fn: () => s().updateBoard(board.id, { status: null, statusReason: null }) }]),
        null,
        ...REASONS[state].map((r) => ({ label: r, checked: splitReasons(why).includes(r), keepOpen: true, fn: () => setWhy(toggleReason(currentWhy(), r)) })),
        { label: 'In my own words…', fn: () => setEditing('reason') },
        ...(state === 'done' ? [null, { label: 'Not done', fn: () => markNotDone(board.id) }] : []),
      ]
    : [];

  // A cover option made for a post that is still here and open to edit goes into it from the menu.
  const postIndex = board.coverOption?.for ? s().project.boards.findIndex((b) => b.id === board.coverOption!.for && !b.finished) : -1;
  const menuItems: MenuItem[] = [
    ...(isCoverOption(board) && postIndex >= 0 ? [{ label: `Use this cover on row ${rowLetter(postIndex)}`, fn: () => putCoverOn(board.id, board.coverOption!.for!) }, null] : []),
    { label: 'Zoom to row', kbd: 'Shift+3', fn: zoomTo },
    ...(board.kind === 'carousel' ? [{ label: 'Preview', fn: () => (activate(), s().set({ modal: 'preview' })) }] : []),
    { label: 'Duplicate as variation', kbd: `${MOD}+Alt+D`, fn: () => s().duplicateBoard(board.id) },
    ...formatItems,
    ...(isElectron
      ? [
          // The only row can't leave: a project always keeps one.
          { label: 'Move to project…', fn: () => openSwitcher({ boardId: board.id, move: true }), disabled: count < 2 },
          { label: 'Copy to project…', fn: () => openSwitcher({ boardId: board.id, move: false }) },
        ]
      : []),
    null,
    { label: 'Rename', fn: () => setEditing('name') },
    { label: board.note ? 'Edit note' : 'Add note', fn: () => setEditing('note') },
    // From the ⋯ menu, the popovers open where the menu was.
    { label: 'Tags…', fn: () => setTagsAt(menu) },
    null,
    ...stateItems(board),
    null,
    ...(multi
      ? [
          { label: 'Move to top', fn: () => moveToTop(board.id), disabled: index === 0 },
          { label: 'Move up', fn: () => s().moveBoard(board.id, -1), disabled: index === 0 },
          { label: 'Move down', fn: () => s().moveBoard(board.id, 1), disabled: index === count - 1 },
          null,
        ]
      : []),
    { label: 'Fill from a listing link…', fn: () => openListing(board.id) },
    ...(isEmail ? [{ label: 'Fill cards from listing links…', fn: () => openListingCards(board.id) }] : []),
    { label: 'Swap in a new photo set…', fn: () => openPhotoSwap(board.id) },
    { label: 'Export this row…', fn: () => (activate(), s().set({ modal: 'export' })) },
    ...(board.kind === 'email' && isElectron ? [{ label: 'Save as PDF…', fn: () => (activate(), s().set({ modal: 'pdf' })) }] : []),
    ...(isElectron
      ? [
          { label: 'Save as template…', fn: () => askSaveToLibrary({ kind: 'template', boardId: board.id, name: board.name }) },
          { label: 'Save as reference…', fn: () => askSaveToLibrary({ kind: 'reference', boardId: board.id, name: board.name }) },
        ]
      : []),
    {
      label: 'Copy row reference for Claude',
      fn: () => {
        void navigator.clipboard?.writeText(`row ${letter} "${board.name}" (boardId ${board.id})`);
        s().toast(`Copied a reference to row ${letter}`, 'success');
      },
    },
    ...(multi ? [null, { label: 'Delete row', fn: () => deleteRow(board.id), danger: true }] : []),
  ];
  return (
    <>
      <div
        className={`board-header ${active ? 'active' : ''} ${multi ? '' : 'solo'} ${isEmail ? 'beside' : ''} ${tight ? 'tight' : ''} ${state ?? ''}`}
        style={{ left, top: cz(frame.y, -32), width: isEmail ? cz(frame.w + EMAIL_GAP, -16) : `max(${cz(frame.w)}, ${multi ? 360 : 240}px)` }}
        onMouseDown={activate}
      >
        {multi ? (
          <span className="board-letter" aria-label={`Row ${letter}`}>
            {letter}
          </span>
        ) : null}
        {editing === 'name' ? (
          <input className="board-name-input" autoFocus defaultValue={board.name} onBlur={(e) => commitText('name', e.target.value)} onKeyDown={editKeys} />
        ) : (
          <Tooltip label={`${meta}\n\nDouble-click to rename`} delay={900}>
            <span className="board-name" onDoubleClick={() => setEditing('name')}>
              {board.name}
            </span>
          </Tooltip>
        )}
        {editing === 'note' ? (
          <input
            className="board-note-input"
            autoFocus
            placeholder="What is this row trying? (Enter to save)"
            defaultValue={board.note ?? ''}
            onBlur={(e) => commitText('note', e.target.value)}
            onKeyDown={editKeys}
          />
        ) : board.note ? (
          <Tooltip label={`${board.note}\n\nDouble-click to edit`} delay={400}>
            <span className="board-note" onDoubleClick={() => setEditing('note')}>
              {board.note}
            </span>
          </Tooltip>
        ) : (
          <span className="board-spacer" />
        )}
        {board.performance && (
          <Tooltip label="How it did on Instagram. Click to update the numbers.">
            <button className="board-perf" onMouseDown={(e) => e.stopPropagation()} onClick={numbers}>
              {numbersLine(board.performance)}
            </button>
          </Tooltip>
        )}
        {state &&
          (editing === 'reason' ? (
            <input className="board-note-input board-reason-input" autoFocus placeholder={state === 'aside' ? 'What was off? (Enter to save)' : 'What works? (Enter to save)'} defaultValue={why ?? ''} onBlur={(e) => commitText('reason', e.target.value)} onKeyDown={editKeys} />
          ) : (
            <Tooltip label={why || (state === 'aside' ? 'Say what was off, or bring it back' : state === 'done' ? 'Start a new post from it, or say what works' : 'Say what works')} disabled={!!stateMenu}>
              <button
                className={`board-state ${stateMenu ? 'open' : ''}`}
                aria-haspopup="menu"
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  setStateMenu(stateMenu ? null : { x: r.left, y: r.bottom + 4 });
                }}
              >
                {state !== 'aside' && <IconCheck size={11} weight="bold" />}
                {state === 'done' ? `Done ${doneDate(board.finished!.at)}` : state === 'picked' ? 'Picked' : 'Set aside'}
              </button>
            </Tooltip>
          ))}
        <Tooltip label="Row actions" disabled={!!menu}>
          <button aria-label="Row actions" className={`board-more ${menu ? 'open' : ''}`} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => (activate(), openMenu(e))}>
            <IconMore size={ICON_DENSE} />
          </button>
        </Tooltip>
      </div>
      {menu && <Menu at={menu} items={menuItems} onClose={() => setMenu(null)} className="board-menu" />}
      {stateMenu && state && <Menu at={stateMenu} items={chipItems} onClose={() => setStateMenu(null)} className="board-menu" />}
      {tagsAt && <TagsPopover boardId={board.id} at={tagsAt} onClose={() => setTagsAt(null)} />}
      {/* Slide numbers sit under the slides; slide actions live in the canvas right-click menu. */}
      {slideLabels &&
        board.slides.map((sl, i) => (
          <div key={sl.id} className="slide-header" style={{ left: cz(frame.x + i * W), top: cz(frame.y + frame.h, 8), width: cz(W) }}>
            <Tooltip label={`Double-click to zoom to this ${unit}`} delay={900}>
              <span
                className="slide-label"
                onDoubleClick={() => {
                  activate();
                  requestAnimationFrame(() => window.dispatchEvent(new CustomEvent('spread:zoom-slide', { detail: i })));
                }}
              >
                {i + 1}
              </span>
            </Tooltip>
          </div>
        ))}
      {addSection && (
        <button
          className="add-section"
          style={{ left, top: cz(frame.y + frame.h, 12), width: cz(frame.w) }}
          onClick={() => {
            activate();
            window.dispatchEvent(new Event('spread:sections'));
          }}
        >
          <IconPlus size={ICON_DENSE} />
          {sectionLabel && 'Add section'}
        </button>
      )}
      {!isEmail && (
        <Tooltip label={`Add ${unit}`} side="right">
          <button
            className="add-slide"
            aria-label={`Add ${unit}`}
            style={{ left: cz(frame.x + frame.w, 16), top: cz(frame.y), height: cz(frame.h) }}
            onClick={() => {
              activate();
              s().insertSlide(s().doc.slides.length - 1);
            }}
          >
            <IconPlus size={18} />
          </button>
        </Tooltip>
      )}
    </>
  );
});

/** Closes a popover on Escape, a click outside (the popover stops its own mousedowns) or window blur. */
function usePopoverDismiss(onClose: () => void) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('mousedown', onClose);
    window.addEventListener('blur', onClose);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onClose);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [onClose]);
}

/**
 * A row's tags: removable chips, a field that adds on Enter or comma, and the project's other tags
 * as suggestions. Tags are metadata, so this works on a done row too.
 */
export function TagsPopover({ boardId, at, onClose }: { boardId: string; at: { x: number; y: number }; onClose: () => void }) {
  const project = useStore((s) => s.project);
  const board = project.boards.find((b) => b.id === boardId);
  const [text, setText] = useState('');
  usePopoverDismiss(onClose);
  useEffect(() => {
    if (!board) onClose();
  }, [board, onClose]);
  const all = useMemo(() => projectTags(project), [project]);
  if (!board) return null;
  const tags = board.tags ?? [];
  const full = tags.length >= MAX_TAGS;
  const q = cleanTag(text);
  const suggestions = all.filter(([t]) => !tags.includes(t) && (!q || t.includes(q))).slice(0, 8);
  const save = (next: string[]) => useStore.getState().updateBoard(boardId, { tags: next });
  const addMany = (raw: string[]) => {
    const next = cleanTags([...tags, ...raw]);
    if (next.length !== tags.length) save(next);
  };
  return (
    <Floating x={at.x} y={at.y} anchor="top-left" interactive zIndex={150} margin={8}>
      <div className="tags-pop" role="dialog" aria-label={`Tags for ${board.name}`} onMouseDown={(e) => e.stopPropagation()}>
        <div className="tags-pop-label">Tags</div>
        {tags.length > 0 && (
          <div className="tags-pop-chips">
            {tags.map((t) => (
              <span key={t} className="tag-chip">
                {t}
                <button type="button" className="tag-chip-x" aria-label={`Remove tag ${t}`} onClick={() => save(tags.filter((x) => x !== t))}>
                  <IconClose size={10} weight="bold" />
                </button>
              </span>
            ))}
          </div>
        )}
        <input
          className="tags-pop-input"
          autoFocus
          aria-label="Add a tag"
          placeholder={full ? `${MAX_TAGS} tags at most` : 'Add a tag (Enter or comma)'}
          disabled={full}
          value={text}
          spellCheck={false}
          onChange={(e) => {
            const v = e.target.value;
            if (!v.includes(',')) return setText(v);
            const parts = v.split(',');
            addMany(parts.slice(0, -1));
            setText(parts[parts.length - 1]);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') return;
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              if (q) addMany([q]);
              setText('');
            } else if (e.key === 'Backspace' && !text && tags.length) save(tags.slice(0, -1));
          }}
        />
        {suggestions.length > 0 && !full && (
          <div className="tags-pop-suggest" aria-label="Tags used in this project">
            {suggestions.map(([t, n]) => (
              <button
                key={t}
                type="button"
                className="tag-suggest"
                title={`${n} row${n === 1 ? '' : 's'}`}
                onClick={() => {
                  addMany([t]);
                  setText('');
                }}
              >
                <IconPlus size={10} weight="bold" />
                {t}
              </button>
            ))}
          </div>
        )}
      </div>
    </Floating>
  );
}
