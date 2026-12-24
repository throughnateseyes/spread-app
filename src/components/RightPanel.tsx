import { RepeatSection, canRepeat, repeatCard } from './RepeatDialog';
import { openListingCards } from './ListingCardsDialog';
import { CaptionSection, ListingRows, isSocial } from './PostSection';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MOD, useLayout, useStore } from '../store';
import { absoluteBox, inAutoLayout, type LayoutMap } from '../layout';
import { findNode, findParent, pathTo } from '../tree';
import { LINK_ISSUE_TEXT, linkIssue, nodeLink, normaliseLink, setNodeLink } from '../links';
import { LinksPanel } from './LinksPanel';
import { cardOf, labelOf } from '../email/linkmap';
import { linkWholeCard } from './LinkEditor';
import { photoSharpness } from '../sharpness';
import { layerLabel } from '../labels';
import { ExtrasSection } from './ExtrasSection';
import { GradientField } from './GradientField';
import { BUNDLED_FONTS, SYSTEM_FONTS, WEIGHTS, fontWeights, nearestWeight, queryInstalledFonts, uploadedFonts, type FontOption } from '../fonts';
import { pickFonts, pickReplacement } from '../importer';
import { Button, ColorField, IconButton, NumberField, PanelRow, Row, Section, Segmented, Select, Slider, SwatchContext, Toggle, parseColor, toColor } from '../ui/controls';
import { dotColors, resolveFamily, useActiveBrand } from '../brand';
import { SpaceField, StylesRow, TextStyleField } from './StylesPanel';
import { OverlaySection } from './OverlayPanel';
import { fallbackStack, isWebSafe } from '../email/html';
import { Tooltip } from '../ui/Tooltip';
import { Menu, useMenuButton, type MenuItem } from '../ui/Menu';
import { useLastChange } from './HistoryTab';
import { SendChecklist } from './SendChecklist';
import { PictureAddressSection } from './PictureAddress';
import { PhoneLayoutSection } from './PhoneLayoutSection';
import {
  ICON_DENSE,
  IconAlignBottom,
  IconAlignCenterH,
  IconAlignCenterV,
  IconAlignLeft,
  IconAlignRight,
  IconAlignTop,
  IconAutoLayoutColumn,
  IconAutoLayoutRow,
  IconClose,
  IconCrop,
  IconDirectionColumn,
  IconDirectionRow,
  IconDistributeH,
  IconDistributeV,
  IconEllipse,
  IconFrame,
  IconGapH,
  IconGapV,
  IconImage,
  IconItalic,
  IconLink,
  IconLetterSpacing,
  IconLineHeight,
  IconMinus,
  IconMore,
  IconOpacity,
  IconZoomFit,
  IconPaddingH,
  IconPaddingV,
  IconPlus,
  IconRadius,
  IconRect,
  IconChevronDown,
  IconReset,
  IconRotation,
  IconStrikethrough,
  IconText,
  IconTextAlignCenter,
  IconTextAlignJustify,
  IconTextAlignLeft,
  IconTextAlignRight,
  IconUnderline,
  IconFonts,
  type Icon,
} from '../ui/icons';
import { FORMAT_PRESETS, PAGE_PRESETS, type Box, type Doc, type FrameNode, type ImageNode, type Paint, type SceneNode, type Sizing, type TextNode } from '../types';
import './panels.css';

const D = ICON_DENSE;

export default function RightPanel() {
  const selection = useStore((s) => s.selection);
  const nodes = useStore((s) => s.doc.nodes);
  const selNodes = useMemo(() => selection.map((id) => findNode(nodes, id)).filter((n): n is SceneNode => !!n), [selection, nodes]);
  const brand = useActiveBrand();
  // Strong colors first, so the field's three dots show the brand, not its paper tones.
  const swatches = useMemo(() => (brand ? dotColors(brand, brand.colors.length) : []), [brand]);
  return (
    <SwatchContext.Provider value={swatches}>
      <div className="panel right">
        <div className="tabs" role="tablist">
          <button role="tab" aria-selected="true" className="on">
            Design
          </button>
        </div>
        <SendChecklist />
        <div className="panel-scroll design">{selNodes.length ? <SelectionPanel sel={selNodes} /> : <DocumentPanel />}</div>
      </div>
    </SwatchContext.Provider>
  );
}

// ---------------- helpers ----------------

function same<T>(list: SceneNode[], get: (n: SceneNode) => T): T | 'mixed' {
  const first = get(list[0]);
  return list.every((n) => get(n) === first) ? first : 'mixed';
}

function numOrMixed(v: unknown): number | 'mixed' {
  return typeof v === 'number' ? v : 'mixed';
}

interface Geo {
  node: SceneNode;
  abs: Box;
  box: Box;
  parent: FrameNode | null;
  auto: boolean;
}

function geometry(nodes: SceneNode[], layout: LayoutMap, sel: SceneNode[]): Geo[] {
  const out: Geo[] = [];
  for (const n of sel) {
    const abs = absoluteBox(layout, pathTo(nodes, n.id));
    const box = layout.get(n.id);
    if (!abs || !box) continue;
    const parent = findParent(nodes, n.id);
    out.push({ node: n, abs, box, parent, auto: inAutoLayout(parent) });
  }
  return out;
}

// ---------------- document ----------------

/** An email's subject and preview text: what the inbox shows before anyone opens it. */
function InboxSection() {
  const doc = useStore((s) => s.doc);
  const meta = doc.email ?? {};
  const set = (patch: Partial<NonNullable<typeof doc.email>>) => useStore.getState().updateBoard(doc.id, { email: { ...meta, ...patch } });
  const subject = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const focus = () => subject.current?.focus();
    window.addEventListener('spread:focus-subject', focus);
    return () => window.removeEventListener('spread:focus-subject', focus);
  }, []);
  const count = (v: string | undefined, max: number) => {
    const n = v?.length ?? 0;
    return <span className={`inbox-count ${n > max ? 'warn' : ''}`}>{n}/{max}</span>;
  };
  return (
    <Section title="Inbox">
      <label className="inbox-field">
        <span className="inbox-label">Subject {count(meta.subject, 60)}</span>
        <div className="field">
          <input ref={subject} value={meta.subject ?? ''} placeholder="What makes them open it" onChange={(e) => set({ subject: e.target.value })} />
        </div>
      </label>
      <label className="inbox-field">
        <span className="inbox-label">Preview text {count(meta.preheader, 90)}</span>
        <div className="field">
          <input value={meta.preheader ?? ''} placeholder="The line after the subject" onChange={(e) => set({ preheader: e.target.value })} />
        </div>
      </label>
    </Section>
  );
}

/** The link on the selected layers. Email only: nothing else exports links. */
function LinkSection({ sel, upd }: { sel: SceneNode[]; upd: (fn: (n: SceneNode) => void, key?: string) => void }) {
  const nodes = useStore((s) => s.doc.nodes);
  const value = same(sel, (n) => nodeLink(n));
  const on = value !== undefined;
  const mixed = value === 'mixed';
  const url = mixed || value === undefined ? '' : value;
  const issue = on && !mixed ? linkIssue(url) : null;
  const set = (v: string | null, key?: string) => upd((n) => setNodeLink(n, v), key);
  // A link on a frame covers everything inside it, so say so rather than offer an empty field.
  const inherited = !on && sel.length === 1 ? pathTo(nodes, sel[0].id).slice(0, -1).reverse().map((id) => findNode(nodes, id)!).find((p) => nodeLink(p)) : undefined;
  // A photo or price inside a listing: one click links the whole card instead, so all of it opens the page.
  const card = sel.length === 1 && !inherited && !mixed ? cardOf(pathTo(nodes, sel[0].id).slice(0, -1).map((id) => findNode(nodes, id)!), sel[0]) : null;
  const wholeCard = card && card.id !== sel[0].id && nodeLink(card) === undefined ? card : null;
  return (
    <Section
      title="Link"
      actions={
        on ? (
          <IconButton className="small" title="Remove link" onClick={() => set(null)}>
            <IconMinus size={D} />
          </IconButton>
        ) : (
          <IconButton className="small" title="Add link" onClick={() => set('')}>
            <IconPlus size={D} />
          </IconButton>
        )
      }
    >
      {on && (
        <>
          <div className="field">
            <IconLink size={D} />
            <input
              value={url}
              placeholder={mixed ? 'Mixed' : 'https://…'}
              spellCheck={false}
              onChange={(e) => set(e.target.value, 'link')}
              onBlur={(e) => {
                const next = normaliseLink(e.target.value);
                if (next !== e.target.value) set(next, 'link');
              }}
            />
          </div>
          {issue && <p className="link-issue">{LINK_ISSUE_TEXT[issue]}</p>}
        </>
      )}
      {inherited && <p className="link-empty">Linked through {inherited.name.replace(/\s*\[[^\]]*\]/g, '').trim()}.</p>}
      {wholeCard && (
        <button
          className="link-btn link-whole"
          title="Every part of the card opens the link: photo, words and the space between"
          onClick={() => {
            linkWholeCard(wholeCard.id, url);
            useStore.getState().select([wholeCard.id]);
          }}
        >
          <IconLink size={D} /> {on ? 'Move the link to the whole card' : 'Link the whole card'} ({labelOf(wholeCard)})
        </button>
      )}
    </Section>
  );
}

function DocumentPanel() {
  const doc = useStore((s) => s.doc);
  const change = useStore((s) => s.change);
  const setSlideCount = useStore((s) => s.setSlideCount);
  const [open, setOpen] = useState({ perSlide: false, reference: false, custom: false });
  const toggle = (k: keyof typeof open) => () => setOpen({ ...open, [k]: !open[k] });
  const preset = FORMAT_PRESETS.find((p) => p.w === doc.slideWidth && p.h === doc.slideHeight)?.id ?? 'custom';
  const custom = open.custom || preset === 'custom';
  const g = doc.grid;
  const email = doc.kind === 'email';
  const social = isSocial(doc);
  const overridden = doc.slides.some((sl) => sl.background);
  const perSlide = doc.slides.length > 1 && (open.perSlide || overridden);
  const unitLabel = doc.kind === 'document' ? 'page' : 'slide';

  return (
    <>
      {doc.kind === 'document' && <PageSection />}
      {doc.kind === 'carousel' && (
        <Section title="Carousel">
          <Select
            title="Format"
            value={custom ? 'custom' : preset}
            options={[...FORMAT_PRESETS.map((p) => ({ value: p.id, label: `${p.label} · ${p.w}×${p.h}` })), { value: 'custom', label: 'Custom size' }]}
            onChange={(v) => {
              const p = FORMAT_PRESETS.find((x) => x.id === v);
              setOpen({ ...open, custom: !p });
              if (p)
                change((d) => {
                  d.slideWidth = p.w;
                  d.slideHeight = p.h;
                });
            }}
          />
          {custom && (
            <div className="grid2">
              <NumberField label="W" title="Slide width" value={doc.slideWidth} min={100} max={4000} precision={0} onChange={(v, k) => change((d) => void (d.slideWidth = Math.round(v)), k ?? 'doc-w')} />
              <NumberField label="H" title="Slide height" value={doc.slideHeight} min={100} max={4000} precision={0} onChange={(v, k) => change((d) => void (d.slideHeight = Math.round(v)), k ?? 'doc-h')} />
            </div>
          )}
          <NumberField label="Slides" title="Number of slides" value={doc.slides.length} min={1} max={40} precision={0} onChange={(v) => setSlideCount(Math.round(v))} />
          {doc.slides.length > 20 && <div className="hint warn">Instagram carousels max out at 20 slides.</div>}
        </Section>
      )}
      {email && (
        <Section title="Email">
          <Button className="block" onClick={() => void window.dispatchEvent(new Event('spread:sections'))}>
            <IconPlus size={ICON_DENSE} /> Add section
          </Button>
        </Section>
      )}

      {email && <InboxSection />}
      {social && <CaptionSection />}
      {email && <LinksPanel />}

      <Section title="Background">
        <ColorField value={doc.background} onChange={(c, k) => change((d) => void (d.background = c), k ?? 'doc-bg')} />
        {perSlide && (
          <div className="slide-bgs">
            {doc.slides.map((sl, i) => (
              <div key={sl.id} className="slide-bg-row">
                <span className="muted">
                  {unitLabel === 'page' ? 'Page' : 'Slide'} {i + 1}
                </span>
                {sl.background ? (
                  <>
                    <ColorField value={sl.background} onChange={(c, k) => change((d) => void (d.slides[i].background = c), k ?? 'slide-bg-' + i)} />
                    <IconButton className="small" title="Use the default background" onClick={() => change((d) => void (d.slides[i].background = null))}>
                      <IconClose size={12} />
                    </IconButton>
                  </>
                ) : (
                  <Tooltip label={`Give this ${unitLabel} its own background`} side="left">
                    <button className="link-btn" onClick={() => change((d) => void (d.slides[i].background = doc.background))}>
                      Same as the rest
                    </button>
                  </Tooltip>
                )}
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title="More">
        <div className="panel-rows">
          {(social || email) && <ListingRows />}
          {email && <PanelRow label="Fill cards from listing links" title="Price, address, details, link and photo, read from the listing pages" onClick={() => openListingCards()} />}
          {doc.slides.length > 1 && !email && !overridden && <PanelRow label={`Background per ${unitLabel}`} open={open.perSlide} onClick={toggle('perSlide')} />}
          <PanelRow label="Compare with a reference" title="Fade a past design over this one, or measure the difference" value={doc.overlay?.name} open={open.reference} onClick={toggle('reference')} />
          <StylesRow />
          {!email && (
            <div className="panel-row plain">
              <span className="panel-row-label">Layout grid</span>
              <Toggle checked={g.visible} onChange={(v) => change((d) => void (d.grid.visible = v))} title="Show layout grid" shortcut={`${MOD}+'`} />
            </div>
          )}
        </div>
        {!email && g.visible && <LayoutGridFields />}
      </Section>
      {(open.reference || doc.overlay) && <OverlaySection />}
    </>
  );
}

/** Page size, count, margins and baseline grid for document boards (any medium). */
function PageSection() {
  const doc = useStore((s) => s.doc);
  const change = useStore((s) => s.change);
  const setSlideCount = useStore((s) => s.setSlideCount);
  const page = doc.page ?? { units: 'pt' as const, margins: { t: 54, r: 54, b: 54, l: 54 }, baseline: 0 };
  const u = page.units;
  const W = doc.slideWidth;
  const H = doc.slideHeight;
  const preset = PAGE_PRESETS.find((p) => (p.w === W && p.h === H) || (p.w === H && p.h === W))?.id ?? 'custom';
  const inches = u === 'pt' ? ` · ${+(W / 72).toFixed(2)} × ${+(H / 72).toFixed(2)} in` : '';
  const setPage = (fn: (p: NonNullable<Doc['page']>) => void, key?: string) =>
    change((d) => {
      const p = d.page ?? { units: 'pt', margins: { t: 54, r: 54, b: 54, l: 54 }, baseline: 0 };
      fn(p);
      d.page = p;
      // The layout grid shows the margins.
      d.grid.columns.margin = p.margins.l;
      d.grid.rows.margin = p.margins.t;
    }, key);
  const margin = (side: 't' | 'r' | 'b' | 'l', title: string) => (
    <NumberField label={side.toUpperCase()} title={`${title} margin (${u})`} value={page.margins[side]} min={0} max={Math.min(W, H) / 2} precision={1} onChange={(v, k) => setPage((p) => void (p.margins[side] = v), k ?? 'pm-' + side)} />
  );
  return (
    <Section title="Pages">
      <Select
        title="Page size"
        value={preset}
        options={[...PAGE_PRESETS.map((p) => ({ value: p.id, label: `${p.label} · ${p.size}` })), { value: 'custom', label: 'Custom' }]}
        onChange={(v) => {
          const p = PAGE_PRESETS.find((x) => x.id === v);
          if (!p) return;
          const land = W > H;
          change((d) => {
            [d.slideWidth, d.slideHeight] = land && p.h > p.w ? [p.h, p.w] : [p.w, p.h];
            d.page = { ...(d.page ?? page), units: p.group === 'Print' ? 'pt' : 'px' };
          });
        }}
      />
      <div className="grid2">
        <NumberField label="W" title={`Page width (${u})`} value={W} min={36} max={4000} precision={1} onChange={(v, k) => change((d) => void (d.slideWidth = v), k ?? 'doc-w')} />
        <NumberField label="H" title={`Page height (${u})`} value={H} min={36} max={4000} precision={1} onChange={(v, k) => change((d) => void (d.slideHeight = v), k ?? 'doc-h')} />
      </div>
      <div className="grid2">
        <NumberField label="Pages" title="Number of pages" value={doc.slides.length} min={1} max={40} precision={0} onChange={(v) => setSlideCount(Math.round(v))} />
        <Button onClick={() => change((d) => void ([d.slideWidth, d.slideHeight] = [d.slideHeight, d.slideWidth]))} title="Swap width and height">
          {W > H ? 'Landscape' : 'Portrait'} ⇄
        </Button>
      </div>
      {u === 'pt' && <div className="hint">Points, 72 per inch{inches}</div>}
      <div className="sub-label">Margins</div>
      <div className="grid2">
        {margin('t', 'Top')}
        {margin('b', 'Bottom')}
        {margin('l', 'Left')}
        {margin('r', 'Right')}
      </div>
      <NumberField label="Baseline" title={`Baseline grid step (${u}); 0 = off. The layout check flags text that starts off it.`} value={page.baseline} min={0} max={48} precision={1} onChange={(v, k) => setPage((p) => void (p.baseline = v), k ?? 'pb')} />
    </Section>
  );
}

/** Column / row settings, shown only while the layout grid is on. */
function LayoutGridFields() {
  const g = useStore((s) => s.doc.grid);
  const change = useStore((s) => s.change);
  return (
    <>
      <div className="sub-label">
        <IconAutoLayoutRow size={12} /> Columns
      </div>
      <div className="grid3">
        <NumberField label="#" title="Columns" value={g.columns.count} min={0} max={48} precision={0} onChange={(v, k) => change((d) => void (d.grid.columns.count = Math.round(v)), k ?? 'gc')} />
        <NumberField label={<IconGapH size={D} />} title="Gutter" value={g.columns.gutter} min={0} precision={0} onChange={(v, k) => change((d) => void (d.grid.columns.gutter = v), k ?? 'gg')} />
        <NumberField label={<IconPaddingH size={D} />} title="Margin" value={g.columns.margin} min={0} precision={0} onChange={(v, k) => change((d) => void (d.grid.columns.margin = v), k ?? 'gm')} />
      </div>
      <div className="sub-label">
        <IconAutoLayoutColumn size={12} /> Rows
      </div>
      <div className="grid3">
        <NumberField label="#" title="Rows" value={g.rows.count} min={0} max={48} precision={0} onChange={(v, k) => change((d) => void (d.grid.rows.count = Math.round(v)), k ?? 'rc')} />
        <NumberField label={<IconGapV size={D} />} title="Gutter" value={g.rows.gutter} min={0} precision={0} onChange={(v, k) => change((d) => void (d.grid.rows.gutter = v), k ?? 'rg')} />
        <NumberField label={<IconPaddingV size={D} />} title="Margin" value={g.rows.margin} min={0} precision={0} onChange={(v, k) => change((d) => void (d.grid.rows.margin = v), k ?? 'rm')} />
      </div>
      <ColorField value={g.color} onChange={(c, k) => change((d) => void (d.grid.color = c), k ?? 'grid-color')} />
    </>
  );
}

// ---------------- selection ----------------

const TYPE_ICON: Record<SceneNode['type'], Icon> = { image: IconImage, text: IconText, rect: IconRect, ellipse: IconEllipse, frame: IconFrame };

function SelectionPanel({ sel }: { sel: SceneNode[] }) {
  const nodes = useStore((s) => s.doc.nodes);
  const doc = useStore((s) => s.doc);
  const updateNodes = useStore((s) => s.updateNodes);
  const layout = useLayout();
  const geo = useMemo(() => geometry(nodes, layout, sel), [nodes, layout, sel]);
  const ids = sel.map((n) => n.id);
  const upd = (fn: (n: SceneNode) => void, key?: string) => updateNodes(ids, fn, key);
  const type = same(sel, (n) => n.type);
  const single = sel.length === 1 ? sel[0] : null;
  const TitleIcon = !single ? null : single.type === 'frame' && single.layout !== 'none' ? (single.layout === 'column' ? IconAutoLayoutColumn : IconAutoLayoutRow) : TYPE_ICON[single.type];

  return (
    <>
      <Section
        title={
          <span className="selection-head-title">
            {TitleIcon && <TitleIcon size={D} />}
            <span className="ellipsis">{single ? layerLabel(single) : `${sel.length} layers`}</span>
          </span>
        }
        actions={<SelectionMenu sel={sel} upd={upd} />}
      />
      {single && <RepeatSection node={single} />}
      <AlignSection geo={geo} doc={doc} />
      <LayoutSection geo={geo} upd={upd} />
      {type === 'text' && <TextSection sel={sel as TextNode[]} upd={upd} doc={doc} />}
      {type === 'image' && <ImageSection sel={sel as ImageNode[]} geo={geo} upd={upd} doc={doc} />}
      {(type === 'rect' || type === 'ellipse') && <ShapeSection sel={sel} upd={upd} />}
      {type === 'frame' && <FrameSection sel={sel as FrameNode[]} upd={upd} />}
      {doc.kind === 'email' && <LinkSection sel={sel} upd={upd} />}
      <PictureAddressSection sel={sel} />
      {doc.kind === 'email' && <PhoneLayoutSection sel={sel} upd={upd} />}
      <ExtrasSection key={ids.join()} sel={sel} upd={upd} />
    </>
  );
}

/** Everything you do to a layer now and then, behind one button. */
function SelectionMenu({ sel, upd }: { sel: SceneNode[]; upd: (fn: (n: SceneNode) => void, key?: string) => void }) {
  const { wrapSelectionInFrame: wrap, ungroup } = useStore.getState();
  const nodes = useStore((s) => s.doc.nodes);
  const { at, close, triggerProps } = useMenuButton();
  const single = sel.length === 1 ? sel[0] : null;
  const changed = useLastChange(single);
  const images = sel.every((n) => n.type === 'image') ? (sel as ImageNode[]) : null;
  const frames = sel.every((n) => n.type === 'frame') ? (sel as FrameNode[]) : null;
  const flip = (k: 'flipX' | 'flipY', label: string) => {
    const on = images!.every((n) => n[k]);
    return { label, checked: on, fn: () => upd((n) => void (n.type === 'image' && (n[k] = !on))) };
  };
  const clips = !!frames?.every((n) => n.clip);
  const items: MenuItem[] = [
    ...(images ? [flip('flipX', 'Flip horizontal'), flip('flipY', 'Flip vertical'), null] : []),
    ...(frames ? [{ label: 'Clip content', checked: clips, fn: () => upd((n) => void (n.type === 'frame' && (n.clip = !clips))) }, null] : []),
    { label: 'Frame selection', kbd: `${MOD}+Alt+G`, fn: () => wrap(false) },
    { label: 'Add auto layout', kbd: 'Shift+A', fn: () => wrap(true) },
    ...(single?.type === 'frame' ? [{ label: 'Ungroup', kbd: `${MOD}+Shift+G`, fn: () => ungroup(single.id) }] : []),
    ...(canRepeat(nodes, single) ? [{ label: 'Repeat this card…', fn: () => repeatCard(single!.id) }] : []),
    ...(changed ? [null, changed] : []),
  ];
  return (
    <>
      <Tooltip label="More" disabled={!!at}>
        <button className={`icon-btn small ${at ? 'open' : ''}`} aria-label="More for this layer" {...triggerProps}>
          <IconMore size={D} />
        </button>
      </Tooltip>
      {at && <Menu at={at} items={items} onClose={close} />}
    </>
  );
}

function AlignSection({ geo, doc }: { geo: Geo[]; doc: Doc }) {
  const updateNodes = useStore((s) => s.updateNodes);
  const free = geo.filter((g) => !g.auto);
  // Inside a stack the stack decides, so there is nothing to align.
  if (!free.length) return null;
  const W = doc.slideWidth;
  const H = doc.slideHeight;
  let target: Box = { x: 0, y: 0, w: W, h: H };
  if (free.length === 1) {
    const a = free[0].abs;
    const i = Math.max(0, Math.min(doc.slides.length - 1, Math.floor((a.x + a.w / 2) / W)));
    target = { x: i * W, y: 0, w: W, h: H };
  } else if (free.length > 1) {
    const x0 = Math.min(...free.map((g) => g.abs.x));
    const y0 = Math.min(...free.map((g) => g.abs.y));
    const x1 = Math.max(...free.map((g) => g.abs.x + g.abs.w));
    const y1 = Math.max(...free.map((g) => g.abs.y + g.abs.h));
    target = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  const deltas = (f: (g: Geo) => { dx?: number; dy?: number }) => {
    const m = new Map(free.map((g) => [g.node.id, f(g)]));
    updateNodes([...m.keys()], (n) => {
      const d = m.get(n.id)!;
      n.x += d.dx ?? 0;
      n.y += d.dy ?? 0;
    });
  };
  const align = (k: 'l' | 'ch' | 'r' | 't' | 'cv' | 'b') =>
    deltas((g) => {
      const a = g.abs;
      if (k === 'l') return { dx: target.x - a.x };
      if (k === 'ch') return { dx: target.x + target.w / 2 - (a.x + a.w / 2) };
      if (k === 'r') return { dx: target.x + target.w - (a.x + a.w) };
      if (k === 't') return { dy: target.y - a.y };
      if (k === 'cv') return { dy: target.y + target.h / 2 - (a.y + a.h / 2) };
      return { dy: target.y + target.h - (a.y + a.h) };
    });
  const distribute = (axis: 'x' | 'y') => {
    const dim = axis === 'x' ? 'w' : 'h';
    const sorted = [...free].sort((a, b) => a.abs[axis] - b.abs[axis]);
    const first = sorted[0].abs;
    const last = sorted[sorted.length - 1].abs;
    const total = last[axis] + last[dim] - first[axis];
    const sizes = sorted.reduce((s, g) => s + g.abs[dim], 0);
    const gap = (total - sizes) / (sorted.length - 1);
    let cursor = first[axis];
    const m = new Map<string, number>();
    for (const g of sorted) {
      m.set(g.node.id, cursor - g.abs[axis]);
      cursor += g.abs[dim] + gap;
    }
    updateNodes([...m.keys()], (n) => {
      if (axis === 'x') n.x += m.get(n.id)!;
      else n.y += m.get(n.id)!;
    });
  };
  const to = free.length === 1 ? ' to slide' : '';
  const btn = (t: string, I: Icon, fn: () => void) => (
    <IconButton title={t} onClick={fn}>
      <I />
    </IconButton>
  );
  return (
    <div className="align-bar" role="toolbar" aria-label="Align">
      {btn(`Align left${to}`, IconAlignLeft, () => align('l'))}
      {btn(`Align horizontal centers${to}`, IconAlignCenterH, () => align('ch'))}
      {btn(`Align right${to}`, IconAlignRight, () => align('r'))}
      {btn(`Align top${to}`, IconAlignTop, () => align('t'))}
      {btn(`Align vertical centers${to}`, IconAlignCenterV, () => align('cv'))}
      {btn(`Align bottom${to}`, IconAlignBottom, () => align('b'))}
      {free.length > 2 && (
        <>
          <span className="sep" />
          {btn('Distribute horizontal spacing', IconDistributeH, () => distribute('x'))}
          {btn('Distribute vertical spacing', IconDistributeV, () => distribute('y'))}
        </>
      )}
    </div>
  );
}

const SIZING_LABEL: Record<Sizing, string> = { fixed: 'Fixed', hug: 'Hug', fill: 'Fill' };

function sizingOptions(n: SceneNode, auto: boolean, axis: 'H' | 'V') {
  const opts: Sizing[] = ['fixed'];
  if (n.type === 'text' || (n.type === 'frame' && n.layout !== 'none')) opts.push('hug');
  if (auto) opts.push('fill');
  // Never leave out the one it has (e.g. 'fill' after leaving auto layout).
  const cur = axis === 'H' ? n.sizingH : n.sizingV;
  if (!opts.includes(cur)) opts.push(cur);
  return opts;
}

/** Fixed, Hug or Fill, inside the width or height it decides. */
function SizingMode({ node, auto, axis, onChange }: { node: SceneNode; auto: boolean; axis: 'H' | 'V'; onChange: (v: Sizing) => void }) {
  const opts = sizingOptions(node, auto, axis);
  if (opts.length < 2) return null;
  const cur = axis === 'H' ? node.sizingH : node.sizingV;
  return (
    <span className="field-mode">
      {cur !== 'fixed' && <span>{SIZING_LABEL[cur]}</span>}
      <IconChevronDown size={10} />
      <select aria-label={axis === 'H' ? 'Horizontal resizing' : 'Vertical resizing'} value={cur} onChange={(e) => onChange(e.target.value as Sizing)}>
        {opts.map((o) => (
          <option key={o} value={o}>
            {SIZING_LABEL[o]}
          </option>
        ))}
      </select>
    </span>
  );
}

type Rounded = Extract<SceneNode, { radius: number }>;
const hasRadius = (n: SceneNode): n is Rounded => n.type !== 'text' && n.type !== 'ellipse';

function LayoutSection({ geo, upd }: { geo: Geo[]; upd: (fn: (n: SceneNode) => void, key?: string) => void }) {
  if (!geo.length) return null;
  const allAuto = geo.every((g) => g.auto);
  const sameV = (f: (g: Geo) => number): number | 'mixed' => {
    const v = f(geo[0]);
    return geo.every((g) => Math.abs(f(g) - v) < 0.01) ? v : 'mixed';
  };
  const absOf = new Map(geo.map((g) => [g.node.id, g]));
  const setAbs = (axis: 'x' | 'y', v: number, k?: string) =>
    upd((n) => {
      const g = absOf.get(n.id);
      if (!g || g.auto) return;
      n[axis] += v - g.abs[axis];
    }, k);
  const setSize = (dim: 'w' | 'h', v: number, k?: string) =>
    upd((n) => {
      n[dim] = Math.max(1, v);
      if (dim === 'w') n.sizingH = 'fixed';
      else n.sizingV = 'fixed';
    }, k);
  const g0 = geo[0];
  const single = geo.length === 1;
  const layers = geo.map((g) => g.node);
  const opacity = same(layers, (n) => n.opacity);
  const setSizing = (axis: 'H' | 'V', v: Sizing) =>
    upd((n) => {
      const g = absOf.get(n.id);
      if (axis === 'H') {
        if (v === 'fixed' && g) n.w = g.box.w;
        n.sizingH = v;
      } else {
        if (v === 'fixed' && g) n.h = g.box.h;
        n.sizingV = v;
      }
    });
  return (
    <Section title="Layout">
      <div className="grid2">
        {!allAuto && (
          <>
            <NumberField label="X" title="X position" value={sameV((g) => g.abs.x)} onChange={(v, k) => setAbs('x', v, k ?? 'pos-x')} />
            <NumberField label="Y" title="Y position" value={sameV((g) => g.abs.y)} onChange={(v, k) => setAbs('y', v, k ?? 'pos-y')} />
          </>
        )}
        <NumberField label="W" title="Width" value={sameV((g) => g.box.w)} min={1} onChange={(v, k) => setSize('w', v, k ?? 'size-w')} end={single && <SizingMode node={g0.node} auto={g0.auto} axis="H" onChange={(v) => setSizing('H', v)} />} />
        <NumberField label="H" title="Height" value={sameV((g) => g.box.h)} min={1} onChange={(v, k) => setSize('h', v, k ?? 'size-h')} end={single && <SizingMode node={g0.node} auto={g0.auto} axis="V" onChange={(v) => setSizing('V', v)} />} />
      </div>
      <div className="grid3">
        <NumberField label={<IconOpacity size={D} />} title="Opacity" value={opacity === 'mixed' ? 'mixed' : Math.round(opacity * 100)} min={0} max={100} suffix="%" precision={0} onChange={(v, k) => upd((n) => void (n.opacity = v / 100), k ?? 'opacity')} />
        <NumberField label={<IconRotation size={D} />} title="Rotation" value={numOrMixed(same(layers, (n) => n.rotation))} suffix="°" onChange={(v, k) => upd((n) => void (n.rotation = ((v % 360) + 360) % 360), k ?? 'rot')} />
        {layers.every(hasRadius) && (
          <NumberField label={<IconRadius size={D} />} title="Corner radius" value={numOrMixed(same(layers, (n) => (n as Rounded).radius))} min={0} precision={0} onChange={(v, k) => upd((n) => void (hasRadius(n) && (n.radius = v)), k ?? 'radius')} />
        )}
      </div>
    </Section>
  );
}

// ---------------- text ----------------

let installedCache: FontOption[] = [];
const UPLOAD = '__upload';
const INSTALLED = '__installed';

function TextSection({ sel, upd, doc }: { sel: TextNode[]; upd: (fn: (n: SceneNode) => void, key?: string) => void; doc: Doc }) {
  const [installed, setInstalled] = useState<FontOption[]>(installedCache);
  const brand = useActiveBrand();
  const t = (fn: (n: TextNode) => void, key?: string) => upd((n) => n.type === 'text' && fn(n), key);
  const family = same(sel, (n) => (n as TextNode).fontFamily);
  const fontOpts = useMemo(() => {
    const opts: { value: string; label: string; group: string }[] = [];
    const seen = new Set<string>();
    const add = (list: FontOption[], group: string) =>
      list.forEach((f) => {
        if (seen.has(f.family)) return;
        seen.add(f.family);
        opts.push({ value: f.family, label: f.label, group });
      });
    // The project's brand fonts come first.
    if (brand) add(brand.fonts.map((f) => ({ family: resolveFamily(f.family), label: f.role ? `${f.family} · ${f.role}` : f.family, source: 'uploaded' as const })), brand.name);
    add(BUNDLED_FONTS, 'Bundled');
    add(uploadedFonts(doc), 'Uploaded');
    add(SYSTEM_FONTS, 'System');
    add(installed, 'Installed');
    if (family !== 'mixed' && !seen.has(family)) opts.unshift({ value: family, label: family, group: 'Current' });
    if (family === 'mixed') opts.unshift({ value: 'mixed', label: 'Mixed', group: 'Current' });
    if (!installed.length) opts.push({ value: INSTALLED, label: 'Show fonts on this computer…', group: 'More' });
    opts.push({ value: UPLOAD, label: 'Upload font files…', group: 'More' });
    return opts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.assets, installed, family, brand]);
  const loadInstalled = async () => {
    const list = await queryInstalledFonts();
    installedCache = list;
    setInstalled(list);
    if (!list.length) useStore.getState().toast('Installed fonts aren’t available here. Upload font files instead.', 'error');
  };
  const v = <K extends keyof TextNode>(k: K) => same(sel, (n) => (n as TextNode)[k]);
  const weight = v('fontWeight');
  const italic = v('italic') === true;
  // Only offer weights the font really has; a weight it lacks (set before) stays listed, flagged.
  const available = family === 'mixed' ? null : fontWeights(family as string, doc);
  const weightOpts = WEIGHTS.filter((w) => !available || available.includes(w.value));
  if (typeof weight === 'number' && !weightOpts.some((w) => w.value === weight)) {
    const known = WEIGHTS.find((w) => w.value === weight);
    weightOpts.push({ value: weight, label: `${known?.label ?? weight} (not in this font)` });
    weightOpts.sort((a, b) => a.value - b.value);
  }
  const lh = v('lineHeight');
  // Case, decoration, italic and justify sit behind the sliders button, and stay in view while any is used.
  const [details, setDetails] = useState(false);
  const special = sel.some((n) => (n as TextNode).uppercase || (n as TextNode).italic || (n as TextNode).decoration !== 'none' || (n as TextNode).align === 'justify');

  return (
    <Section title="Text">
      <TextStyleField sel={sel} />
      <Select
        title="Font family"
        value={family as string}
        options={fontOpts}
        onChange={(f) => {
          if (f === UPLOAD) pickFonts();
          else if (f === INSTALLED) void loadInstalled();
          else if (f !== 'mixed')
            t((n) => {
              n.fontFamily = f;
              n.fontWeight = nearestWeight(fontWeights(f, doc), n.fontWeight);
            });
        }}
      />
      {doc.kind === 'email' && family !== 'mixed' && !isWebSafe(family as string) && (
        <div className="hint">Most inboxes won't have this font, so they'll show {fallbackStack(family as string).split(', ')[0].replace(/'/g, '')}. Check it in Preview.</div>
      )}
      <Select
        title="Font weight"
        value={weight === 'mixed' ? 'mixed' : (weight as number)}
        options={weight === 'mixed' ? [{ value: 'mixed' as const, label: 'Mixed' }, ...weightOpts] : weightOpts}
        onChange={(w) => w !== 'mixed' && t((n) => void (n.fontWeight = w))}
      />
      <div className="grid3">
        <NumberField label={<IconText size={D} />} title="Font size" value={numOrMixed(v('fontSize'))} min={1} precision={1} onChange={(x, k) => t((n) => void (n.fontSize = x), k ?? 'fs')} />
        <NumberField
          label={<IconLineHeight size={D} />}
          title="Line height"
          value={typeof lh === 'number' ? Math.round(lh * 100) : 'mixed'}
          suffix="%"
          min={30}
          precision={0}
          onChange={(x, k) => t((n) => void (n.lineHeight = x / 100), k ?? 'lh')}
        />
        <NumberField label={<IconLetterSpacing size={D} />} title="Letter spacing" value={numOrMixed(v('letterSpacing'))} suffix="%" step={0.5} precision={1} onChange={(x, k) => t((n) => void (n.letterSpacing = x), k ?? 'ls')} />
      </div>
      <Row>
        <Segmented
          value={v('align') === 'mixed' ? null : (v('align') as TextNode['align'])}
          onChange={(a) => t((n) => void (n.align = a))}
          options={[
            { value: 'left', label: <IconTextAlignLeft size={D} />, title: 'Align left' },
            { value: 'center', label: <IconTextAlignCenter size={D} />, title: 'Align center' },
            { value: 'right', label: <IconTextAlignRight size={D} />, title: 'Align right' },
            ...(details || special ? [{ value: 'justify' as const, label: <IconTextAlignJustify size={D} />, title: 'Justify' }] : []),
          ]}
        />
        {!special && (
          <IconButton title="Case, italic, underline" active={details} onClick={() => setDetails(!details)}>
            <IconFonts size={D} />
          </IconButton>
        )}
      </Row>
      {(details || special) && (
        <Row>
          <Segmented
            value={v('uppercase') === 'mixed' ? null : v('uppercase') ? 'upper' : 'normal'}
            onChange={(c) => t((n) => void (n.uppercase = c === 'upper'))}
            options={[
              { value: 'normal', label: 'Aa', title: 'As typed' },
              { value: 'upper', label: 'AA', title: 'Uppercase' },
            ]}
          />
          <IconButton title="Italic" active={italic} onClick={() => t((n) => void (n.italic = !italic))}>
            <IconItalic size={D} />
          </IconButton>
          {(['underline', 'line-through'] as const).map((d) => {
            const on = v('decoration') === d;
            return (
              <IconButton key={d} title={d === 'underline' ? 'Underline' : 'Strikethrough'} active={on} onClick={() => t((n) => void (n.decoration = on ? 'none' : d))}>
                {d === 'underline' ? <IconUnderline size={D} /> : <IconStrikethrough size={D} />}
              </IconButton>
            );
          })}
        </Row>
      )}
      <ColorField value={v('fill') === 'mixed' ? '#888888' : (v('fill') as string)} onChange={(c, k) => t((n) => void (n.fill = c), k ?? 'text-fill')} />
    </Section>
  );
}

// ---------------- image ----------------

function ImageSection({ sel, geo, upd, doc }: { sel: ImageNode[]; geo: Geo[]; upd: (fn: (n: SceneNode) => void, key?: string) => void; doc: Doc }) {
  const set = useStore((s) => s.set);
  const im = (fn: (n: ImageNode) => void, key?: string) => upd((n) => n.type === 'image' && fn(n), key);
  const single = sel.length === 1 ? sel[0] : null;
  const asset = single?.assetId ? doc.assets[single.assetId] : null;
  const fit = same(sel, (n) => (n as ImageNode).fit);
  const zoom = same(sel, (n) => (n as ImageNode).crop.zoom);
  const W = doc.slideWidth;
  const H = doc.slideHeight;
  const geoById = new Map(geo.map((g) => [g.node.id, g]));
  const cropped = sel.some((n) => n.crop.zoom !== 1 || n.crop.cx !== 0.5 || n.crop.cy !== 0.5);
  const singleGeo = single ? geoById.get(single.id) : undefined;
  const sharp = single && singleGeo ? photoSharpness(single, singleGeo.abs.w, singleGeo.abs.h, asset, doc) : null;

  const place = (span: 1 | 2 | 'all') =>
    im((n) => {
      const g = geoById.get(n.id);
      if (!g || g.auto) return;
      const slides = doc.slides.length;
      let i = Math.max(0, Math.min(slides - 1, Math.floor((g.abs.x + g.abs.w / 2) / W)));
      let count = span === 'all' ? slides : span;
      if (span === 2 && i + 2 > slides) i = Math.max(0, slides - 2);
      if (span === 'all') i = 0;
      count = Math.min(count, slides - i);
      n.x += i * W - g.abs.x;
      n.y += 0 - g.abs.y;
      n.w = count * W;
      n.h = H;
      n.rotation = 0;
      n.sizingH = 'fixed';
      n.sizingV = 'fixed';
    });

  return (
    <Section title="Photo">
      <Row>
        <Segmented
          value={fit === 'mixed' ? null : (fit as 'fill' | 'fit')}
          onChange={(f) => im((n) => void (n.fit = f))}
          options={[
            { value: 'fill', label: 'Fill', title: 'Cover the frame (crop)' },
            { value: 'fit', label: 'Fit', title: 'Show the whole photo' },
          ]}
        />
        {single?.assetId && (
          <IconButton title="Edit crop" shortcut="Enter" onClick={() => set({ croppingId: single.id, editingTextId: null })}>
            <IconCrop size={D} />
          </IconButton>
        )}
        {cropped && (
          <IconButton title="Reset crop" onClick={() => im((n) => void (n.crop = { zoom: 1, cx: 0.5, cy: 0.5 }))}>
            <IconReset size={D} />
          </IconButton>
        )}
      </Row>
      <Slider label="Zoom" value={zoom === 'mixed' ? 1 : (zoom as number)} min={1} max={5} step={0.01} reset={1} onChange={(z, k) => im((n) => void (n.crop.zoom = Math.max(1, z)), k ?? 'crop-zoom')} />
      {single && (
        <Button className="block" onClick={() => pickReplacement(single.id)} title={asset ? `${asset.name}, ${asset.width} × ${asset.height}` : undefined}>
          {asset ? 'Replace photo…' : 'Choose photo…'}
        </Button>
      )}
      {sharp?.soft && (
        <div className="hint warn">
          {sharp.label[0].toUpperCase() + sharp.label.slice(1)}: {sharp.dpi !== null ? 'below 150 dpi, so it will print soft.' : 'enlarged past its own pixels, so it will look soft.'}
        </div>
      )}
      {geo.some((g) => !g.auto) && (
          <div className="grid3">
            <Button onClick={() => place(1)} title="Full-bleed on the slide it's on">
              Fit slide
            </Button>
            <Button onClick={() => place(2)} title="Span this slide and the next">
              Span 2
            </Button>
            <Button onClick={() => place('all')} title="One panorama across every slide">
              Span all
            </Button>
          </div>
      )}
    </Section>
  );
}

// ---------------- shapes & frames ----------------

function PaintField({ paint, onChange }: { paint: Paint; onChange: (p: Paint, key?: string) => void }) {
  return (
    <>
      <Segmented
        value={paint.kind === 'solid' ? 'solid' : 'gradient'}
        onChange={(k) => {
          if (k === 'gradient' && paint.kind === 'solid') {
            const { hex } = parseColor(paint.color);
            onChange({ kind: 'linear', angle: 180, from: toColor(hex, 0), to: toColor(hex, 0.85) });
          } else if (k === 'solid' && paint.kind !== 'solid') {
            onChange({ kind: 'solid', color: paint.kind === 'mesh' ? paint.points[0].color : paint.to });
          }
        }}
        options={[
          { value: 'solid', label: 'Solid' },
          { value: 'gradient', label: 'Gradient' },
        ]}
      />
      {paint.kind === 'solid' ? <ColorField value={paint.color} onChange={(c, k) => onChange({ kind: 'solid', color: c }, k ?? 'paint')} /> : <GradientField paint={paint} onChange={onChange} />}
    </>
  );
}

function ShapeSection({ sel, upd }: { sel: SceneNode[]; upd: (fn: (n: SceneNode) => void, key?: string) => void }) {
  const first = sel[0];
  if (first.type !== 'rect' && first.type !== 'ellipse') return null;
  const sh = (fn: (n: SceneNode & { type: 'rect' | 'ellipse' }) => void, key?: string) => upd((n) => (n.type === 'rect' || n.type === 'ellipse') && fn(n), key);
  return (
    <Section title="Fill">
      <PaintField paint={first.fill} onChange={(p, k) => sh((n) => void (n.fill = structuredClone(p)), k)} />
    </Section>
  );
}

function FrameSection({ sel, upd }: { sel: FrameNode[]; upd: (fn: (n: SceneNode) => void, key?: string) => void }) {
  const f0 = sel[0];
  const fr = (fn: (n: FrameNode) => void, key?: string) => upd((n) => n.type === 'frame' && fn(n), key);
  const auto = f0.layout !== 'none';
  const row = f0.layout === 'row';
  const [expandPad, setExpandPad] = useState(false);
  const p = f0.padding;
  const padIndividual = expandPad || p.l !== p.r || p.t !== p.b;
  const pad = (sides: ('t' | 'r' | 'b' | 'l')[], label: ReactNode, title: string) => (
    <SpaceField key={title} label={label} title={title} slots={sides} sel={sel} onChange={(x, k) => fr((n) => sides.forEach((side) => (n.padding[side] = x)), k ?? 'pad-' + sides.join(''))} />
  );
  return (
    <>
      <Section
        title="Auto layout"
        actions={
          auto ? (
            <IconButton className="small" title="Remove auto layout" onClick={() => fr((n) => void ((n.layout = 'none'), n.sizingH === 'hug' && (n.sizingH = 'fixed'), n.sizingV === 'hug' && (n.sizingV = 'fixed')))}>
              <IconMinus size={D} />
            </IconButton>
          ) : (
            <IconButton
              className="small"
              title="Add auto layout"
              shortcut="Shift+A"
              onClick={() => {
                // Same as Shift+A: keep each frame's children where they are.
                const s = useStore.getState();
                for (const f of sel) s.addAutoLayout(f.id);
              }}
            >
              <IconPlus size={D} />
            </IconButton>
          )
        }
      >
        {auto ? (
          <>
            <div className="auto-grid">
              <AlignMatrix frame={f0} onChange={(justify, alignItems) => fr((n) => ((n.justify = justify), (n.alignItems = alignItems)))} />
              <div className="auto-grid-side">
                <Segmented
                  value={f0.layout as 'row' | 'column'}
                  onChange={(l) => fr((n) => void (n.layout = l))}
                  options={[
                    { value: 'row', label: <IconDirectionRow size={D} />, title: 'Horizontal' },
                    { value: 'column', label: <IconDirectionColumn size={D} />, title: 'Vertical' },
                  ]}
                />
                <SpaceField
                  label={row ? <IconGapH size={D} /> : <IconGapV size={D} />}
                  title={row ? 'Horizontal gap between items' : 'Vertical gap between items'}
                  slots={['gap']}
                  sel={sel}
                  onChange={(x, k) => fr((n) => ((n.gap = x), n.justify === 'between' && (n.justify = 'start')), k ?? 'gap')}
                  between={{ on: f0.justify === 'between', set: (b) => fr((n) => void (n.justify = b ? 'between' : 'start')) }}
                />
              </div>
            </div>
            <div className="pad-row">
              <div className="grid2">
                {padIndividual
                  ? [pad(['t'], 'T', 'Top padding'), pad(['r'], 'R', 'Right padding'), pad(['b'], 'B', 'Bottom padding'), pad(['l'], 'L', 'Left padding')]
                  : [pad(['l', 'r'], <IconPaddingH size={D} />, 'Horizontal padding'), pad(['t', 'b'], <IconPaddingV size={D} />, 'Vertical padding')]}
              </div>
              <IconButton
                className="small"
                title={padIndividual ? 'Same padding on opposite sides' : 'Padding for each side'}
                active={padIndividual}
                onClick={() => {
                  // Folding back: left → both sides, top → top and bottom.
                  if (padIndividual) fr((n) => ((n.padding.r = n.padding.l), (n.padding.b = n.padding.t)));
                  setExpandPad(!padIndividual);
                }}
              >
                <IconZoomFit size={D} />
              </IconButton>
            </div>
          </>
        ) : null}
      </Section>
      {f0.fill && (
        <Section
          title="Fill"
          actions={
            <IconButton className="small" title="Remove fill" onClick={() => fr((n) => void (n.fill = null))}>
              <IconMinus size={D} />
            </IconButton>
          }
        >
          <PaintField paint={f0.fill} onChange={(pt, k) => fr((n) => void (n.fill = structuredClone(pt)), k)} />
        </Section>
      )}
    </>
  );
}

/** Figma-style 3×3 alignment pad: column = main/cross depending on direction. */
function AlignMatrix({ frame, onChange }: { frame: FrameNode; onChange: (j: FrameNode['justify'], a: FrameNode['alignItems']) => void }) {
  const pos: ('start' | 'center' | 'end')[] = ['start', 'center', 'end'];
  const row = frame.layout === 'row';
  const names = { start: row ? 'left' : 'top', center: 'center', end: row ? 'right' : 'bottom' };
  const cross = { start: row ? 'top' : 'left', center: 'center', end: row ? 'bottom' : 'right' };
  return (
    <div className={`align-matrix ${row ? '' : 'col'}`} role="group" aria-label="Alignment">
      {pos.map((vy) =>
        pos.map((vx) => {
          const main = row ? vx : vy;
          const crossV = row ? vy : vx;
          const on = (frame.justify === main || frame.justify === 'between') && frame.alignItems === crossV;
          const label = frame.justify === 'between' ? `Align ${cross[crossV]}` : main === 'center' && crossV === 'center' ? 'Align center' : `Align ${cross[crossV]} ${names[main]}`;
          return (
            <Tooltip key={vx + vy} label={label} delay={700}>
              <button className={on ? 'on' : ''} aria-label={label} aria-pressed={on} onClick={() => onChange(frame.justify === 'between' ? 'between' : main, crossV)}>
                <span />
              </button>
            </Tooltip>
          );
        }),
      )}
    </div>
  );
}
