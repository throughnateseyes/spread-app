import { useRef, useState, type ReactNode } from 'react';
import { colorBytes } from '../effects';
import type { FrameNode, ImageNode, SceneNode, Shadow, ShapeNode } from '../types';
import { Button, ColorField, IconButton, NumberField, Row, Section, Slider } from '../ui/controls';
import { ICON_DENSE, IconMinus, IconPlus } from '../ui/icons';
import { Menu, type MenuItem } from '../ui/Menu';
import { EffectsSection } from './EffectsSection';

// Stroke, shadow, photo adjustments, effects and blur: most layers have none of them. Each shows only
// once it's on the layer, and one Add button at the end offers the ones that aren't.

type Upd = (fn: (n: SceneNode) => void, key?: string) => void;
type Stroked = ImageNode | ShapeNode | FrameNode;
type Blurred = ShapeNode | FrameNode;

const D = ICON_DENSE;
const ADJUST = ['brightness', 'contrast', 'saturation'] as const;
const DEFAULT_SHADOW: Shadow = { enabled: true, color: '#00000040', x: 0, y: 8, blur: 24 };

const canStroke = (n: SceneNode): n is Stroked => n.type !== 'text';
const canBlur = (n: SceneNode): n is Blurred => n.type === 'rect' || n.type === 'ellipse' || n.type === 'frame';

function Extra({ title, onRemove, children }: { title: string; onRemove: () => void; children: ReactNode }) {
  return (
    <Section
      title={title}
      actions={
        <IconButton className="small" title={`Remove ${title.toLowerCase()}`} onClick={onRemove}>
          <IconMinus size={D} />
        </IconButton>
      }
    >
      {children}
    </Section>
  );
}

/** Give it a key of the selected ids: what's open belongs to that selection. */
export function ExtrasSection({ sel, upd }: { sel: SceneNode[]; upd: Upd }) {
  // Opened by hand, so a slider dragged back to 0 doesn't take its own section away.
  const [open, setOpen] = useState({ adjust: false, blur: false });
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [library, setLibrary] = useState<{ x: number; y: number } | null>(null);

  // Where the button is, for the effects library (it opens to its left).
  const at = useRef({ x: 0, y: 0 });

  const images = sel.every((n) => n.type === 'image') ? (sel as ImageNode[]) : null;
  const im = (fn: (n: ImageNode) => void, key?: string) => upd((n) => n.type === 'image' && fn(n), key);

  const strokable = sel.every(canStroke);
  const stroked = strokable ? (sel as Stroked[]).find((n) => n.stroke) : undefined;
  const setStroke = (stroke: string | null, width: number, key?: string) => upd((n) => void (canStroke(n) && ((n.stroke = stroke), (n.strokeWidth = width))), key);

  const shadow = sel.find((n) => n.shadow?.enabled)?.shadow;
  const setShadow = (p: Partial<Shadow>, key?: string) => upd((n) => void (n.shadow = { ...(n.shadow ?? DEFAULT_SHADOW), ...p }), key);

  const blurrable = sel.every(canBlur);
  const blur = blurrable ? Math.max(...(sel as Blurred[]).map((n) => n.backdropBlur ?? 0)) : 0;
  const setBlur = (v: number, key?: string) => upd((n) => void (canBlur(n) && (n.backdropBlur = v)), key);
  // Only shows through a see-through fill, so behind a solid one the slider would look broken.
  const covered = blurrable && (sel as Blurred[]).every((n) => n.fill?.kind === 'solid' && colorBytes(n.fill.color)[3] === 255);

  const adjusted = !!images?.some((n) => ADJUST.some((k) => n.adjust[k] !== 0));
  const showAdjust = !!images && (adjusted || open.adjust);
  const showBlur = blurrable && (blur > 0 || open.blur);
  const unfilled = sel.every((n) => n.type === 'frame' && !n.fill);

  const add: Exclude<MenuItem, null>[] = [
    ...(unfilled ? [{ label: 'Fill', fn: () => upd((n) => void (n.type === 'frame' && (n.fill = { kind: 'solid', color: '#FFFFFF' }))) }] : []),
    ...(strokable && !stroked ? [{ label: 'Stroke', fn: () => setStroke('#000000', 2) }] : []),
    ...(!shadow ? [{ label: 'Shadow', fn: () => setShadow({ enabled: true }) }] : []),
    ...(images && !showAdjust ? [{ label: 'Brightness and color', fn: () => setOpen({ ...open, adjust: true }) }] : []),
    ...(images ? [{ label: 'Effect…', fn: () => setLibrary(at.current) }] : []),
    ...(blurrable && !showBlur ? [{ label: 'Blur behind', fn: () => (setBlur(24), setOpen({ ...open, blur: true })) }] : []),
  ];

  return (
    <>
      {stroked && (
        <Extra title="Stroke" onRemove={() => setStroke(null, 0)}>
          <Row>
            <ColorField value={stroked.stroke!} onChange={(c, k) => setStroke(c, stroked.strokeWidth, k ?? 'stroke-c')} />
            <NumberField className="w-60" title="Stroke weight" value={stroked.strokeWidth} min={0} precision={1} onChange={(w, k) => setStroke(stroked.stroke, w, k ?? 'stroke-w')} />
          </Row>
        </Extra>
      )}
      {shadow && (
        <Extra title="Shadow" onRemove={() => setShadow({ enabled: false })}>
          <ColorField value={shadow.color} onChange={(c, k) => setShadow({ color: c }, k ?? 'sh-c')} />
          <div className="grid3">
            <NumberField label="X" title="Shadow X offset" value={shadow.x} precision={0} onChange={(x, k) => setShadow({ x }, k ?? 'sh-x')} />
            <NumberField label="Y" title="Shadow Y offset" value={shadow.y} precision={0} onChange={(y, k) => setShadow({ y }, k ?? 'sh-y')} />
            <NumberField label="Blur" title="Shadow blur" value={shadow.blur} min={0} precision={0} onChange={(b, k) => setShadow({ blur: b }, k ?? 'sh-b')} />
          </div>
        </Extra>
      )}
      {showAdjust && (
        <Extra
          title="Brightness and color"
          onRemove={() => {
            if (adjusted) im((n) => void (n.adjust = { brightness: 0, contrast: 0, saturation: 0 }));
            setOpen({ ...open, adjust: false });
          }}
        >
          {ADJUST.map((k) => (
            <Slider
              key={k}
              label={k[0].toUpperCase() + k.slice(1)}
              value={images!.every((n) => n.adjust[k] === images![0].adjust[k]) ? Math.round(images![0].adjust[k] * 100) : 0}
              min={-100}
              max={100}
              reset={0}
              onChange={(x, key) => {
                if (!open.adjust) setOpen({ ...open, adjust: true });
                im((n) => void (n.adjust[k] = x / 100), key ?? 'adj-' + k);
              }}
            />
          ))}
        </Extra>
      )}
      {images && <EffectsSection sel={images} im={im} library={library} setLibrary={setLibrary} />}
      {showBlur && (
        <Extra title="Blur behind" onRemove={() => (setBlur(0), setOpen({ ...open, blur: false }))}>
          <Slider
            label="Amount"
            value={blur}
            min={0}
            max={120}
            reset={0}
            onChange={(x, k) => {
              if (!open.blur) setOpen({ ...open, blur: true });
              setBlur(x, k ?? 'backdrop-blur');
            }}
          />
          {blur > 0 && covered && <div className="hint">Lower the fill's opacity to see the blur.</div>}
        </Extra>
      )}
      {add.length > 0 && (
        <div
          className="extras-add"
          onMouseDown={(e) => menu && e.stopPropagation()}
          onClickCapture={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            at.current = { x: r.left - 8, y: r.top };
          }}
        >
          {add.length === 1 ? (
            <Button className="block" onClick={add[0].fn}>
              <IconPlus size={D} /> {add[0].label}
            </Button>
          ) : (
            <button
              type="button"
              className="btn block"
              aria-haspopup="menu"
              aria-expanded={!!menu}
              title={add.map((a) => a.label.replace('…', '')).join(', ')}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setMenu(menu ? null : { x: r.left, y: r.bottom + 4 });
              }}
            >
              <IconPlus size={D} /> Add
            </button>
          )}
          {menu && <Menu at={menu} items={add} onClose={() => setMenu(null)} />}
        </div>
      )}
    </>
  );
}
