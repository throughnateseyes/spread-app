import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { brandById, loadBrands, normalizeBrand, saveBrand, useBrands } from './brand';
import { native, saveBytes, writeToPath } from './platform';
import { useStore } from './store';
import type { Brand } from './types';

// A brand kit as one file, for moving it between computers: <Name>.spreadbrand, a zip of
//   brand.json         the kit (colors, fonts, type scale, spacing, voice, rules, guidelines)
//   fonts/<file>       the font files it lists
// The guidelines travel inside brand.json; an older kit that only links a DESIGN.md on this computer
// gets that file's text written in on export.

export const BRAND_EXT = 'spreadbrand';
const MAX_FONT_BYTES = 20 * 1024 * 1024;

const isBrandFile = (path: string) => path.toLowerCase().endsWith(`.${BRAND_EXT}`);
export { isBrandFile };

function requireNative() {
  if (!native) throw new Error('Brand files need the Spread desktop app.');
  return native;
}

/** Fills guidelines from a linked DESIGN.md when the brand has none of its own. */
async function withGuidelines(b: Brand): Promise<Brand> {
  if (b.guidelines || !b.designDoc) return b;
  try {
    const f = await requireNative().readFile(b.designDoc);
    const text = new TextDecoder().decode(f.data).trim();
    return text ? { ...b, guidelines: text } : b;
  } catch {
    return b; // the linked file isn't on this computer any more
  }
}

/** The .spreadbrand bytes for a brand in the library. */
export async function brandFileBytes(id: string): Promise<{ bytes: Uint8Array; brand: Brand; fonts: string[]; missingFonts: string[] }> {
  const n = requireNative();
  const lib = brandById(id);
  if (!lib) throw new Error(`No brand "${id}" in the library.`);
  const { dir, ...rest } = lib;
  const brand = await withGuidelines(rest as Brand);
  const files: Zippable = {};
  const fonts: string[] = [];
  const missingFonts: string[] = [];
  for (const f of brand.fonts) {
    for (const file of f.files ?? []) {
      if (!dir) continue;
      try {
        const nf = await n.readFile(`${dir}/fonts/${file}`);
        files[`fonts/${file}`] = [nf.data, { level: 0 }];
        fonts.push(file);
      } catch {
        missingFonts.push(file);
      }
    }
  }
  const { designDoc: _doc, newProjects: _starts, ...out } = brand;
  files['brand.json'] = [strToU8(JSON.stringify({ ...out, exportedAt: Date.now() }, null, 2)), { level: 6 }];
  return { bytes: zipSync(files), brand: out as Brand, fonts, missingFonts };
}

/** Saves a brand as a .spreadbrand file: to `path` when given (Claude), else wherever the user picks. Returns the path, or null if cancelled. */
export async function exportBrandFile(id: string, path?: string): Promise<{ path: string; fonts: string[]; missingFonts: string[]; guidelines: boolean } | null> {
  const { bytes, brand, fonts, missingFonts } = await brandFileBytes(id);
  let where: string | null;
  if (path) {
    where = path.toLowerCase().endsWith(`.${BRAND_EXT}`) ? path : `${path.replace(/[\\/]+$/, '')}/${brand.name.replace(/[\\/:*?"<>|]+/g, '-')}.${BRAND_EXT}`;
    await writeToPath(where, bytes);
  } else {
    where = await saveBytes({ suggestedName: `${brand.name.replace(/[\\/:*?"<>|]+/g, '-')}.${BRAND_EXT}`, data: bytes, mime: 'application/zip', ext: BRAND_EXT });
  }
  return where ? { path: where, fonts, missingFonts, guidelines: !!brand.guidelines } : null;
}

export interface BrandImport {
  brand: Brand;
  /** True when a brand with this id was already here; it was replaced (rules the user taught it here are kept). */
  replaced: boolean;
  fonts: number;
  keptRules: number;
}

/** Installs a .spreadbrand (bytes) into the library. Replaces a brand with the same id, keeping its learned rules. */
export async function importBrandBytes(data: Uint8Array): Promise<BrandImport> {
  const n = requireNative();
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(data);
  } catch {
    throw new Error('That isn’t a Spread brand file (it couldn’t be opened).');
  }
  if (!entries['brand.json']) throw new Error('That isn’t a Spread brand file (no brand.json inside).');
  let raw: Partial<Brand> & { name?: string };
  try {
    raw = JSON.parse(strFromU8(entries['brand.json']));
  } catch {
    throw new Error('The brand file is damaged (brand.json isn’t valid).');
  }
  if (!raw || typeof raw.name !== 'string' || !raw.name.trim()) throw new Error('The brand file has no brand name.');
  if (!useBrands.getState().loaded) await loadBrands();
  const incoming = normalizeBrand({ ...raw, name: raw.name, designDoc: undefined, newProjects: undefined } as Partial<Brand> & { name: string });
  const prev = brandById(incoming.id);
  // Rules the user taught Spread on this computer survive an update of the same brand.
  const known = new Set(incoming.rules.map((r) => r.text.toLowerCase()));
  const kept = (prev?.rules ?? []).filter((r) => r.source === 'learned' && !known.has(r.text.toLowerCase()));
  const brand: Brand = { ...incoming, rules: [...incoming.rules, ...kept], ...(prev?.newProjects ? { newProjects: prev.newProjects } : {}) };

  let fonts = 0;
  for (const [name, bytes] of Object.entries(entries)) {
    const m = /^fonts\/([^/\\]+\.(?:ttf|otf|woff2?))$/i.exec(name);
    if (!m || bytes.length > MAX_FONT_BYTES) continue;
    await n.brandWriteFont({ id: brand.id, file: m[1], data: bytes });
    fonts++;
  }
  const saved = await saveBrand(brand);
  return { brand: saved, replaced: !!prev, fonts, keptRules: kept.length };
}

/** Installs a .spreadbrand from a path on disk, with a toast. */
export async function importBrandFile(path: string): Promise<BrandImport> {
  const f = await requireNative().readFile(path);
  const r = await importBrandBytes(f.data);
  useStore.getState().toast(`${r.replaced ? 'Updated' : 'Added'} the ${r.brand.name} brand${r.brand.guidelines ? ', with its guidelines' : ''}`, 'success');
  return r;
}

/** Lets the user pick a .spreadbrand and installs it. */
export async function pickAndImportBrand(): Promise<BrandImport | null> {
  const f = await requireNative().openFile({ filters: [{ name: 'Spread brand', extensions: [BRAND_EXT] }] });
  if (!f) return null;
  const r = await importBrandBytes(f.data);
  useStore.getState().toast(`${r.replaced ? 'Updated' : 'Added'} the ${r.brand.name} brand${r.brand.guidelines ? ', with its guidelines' : ''}`, 'success');
  return r;
}
