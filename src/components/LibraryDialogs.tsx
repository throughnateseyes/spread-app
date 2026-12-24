import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { useBrands } from '../brand';
import { overlayFromLibrary } from '../overlay';
import { createFromTemplate, deleteLibraryItem, insertSavedSection, saveReference, saveTemplate, useLibrary, type ReferenceMeta, type Saved } from '../library';
import { native } from '../platform';
import { useStore } from '../store';
import type { BoardKind } from '../types';
import { findOriginal, startFromReference } from '../doneShelf';
import { kindLabel, openInTab } from '../workspace';
import { Button, EmptyState, IconButton, Modal, Segmented } from '../ui/controls';
import { IconArrowLeft, IconBookmark, IconFolder, IconImage, IconSearch, IconTrash } from '../ui/icons';
import './library.css';

// Saving to the design library (a board or email section as a template, a board as a reference)
// and the Library dialog that lists what's saved. See src/library.ts.

type Prompt = { kind: 'template' | 'section' | 'reference'; boardId: string; sectionId?: string; name: string };

export const useLibraryPrompt = create<{ prompt: Prompt | null }>(() => ({ prompt: null }));
export const askSaveToLibrary = (prompt: Prompt) => useLibraryPrompt.setState({ prompt });

const TITLES = { template: 'Save as template', section: 'Save section as template', reference: 'Save as reference' };

export function SaveToLibraryDialog() {
  const prompt = useLibraryPrompt((s) => s.prompt);
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setName(prompt?.name ?? '');
    setText('');
    setError(null);
  }, [prompt]);
  if (!prompt) return null;
  const close = () => useLibraryPrompt.setState({ prompt: null });
  const isRef = prompt.kind === 'reference';

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (isRef) await saveReference({ boardId: prompt.boardId, name, why: text });
      else await saveTemplate({ boardId: prompt.boardId, sectionId: prompt.sectionId, name, description: text });
      useStore.getState().toast(isRef ? `Saved “${name}” as a reference` : `Saved “${name}” to your templates`, 'success');
      close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={TITLES[prompt.kind]}
      onClose={close}
      width={460}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button primary onClick={save} disabled={busy || !name.trim() || (isRef && !text.trim())}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </>
      }
    >
      <label className="lib-field">
        <span className="em-label">Name</span>
        <div className="field">
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !isRef && name.trim() && void save()} />
        </div>
      </label>
      <label className="lib-field">
        <span className="em-label">{isRef ? 'What makes it good?' : 'Description (optional)'}</span>
        <textarea
          className="brands-text"
          rows={isRef ? 4 : 2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            isRef
              ? 'e.g. Photo cover with the hook set low, calendar-style dates on grain paper, a dark finale with a soft CTA.'
              : prompt.kind === 'section'
                ? 'When to use this section'
                : 'When to start from this'
          }
        />
      </label>
      <p className="hint">
        {isRef
          ? 'Claude looks at your references before designing something similar, and follows what you say makes them work.'
          : prompt.kind === 'section'
            ? 'It will be in the Section menu of every email, and Claude can use it. Its photos and fonts are saved with it.'
            : 'It will be in New board for every project, and Claude can start from it. Its photos and fonts are saved with it.'}
      </p>
      {error && <div className="hint em-error">{error}</div>}
    </Modal>
  );
}

const thumbs = new Map<string, Promise<string | null>>();

/** The object URL for a picture in the library folder (read through the desktop app, once). */
function useLibraryUrl(path: string | undefined, on = true) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!path || !native || !on) return;
    let live = true;
    if (!thumbs.has(path)) {
      thumbs.set(
        path,
        native
          .readFile(path)
          .then((f) => URL.createObjectURL(new Blob([f.data as BlobPart], { type: 'image/jpeg' })))
          .catch(() => {
            thumbs.delete(path);
            return null;
          }),
      );
    }
    void thumbs.get(path)!.then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [path, on]);
  return url;
}

/** A picture from the library folder, read through the desktop app. */
export function LibraryThumb({ path, className = '' }: { path?: string; className?: string }) {
  const url = useLibraryUrl(path);
  return <div className={`lib-thumb ${className}`}>{url ? <img src={url} alt="" /> : <IconImage size={16} />}</div>;
}

/** True once the element has come within a screenful of the viewport: pictures load only then. */
function useNear<T extends Element>() {
  const ref = useRef<T>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = ref.current;
    if (near || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: '480px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  return [ref, near] as const;
}

function CardPicture({ path }: { path?: string }) {
  const [ref, near] = useNear<HTMLSpanElement>();
  const url = useLibraryUrl(path, near);
  return (
    <span className="lib-pic" ref={ref}>
      {url ? <img src={url} alt="" draggable={false} /> : <IconImage size={16} />}
    </span>
  );
}

function Shot({ path, alt }: { path: string; alt: string }) {
  const url = useLibraryUrl(path);
  return url ? (
    <img className="lib-shot" src={url} alt={alt} />
  ) : (
    <div className="lib-shot lib-shot-wait">
      <IconImage size={16} />
    </div>
  );
}

// ---------- the Done shelf ----------

type Ref = Saved<ReferenceMeta>;
type KindFilter = 'all' | BoardKind;
const KIND_CHIPS: { value: KindFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'carousel', label: kindLabel('carousel') },
  { value: 'email', label: kindLabel('email') },
  { value: 'document', label: kindLabel('document') },
];

/** When a design was marked done, else when it was saved (older ones: the file's own time). */
const refDate = (r: Ref) => r.finishedAt ?? r.createdAt ?? r.savedAt ?? 0;
const monthOf = (at: number) =>
  at
    ? new Date(at).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric',
      })
    : 'Undated';
const shortDate = (at: number) =>
  at
    ? new Date(at).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
      })
    : '';
const longDate = (at: number) =>
  at
    ? new Date(at).toLocaleDateString('en-US', {
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      })
    : 'Unknown date';
const fromProject = (r: Ref) => r.source?.projectName ?? r.project ?? '';
/** The card's picture: a carousel's or pages' first slide, an email's top (the strip, top-left anchored). */
const coverOf = (r: Ref) => (r.boardKind === 'email' ? r.images[0] : (r.images[1] ?? r.images[0]));
/** The preview's pictures: every slide render, or the whole strip for an email and for single slides. */
const shotsOf = (r: Ref) => (r.boardKind === 'email' || r.images.length < 2 ? r.images.slice(0, 1) : r.images.slice(1));
const NO_SOURCE = 'This was saved before Spread kept track of the row it came from.';
/** What makes it good. Older ones carry the row's own note here, which already has its own line. */
export const whyOf = (r: Ref) => (r.why && r.why !== r.note ? r.why : '');

/** Starts a new post from a done one, with any trouble as a toast. */
export async function startNew(r: Ref): Promise<boolean> {
  const { toast } = useStore.getState();
  try {
    const made = await startFromReference(r);
    if (!made.photos) toast(`The row “${r.name}” came from is gone, so its photos are too. The layout is here with empty photo places.`);
    return true;
  } catch (e) {
    toast(`Couldn't start from it: ${(e as Error).message}`, 'error');
    return false;
  }
}

function matches(r: Ref, words: string[]) {
  if (!words.length) return true;
  const hay = [r.name, r.why, r.note, fromProject(r), r.project, monthOf(refDate(r)), kindLabel(r.boardKind)].filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

function ReferencePreview({ r, onBack }: { r: Ref; onBack: () => void }) {
  const files = shotsOf(r);
  const email = r.boardKind === 'email';
  return (
    <div className="lib-view">
      <div className="lib-view-head">
        <Button onClick={onBack} title="Back to the gallery" shortcut="Esc">
          <IconArrowLeft size={14} /> Back
        </Button>
        <strong>{r.name}</strong>
      </div>
      <div className="lib-view-body">
        <div className={`lib-pics ${email ? 'col' : 'row'}`} tabIndex={0} aria-label={`${r.name}: ${files.length > 1 ? `${files.length} slides` : 'picture'}`}>
          {files.map((f) => (
            <Shot key={f} path={`${r.dir}/${f}`} alt={`${r.name}${files.length > 1 ? `, ${f.replace(/\.jpe?g$/i, '')}` : ''}`} />
          ))}
        </div>
        <div className="lib-info">
          <section>
            <span className="lib-label">{r.finishedAt ? 'Done' : 'Saved'}</span>
            <span className="lib-fact">{longDate(refDate(r))}</span>
          </section>
          <section>
            <span className="lib-label">From</span>
            <span className="lib-fact">{fromProject(r) || 'Unknown project'}</span>
          </section>
          <section>
            <span className="lib-label">Size</span>
            <span className="lib-fact">
              {kindLabel(r.boardKind)} · {r.size}
            </span>
          </section>
          {whyOf(r) && (
            <section>
              <span className="lib-label">Why it works</span>
              <p>{whyOf(r)}</p>
            </section>
          )}
          {r.note && (
            <section>
              <span className="lib-label">Note</span>
              <p>{r.note}</p>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function ReferenceGallery({
  refs,
  query,
  setQuery,
  kind,
  setKind,
  setOpenId,
  onStart,
  busy,
}: {
  refs: Ref[];
  query: string;
  setQuery: (q: string) => void;
  kind: KindFilter;
  setKind: (k: KindFilter) => void;
  setOpenId: (id: string | null) => void;
  onStart: (r: Ref) => void;
  busy: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = useMemo(() => refs.filter((r) => (kind === 'all' || r.boardKind === kind) && matches(r, words)).sort((a, b) => refDate(b) - refDate(a)), [refs, kind, query]); // eslint-disable-line react-hooks/exhaustive-deps
  const groups = useMemo(() => {
    const out: { month: string; items: Ref[] }[] = [];
    for (const r of shown) {
      const month = monthOf(refDate(r));
      const last = out[out.length - 1];
      if (last?.month === month) last.items.push(r);
      else out.push({ month, items: [r] });
    }
    return out;
  }, [shown]);

  // Arrow keys move to the card nearest in that direction.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
    const cur = (e.target as HTMLElement).closest<HTMLElement>('.lib-ref');
    if (!keys.includes(e.key) || !cur || e.altKey || e.metaKey || e.ctrlKey) return;
    const cards = [...(scroller.current?.querySelectorAll<HTMLElement>('.lib-ref') ?? [])];
    const i = cards.indexOf(cur);
    let next: HTMLElement | undefined;
    if (e.key === 'ArrowLeft') next = cards[i - 1];
    else if (e.key === 'ArrowRight') next = cards[i + 1];
    else {
      const a = cur.getBoundingClientRect();
      const down = e.key === 'ArrowDown';
      const rows = cards.map((c) => ({ c, b: c.getBoundingClientRect() })).filter(({ b }) => (down ? b.top > a.bottom - 4 : b.bottom < a.top + 4));
      if (rows.length) {
        // The nearest row, then the card in it closest across.
        const edge = down ? Math.min(...rows.map(({ b }) => b.top)) : Math.max(...rows.map(({ b }) => b.top));
        next = rows.filter(({ b }) => Math.abs(b.top - edge) < 4).sort((x, y) => Math.abs(x.b.left - a.left) - Math.abs(y.b.left - a.left))[0]?.c;
      } else if (!down) {
        e.preventDefault();
        document.querySelector<HTMLInputElement>('.lib-search input')?.focus();
        return;
      }
    }
    e.preventDefault();
    next?.focus();
  };

  if (refs.length === 0) {
    return (
      <EmptyState icon={<IconBookmark size={28} weight="light" />} title="Nothing done yet">
        Export a whole post or email and it lands here, whichever project it's in. Then you can start the next one from it.
      </EmptyState>
    );
  }
  return (
    <>
      <div className="lib-bar">
        <label className="field lib-search">
          <IconSearch size={14} />
          <input
            autoFocus
            value={query}
            aria-label="Search done work"
            placeholder="Search name, project or month"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                scroller.current?.querySelector<HTMLElement>('.lib-ref')?.focus();
              }
            }}
          />
        </label>
        <div className="lib-chips" role="group" aria-label="Kind">
          {KIND_CHIPS.map((c) => (
            <button key={c.value} type="button" className={`lib-chip${kind === c.value ? ' on' : ''}`} aria-pressed={kind === c.value} onClick={() => setKind(c.value)}>
              {c.label}
            </button>
          ))}
        </div>
        <span className="lib-count" aria-live="polite">
          {shown.length === refs.length ? `${refs.length} design${refs.length === 1 ? '' : 's'}` : `${shown.length} of ${refs.length}`}
        </span>
      </div>
      <div className="lib-scroll" ref={scroller} onKeyDown={onKeyDown}>
        {shown.length === 0 ? (
          <EmptyState
            icon={<IconSearch size={28} weight="light" />}
            title="Nothing matches"
            actions={
              <Button
                onClick={() => {
                  setQuery('');
                  setKind('all');
                }}
              >
                Clear search
              </Button>
            }
          >
            Try fewer words, or another kind.
          </EmptyState>
        ) : (
          groups.map((g) => (
            <section key={g.month}>
              <h3 className="lib-month">{g.month}</h3>
              <div className="lib-tiles">
                {g.items.map((r) => (
                  <div key={r.id} className="lib-ref-cell">
                  <button
                    type="button"
                    className={`lib-ref${focusId === r.id ? ' on' : ''}`}
                    data-ref-id={r.id}
                    aria-label={`${r.name}, ${shortDate(refDate(r))}${fromProject(r) ? `, from ${fromProject(r)}` : ''}`}
                    onFocus={() => setFocusId(r.id)}
                    onClick={() => setOpenId(r.id)}
                  >
                    <CardPicture path={coverOf(r) ? `${r.dir}/${coverOf(r)}` : undefined} />
                    <span className="lib-tile-text">
                      <strong>{r.name}</strong>
                      <span>
                        {shortDate(refDate(r))}
                        {fromProject(r) ? ` · ${fromProject(r)}` : ''}
                      </span>
                      {whyOf(r) && <span className="lib-why">{whyOf(r)}</span>}
                    </span>
                  </button>
                  {native && (
                    <Button className="lib-ref-start" disabled={busy} onClick={() => onStart(r)} title="Start a new post from this, in the open project">
                      Start from this
                    </Button>
                  )}
                  </div>
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </>
  );
}

export function LibraryDialog() {
  const close = () => useStore.getState().set({ modal: null });
  const [tab, setTab] = useState<'templates' | 'references'>('references');
  const { templates, references } = useLibrary();
  const onEmail = useStore((s) => s.doc.kind === 'email');
  const brands = useBrands((s) => s.brands);
  const brandName = (id: string | null) => (id ? (brands.find((b) => b.id === id)?.name ?? id) : 'No brand');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<KindFilter>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lastOpen = useRef<string | null>(null);
  const preview = tab === 'references' && openId ? (references.find((r) => r.id === openId) ?? null) : null;
  if (openId) lastOpen.current = openId;

  // Escape steps back from the preview first; the dialog's own Escape handler only sees it once
  // the preview is closed (this listener runs first, in the capture phase, and marks the event handled).
  const inPreview = !!preview;
  useEffect(() => {
    if (!inPreview) return;
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setOpenId(null);
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [inPreview]);

  // Back in the gallery, the card you came from has focus again.
  const wasPreview = useRef(false);
  useEffect(() => {
    if (wasPreview.current && !inPreview && tab === 'references' && lastOpen.current) {
      const id = lastOpen.current;
      requestAnimationFrame(() => document.querySelector<HTMLElement>(`.lib-ref[data-ref-id="${CSS.escape(id)}"]`)?.focus());
    }
    wasPreview.current = inPreview;
  }, [inPreview, tab]);

  // A reference that disappears (trashed) takes its preview with it.
  useEffect(() => {
    if (openId && !references.some((r) => r.id === openId)) setOpenId(null);
  }, [references, openId]);

  const use = async (id: string) => {
    const s = useStore.getState();
    try {
      await createFromTemplate(id, { photoIds: s.traySelection });
      close();
    } catch (e) {
      s.toast(`Couldn't use the template: ${(e as Error).message}`, 'error');
    }
  };

  const insert = async (id: string) => {
    const s = useStore.getState();
    try {
      await insertSavedSection(id, {
        afterSelection: true,
        photoIds: s.traySelection,
      });
      close();
    } catch (e) {
      s.toast(`Couldn't insert the section: ${(e as Error).message}`, 'error');
    }
  };

  const remove = async (kindOf: 'templates' | 'references', id: string, name: string) => {
    if (!window.confirm(`Move “${name}” to the Trash?`)) return;
    try {
      await deleteLibraryItem(kindOf, id);
    } catch (e) {
      useStore.getState().toast(`Couldn't delete: ${(e as Error).message}`, 'error');
    }
  };

  const useAsOverlay = async (r: Ref) => {
    const s = useStore.getState();
    setBusy(true);
    try {
      await overlayFromLibrary(s.project.activeBoardId, r.id);
      close();
    } catch (e) {
      s.toast(`Couldn't use it as an overlay: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const openOriginal = async (r: Ref) => {
    if (!r.source) return;
    const toast = useStore.getState().toast;
    setBusy(true);
    try {
      const at = await findOriginal(r);
      if (!at) return void toast(`Couldn't find the row this came from. Its project (“${r.source.projectName}”) may be in the Trash.`, 'error');
      if (useStore.getState().filePath !== at.path && !(await openInTab(at.path))) return; // the switch says why it failed
      useStore.getState().setActiveBoard(at.boardId);
      close();
      requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));
    } catch (e) {
      toast(`Couldn't open the original: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const start = async (r: Ref) => {
    setBusy(true);
    if (await startNew(r)) close();
    setBusy(false);
  };

  const footer = preview ? (
    <>
      {native && (
        <Button onClick={() => void native!.reveal(preview.dir)} title="Show its folder in Finder">
          <IconFolder size={14} /> Show in Finder
        </Button>
      )}
      <Button onClick={() => void remove('references', preview.id, preview.name)} title="Take it off the shelf. The row stays in its project.">
        <IconTrash size={14} /> Move to Trash
      </Button>
      <span style={{ flex: 1 }} />
      <Button disabled={busy} onClick={() => void useAsOverlay(preview)} title="Show it over the active row, to compare">
        Use as overlay
      </Button>
      <Button disabled={busy || !preview.source} onClick={() => void openOriginal(preview)} title={preview.source ? 'Open the row this came from' : NO_SOURCE}>
        Open the original
      </Button>
      <Button primary disabled={busy} onClick={() => void start(preview)} title="Makes a new row in the open project. This one stays as it is.">
        {busy ? 'One moment…' : 'Start a new post from this'}
      </Button>
    </>
  ) : undefined;

  return (
    <Modal title="Library" onClose={close} width={960} footer={footer}>
      <div className="lib-shell">
        {!preview && (
          <Segmented
            value={tab}
            onChange={(t) => {
              setTab(t);
              setOpenId(null);
            }}
            options={[
              { value: 'references', label: `Done (${references.length})` },
              { value: 'templates', label: `Templates (${templates.length})` },
            ]}
          />
        )}
        {tab === 'references' ? (
          preview ? (
            <ReferencePreview r={preview} onBack={() => setOpenId(null)} />
          ) : (
            <ReferenceGallery refs={references} query={query} setQuery={setQuery} kind={kind} setKind={setKind} setOpenId={setOpenId} onStart={(r) => void start(r)} busy={busy} />
          )
        ) : templates.length === 0 ? (
          <EmptyState icon={<IconBookmark size={28} weight="light" />} title="No templates yet">
            Open a board’s ⋯ menu and choose Save as template. Email sections save from their right-click menu.
          </EmptyState>
        ) : (
          <div className="lib-scroll">
            <div className="lib-tiles">
              {templates.map((t) => (
                <div key={t.id} className="lib-tpl">
                  {t.scope === 'section' ? <span className="lib-pic lib-section">Section</span> : <CardPicture path={t.thumb ? `${t.dir}/${t.thumb}` : undefined} />}
                  <div className="lib-tile-text">
                    <strong>{t.name}</strong>
                    <span>
                      {kindLabel(t.boardKind)} · {brandName(t.brandId)} · {new Date(t.createdAt).toLocaleDateString()}
                    </span>
                    {t.description && <span className="lib-why">{t.description}</span>}
                  </div>
                  <div className="lib-tpl-actions">
                    {t.scope === 'board' && <Button onClick={() => void use(t.id)}>Use</Button>}
                    {t.scope === 'section' && (
                      <Button disabled={!onEmail} title={onEmail ? 'Add it to this email' : 'Select an email board first'} onClick={() => void insert(t.id)}>
                        Insert
                      </Button>
                    )}
                    {native && (
                      <IconButton title="Show in Finder" onClick={() => void native!.reveal(t.dir)}>
                        <IconFolder size={16} />
                      </IconButton>
                    )}
                    <IconButton title="Move to Trash" onClick={() => void remove('templates', t.id, t.name)}>
                      <IconTrash size={16} />
                    </IconButton>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        {!preview && (
          <p className="hint lib-note">
            <IconBookmark size={12} /> Saved in your Spread folder (~/.spread), so every project can use them.
          </p>
        )}
      </div>
    </Modal>
  );
}
