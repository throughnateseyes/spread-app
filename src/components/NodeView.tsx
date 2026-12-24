import { memo } from 'react';
import { Ellipse, Group, Rect, Shape, Text } from 'react-konva';
import type Konva from 'konva';
import type { Box, FrameNode, ImageNode, SceneNode, ShapeNode, TextNode } from '../types';
import type { LayoutMap } from '../layout';
import { displayText, letterSpacingPx, textFontStyle } from '../layout';
import { canvasRefs, cropGeometry, drawSource, ellipsePaintProps, filterString, imageSource, isExporting, paintProps, roundRectPath, shadowProps } from '../render';
import { backdropScene, hasEffects, paintEffects } from '../effects';
import { getAsset, markDrawn, peekThumbBitmap } from '../assets';
import type { Theme } from '../theme';
import { drawRichText, hasSpans } from '../richtext';

export interface RenderState {
  layout: LayoutMap;
  editingTextId: string | null;
  croppingId: string | null;
  /** Live offset for a child being dragged inside an auto layout frame. */
  dragOffset: { id: string; dx: number; dy: number } | null;
}

// Render state travels as a prop (not context) so a memoised leaf only re-renders when its own
// node, its own box or its own editing flags change — editing one layer no longer re-renders all.

export function SceneNodes({ nodes, state }: { nodes: SceneNode[]; state: RenderState }) {
  return (
    <>
      {nodes.map((n) => (
        <NodeView key={n.id} node={n} state={state} />
      ))}
    </>
  );
}

function sameBox(a: Box | undefined, b: Box | undefined) {
  return a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);
}

function offOf(s: RenderState, id: string) {
  return s.dragOffset?.id === id ? s.dragOffset : null;
}

const NodeView = memo(
  function NodeView({ node, state }: { node: SceneNode; state: RenderState }) {
    const box = state.layout.get(node.id);
    if (!box) return null;
    const off = offOf(state, node.id);
    const common = {
      id: node.id,
      name: 'node',
      x: box.x + (off?.dx ?? 0),
      y: box.y + (off?.dy ?? 0),
      rotation: node.rotation,
      opacity: node.opacity,
      visible: node.visible,
    };
    const { w, h } = box;
    switch (node.type) {
      case 'image':
        return (
          <Group {...common}>
            <ImageBody n={node} w={w} h={h} />
          </Group>
        );
      case 'text':
        return (
          <Group {...common}>
            <TextBody n={node} w={w} h={h} hidden={state.editingTextId === node.id} />
          </Group>
        );
      case 'rect':
      case 'ellipse':
        return (
          <Group {...common}>
            <ShapeBody n={node} w={w} h={h} />
          </Group>
        );
      case 'frame':
        return <FrameView n={node} common={common} w={w} h={h} state={state} />;
    }
  },
  (a, b) => {
    if (a.node !== b.node) return false;
    if (a.state === b.state) return true;
    // Frames pass the state to their children: let them re-render and let the children bail out.
    if (a.node.type === 'frame') return false;
    const id = a.node.id;
    if (!sameBox(a.state.layout.get(id), b.state.layout.get(id))) return false;
    if ((a.state.editingTextId === id) !== (b.state.editingTextId === id)) return false;
    const ao = offOf(a.state, id);
    const bo = offOf(b.state, id);
    return ao?.dx === bo?.dx && ao?.dy === bo?.dy;
  },
);

/** Device px kept around the canvas edge, past what a blur near it reads (120 layer px at most). */
const EDGE = 200;

/** Whether this is the canvas on screen (not a render, export or row picture made from a copy of it). */
const isLive = (shape: Konva.Shape) => shape.getLayer() === canvasRefs.content;

/** A box in the context's own space lies wholly off the canvas: nothing to draw. */
function offCanvas(c: CanvasRenderingContext2D, m: DOMMatrix, w: number, h: number) {
  const edge = EDGE + 120 * Math.hypot(m.a, m.b);
  const xs = [m.e, m.e + m.a * w, m.e + m.c * h, m.e + m.a * w + m.c * h];
  const ys = [m.f, m.f + m.b * w, m.f + m.d * h, m.f + m.b * w + m.d * h];
  return Math.max(...xs) < -edge || Math.min(...xs) > c.canvas.width + edge || Math.max(...ys) < -edge || Math.min(...ys) > c.canvas.height + edge;
}

/** Text under this many device px is drawn a line at a time (Konva draws letter-spaced text letter by letter). */
const SMALL_TEXT = 8;
/** Where the baseline sits from the middle of a line, as a share of the font size, by font. */
const baselines = new Map<string, number>();

/** Konva's text drawing, minus the work nobody can see: text off screen, and letters too small to read. */
function textScene(kctx: Konva.Context, shape: Konva.Shape) {
  const t = shape as Konva.Text;
  const full = () => (t as unknown as { _sceneFunc(c: Konva.Context): void })._sceneFunc(kctx);
  if (!isLive(t)) return full();
  const c = (kctx as any)._context as CanvasRenderingContext2D;
  const m = c.getTransform();
  const w = t.width();
  if (offCanvas(c, m, w, t.height())) return;
  const size = t.fontSize();
  if (size * Math.hypot(m.a, m.b) >= SMALL_TEXT || !t.letterSpacing() || t.textDecoration() || t.align() === 'justify' || t.hasShadow()) return full();
  const font = (t as unknown as { _getContextFont(): string })._getContextFont();
  c.font = font;
  c.textBaseline = 'alphabetic';
  c.textAlign = 'left';
  c.letterSpacing = `${t.letterSpacing()}px`;
  c.fillStyle = t.fill() as string;
  let base = baselines.get(font);
  if (base === undefined) {
    const b = c.measureText('M');
    base = (b.fontBoundingBoxAscent - b.fontBoundingBoxDescent) / 2;
    // A font still loading would leave another font's numbers here.
    if (document.fonts.check(font)) baselines.set(font, base);
  }
  const lh = t.lineHeight() * size;
  t.textArr.forEach((line, i) => {
    const x = t.align() === 'center' ? (w - line.width) / 2 : t.align() === 'right' ? w - line.width : 0;
    c.fillText(line.text, x, i * lh + lh / 2 + base);
  });
}

/** A photo waiting for its picture. Konva can't read CSS variables, so the --well-like tones live here (as in theme.ts). */
const PENDING_FILL: Record<Theme, string> = { light: '#ececef', dark: '#2a2a2d' };

function ImageBody({ n, w, h }: { n: ImageNode; w: number; h: number }) {
  const sceneFunc = (kctx: Konva.Context, shape: Konva.Shape) => {
    const c = (kctx as any)._context as CanvasRenderingContext2D;
    // Device px per node px, from the live transform (zoom × pixel ratio × export scale).
    const m = c.getTransform();
    if (isLive(shape) && offCanvas(c, m, w, h)) {
      if (n.assetId) markDrawn(n.assetId);
      return;
    }
    c.save();
    roundRectPath(c, 0, 0, w, h, n.radius);
    c.clip();
    const dev = Math.hypot(m.a, m.b) || 1;
    const full = imageSource(n.assetId);
    if (n.assetId) markDrawn(n.assetId);
    if (!full && n.assetId && getAsset(n.assetId)) {
      // Registered but not decoded yet (the canvas asks for rows near the view; see Canvas.tsx):
      // its thumbnail with the same crop, else a quiet fill. The box never changes, so nothing moves
      // when the preview arrives and the layer redraws.
      const thumb = peekThumbBitmap(n.assetId);
      if (thumb) {
        const g = cropGeometry(n, w, h, thumb.width, thumb.height);
        c.filter = filterString(n);
        if (n.flipX || n.flipY) {
          c.translate(n.flipX ? w : 0, n.flipY ? h : 0);
          c.scale(n.flipX ? -1 : 1, n.flipY ? -1 : 1);
        }
        c.imageSmoothingQuality = 'high';
        c.drawImage(thumb, g.sx, g.sy, g.sw, g.sh, g.dx, g.dy, g.dw, g.dh);
      } else {
        c.fillStyle = PENDING_FILL[(document.documentElement.dataset.theme as Theme) === 'light' ? 'light' : 'dark'];
        c.fillRect(0, 0, w, h);
      }
    } else if (!full) {
      c.fillStyle = '#E4E4E7';
      c.fillRect(0, 0, w, h);
      if (Math.min(w, h) * dev >= 60) {
        c.fillStyle = '#A1A1AA';
        const fs = Math.max(12, Math.min(w, h) * 0.07);
        c.font = `600 ${fs}px "Inter Variable", sans-serif`;
        c.textAlign = 'center';
        c.textBaseline = 'middle';
        c.fillText('Drop photo', w / 2, h / 2);
      }
    } else if (hasEffects(n)) {
      paintEffects(c, n, w, h, full, dev, isExporting());
    } else {
      // Pick the smallest mip level that still covers the on-screen size.
      const g0 = cropGeometry(n, w, h, full.width, full.height);
      const ds = drawSource(n, g0.k * dev) ?? { src: full, filtered: false };
      const src = ds.src;
      const g = src.width === full.width && src.height === full.height ? g0 : cropGeometry(n, w, h, src.width, src.height);
      if (!ds.filtered) c.filter = filterString(n);
      if (n.flipX || n.flipY) {
        c.translate(n.flipX ? w : 0, n.flipY ? h : 0);
        c.scale(n.flipX ? -1 : 1, n.flipY ? -1 : 1);
      }
      c.imageSmoothingQuality = 'high';
      c.drawImage(src, g.sx, g.sy, g.sw, g.sh, g.dx, g.dy, g.dw, g.dh);
    }
    c.restore();
    if (n.stroke && n.strokeWidth > 0) {
      c.save();
      roundRectPath(c, n.strokeWidth / 2, n.strokeWidth / 2, w - n.strokeWidth, h - n.strokeWidth, n.radius);
      c.strokeStyle = n.stroke;
      c.lineWidth = n.strokeWidth;
      c.stroke();
      c.restore();
    }
  };
  const hitFunc = (kctx: Konva.Context, shape: Konva.Shape) => {
    kctx.beginPath();
    kctx.rect(0, 0, w, h);
    kctx.closePath();
    kctx.fillStrokeShape(shape);
  };
  return (
    <>
      {n.shadow?.enabled && <Rect width={w} height={h} cornerRadius={n.radius} fill="#000" {...shadowProps(n)} listening={false} />}
      <Shape sceneFunc={sceneFunc} hitFunc={hitFunc} width={w} height={h} fill="#000" perfectDrawEnabled={false} />
    </>
  );
}

function TextBody({ n, w, h, hidden }: { n: TextNode; w: number; h: number; hidden: boolean }) {
  if (hasSpans(n)) {
    // Styled ranges: drawn run by run (see richtext.ts), with the same breaks lint and PDF use.
    return (
      <>
        <Rect width={w} height={h} fill="rgba(0,0,0,0)" />
        <Shape
          sceneFunc={(kctx: Konva.Context, shape: Konva.Shape) => {
            const c = (kctx as any)._context as CanvasRenderingContext2D;
            if (!isLive(shape) || !offCanvas(c, c.getTransform(), w, h)) drawRichText(c, n, w);
          }}
          width={w}
          height={h}
          opacity={hidden ? 0 : 1}
          perfectDrawEnabled={false}
          listening={false}
        />
      </>
    );
  }
  return (
    <>
      <Rect width={w} height={h} fill="rgba(0,0,0,0)" />
      <Text
        sceneFunc={textScene}
        text={displayText(n)}
        width={w}
        fontFamily={n.fontFamily}
        fontStyle={textFontStyle(n)}
        fontSize={n.fontSize}
        lineHeight={n.lineHeight}
        letterSpacing={letterSpacingPx(n)}
        align={n.align}
        fill={n.fill}
        textDecoration={n.decoration === 'none' ? '' : n.decoration}
        wrap="word"
        opacity={hidden ? 0 : 1}
        perfectDrawEnabled={false}
        listening={false}
        {...shadowProps(n)}
      />
    </>
  );
}

function BackdropBlur({ n, w, h }: { n: ShapeNode | FrameNode; w: number; h: number }) {
  if (!n.backdropBlur) return null;
  return <Shape sceneFunc={backdropScene(n, w, h)} width={w} height={h} listening={false} perfectDrawEnabled={false} />;
}

function ShapeBody({ n, w, h }: { n: ShapeNode; w: number; h: number }) {
  const stroke = n.stroke && n.strokeWidth > 0 ? { stroke: n.stroke, strokeWidth: n.strokeWidth } : {};
  if (n.type === 'ellipse') {
    const paint = ellipsePaintProps(n.fill, w, h);
    return (
      <>
        <BackdropBlur n={n} w={w} h={h} />
        <Rect width={w} height={h} fill="rgba(0,0,0,0)" listening={false} />
        <Ellipse x={w / 2} y={h / 2} radiusX={w / 2} radiusY={h / 2} {...paint} {...stroke} {...shadowProps(n)} perfectDrawEnabled={false} />
      </>
    );
  }
  return (
    <>
      <BackdropBlur n={n} w={w} h={h} />
      <Rect width={w} height={h} cornerRadius={n.radius} {...paintProps(n.fill, w, h)} {...stroke} {...shadowProps(n)} perfectDrawEnabled={false} />
    </>
  );
}

function FrameView({ n, common, w, h, state }: { n: FrameNode; common: Record<string, unknown>; w: number; h: number; state: RenderState }) {
  let bg: Konva.Rect | null = null;
  return (
    <Group
      {...common}
      ref={(g) => {
        // Transformer & selection bounds should be the frame box, not children overflowing it.
        if (g) (g as any).getClientRect = (cfg?: any) => (bg ? bg.getClientRect(cfg) : { x: 0, y: 0, width: w, height: h });
      }}
    >
      <BackdropBlur n={n} w={w} h={h} />
      <Rect
        ref={(r) => {
          bg = r;
        }}
        width={w}
        height={h}
        cornerRadius={n.radius}
        {...paintProps(n.fill, w, h)}
        {...(n.stroke && n.strokeWidth > 0 ? { stroke: n.stroke, strokeWidth: n.strokeWidth } : {})}
        {...shadowProps(n)}
        perfectDrawEnabled={false}
      />
      <Group
        clipFunc={
          n.clip
            ? (kctx: Konva.Context) => {
                roundRectPath((kctx as any)._context, 0, 0, w, h, n.radius);
              }
            : undefined
        }
      >
        <SceneNodes nodes={n.children} state={state} />
      </Group>
    </Group>
  );
}
