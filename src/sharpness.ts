import { cropGeometry } from './render';
import type { AssetMeta, Doc, ImageNode } from './types';

// How sharp a photo will come out: how far its frame (and crop zoom) enlarges it past its own pixels.
// Screen boards (carousels, emails, px documents) export at 1 px per unit, so a photo drawn larger than
// it is gets interpolated and goes soft. Print documents are in points and export at 300 dpi, so there
// the measure is the photo's effective dpi.

/** Enlarging past this is visible on a phone (screen boards). */
export const SOFT_SCALE = 1.15;
/** Below this a photo prints visibly soft. */
const SOFT_DPI = 150;

export interface Sharpness {
  /** Output pixels per photo pixel at a 1× export (1 = shown at its own size). */
  scale: number;
  /** Effective dpi on a print page, else null. */
  dpi: number | null;
  soft: boolean;
  /** "shown at 140%" or "120 dpi". */
  label: string;
}

const isPrint = (doc: Pick<Doc, 'kind' | 'page'>) => doc.kind === 'document' && doc.page?.units !== 'px';

/** Null when the photo's size is unknown (no picture yet, or an old asset without dimensions). */
export function photoSharpness(n: ImageNode, w: number, h: number, meta: AssetMeta | null | undefined, doc: Pick<Doc, 'kind' | 'page'>): Sharpness | null {
  if (!meta || !(meta.width > 0) || !(meta.height > 0) || !(w > 0) || !(h > 0)) return null;
  // SVGs scale without loss.
  if (/svg/.test(meta.mime)) return null;
  const k = cropGeometry(n, w, h, meta.width, meta.height).k;
  if (isPrint(doc)) {
    const dpi = Math.round(72 / k);
    return { scale: k, dpi, soft: dpi < SOFT_DPI, label: `${dpi} dpi` };
  }
  return { scale: k, dpi: null, soft: k > SOFT_SCALE, label: `shown at ${Math.round(k * 100)}%` };
}
