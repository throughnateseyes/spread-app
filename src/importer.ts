import { getAsset, importImage, isFontFile, isHeic, isImageFile, registerFont, setAssetScope, sortFiles, type AssetSource } from './assets';
import { fetchImage, native, readFile } from './platform';
import { useStore } from './store';
import { findNode, makeImage } from './tree';
import type { AssetMeta, ImageNode } from './types';

// Bringing photos and fonts into the document: file pickers, drops, tray → canvas placement.

// Imports are de-duplicated against the open project's photos (see importImage in assets.ts).
setAssetScope({
  // Names the open project (tabs are keyed by file path); read at the moment of each lookup.
  get key() {
    return useStore.getState().filePath ?? '(unsaved)';
  },
  metas: function* () {
    const seen = new Set<string>();
    for (const b of useStore.getState().project.boards) {
      for (const m of Object.values(b.assets)) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        yield m;
      }
    }
  },
});

/**
 * What the file was called and when it was last changed, so its original can be found again. The
 * folder it came from is left out on purpose: a path names the user's account, and it would travel
 * inside the project file to anyone it is shared with.
 */
function sourceOf(f: File): AssetSource {
  let path: string | undefined;
  try {
    path = native?.pathForFile(f) || undefined;
  } catch {
    path = undefined;
  }
  // A pasted picture has no file behind it, and its lastModified is just "now".
  return path ? { name: f.name, ...(f.lastModified ? { mtime: f.lastModified } : {}) } : { name: f.name };
}

/** Creates image nodes for the given assets around a strip-space point and selects them. */
export function placeAssets(assetIds: string[], at: { x: number; y: number }) {
  const s = useStore.getState();
  const W = s.doc.slideWidth;
  const nodes: ImageNode[] = [];
  assetIds.forEach((id, i) => {
    const meta = s.doc.assets[id] ?? getAsset(id)?.meta;
    if (!meta || meta.kind !== 'image') return;
    const w = Math.round(W * 0.6);
    const h = Math.round((w * meta.height) / Math.max(1, meta.width));
    nodes.push(makeImage(Math.round(at.x - w / 2 + i * 40), Math.round(at.y - h / 2 + i * 40), w, h, id, meta.name));
  });
  if (nodes.length) s.addNodes(nodes, null, true);
}

export async function importFiles(files: File[], opts: { dropAt?: { x: number; y: number }; targetImageId?: string } = {}) {
  const st = useStore.getState();
  const sorted = sortFiles(files);
  const images = sorted.filter((f) => isImageFile(f) || isHeic(f));
  const fonts = sorted.filter((f) => isFontFile(f));
  const heic = sorted.filter((f) => isHeic(f));
  const skipped = sorted.filter((f) => !isImageFile(f) && !isFontFile(f) && !isHeic(f) && !f.name.startsWith('.'));

  if (heic.length) st.toast(`Converting ${heic.length} HEIC photo${heic.length > 1 ? 's' : ''} to JPG…`);
  if (skipped.length) st.toast(`Skipped ${skipped.length} unsupported file${skipped.length > 1 ? 's' : ''}`, 'error');
  if (!images.length && !fonts.length) return;

  const metas: AssetMeta[] = [];
  const imageMetas: AssetMeta[] = [];
  const big = images.length > 6;
  let duplicates = 0;
  for (let i = 0; i < images.length; i++) {
    if (big && i % 5 === 0) st.toast(`Importing ${i + 1}/${images.length}…`);
    try {
      const { meta: m, duplicate } = await importImage(images[i], images[i].name, { source: sourceOf(images[i]) });
      if (duplicate) duplicates++;
      if (imageMetas.some((x) => x.id === m.id)) continue; // the same file twice in one drop
      metas.push(m);
      imageMetas.push(m);
    } catch {
      st.toast(`Couldn't read ${images[i].name}`, 'error');
    }
  }
  if (duplicates) st.toast(`${duplicates} photo${duplicates > 1 ? 's were' : ' was'} already in this project, so the existing ${duplicates > 1 ? 'copies were' : 'copy was'} used`);
  for (const f of fonts) {
    try {
      const m = await registerFont(f, f.name);
      metas.push(m);
      st.toast(`Font added: ${m.family}`, 'success');
    } catch {
      st.toast(`Couldn't load font ${f.name}`, 'error');
    }
  }
  if (!metas.length) return;
  st.addAssets(metas);
  if (fonts.length) st.bumpFonts();
  if (!imageMetas.length) return;

  const ids = imageMetas.map((m) => m.id);
  const s = useStore.getState();
  if (opts.targetImageId && ids.length === 1) {
    const target = findNode(s.doc.nodes, opts.targetImageId);
    if (target && target.type === 'image') {
      s.updateNode(target.id, (n) => {
        const img = n as ImageNode;
        img.assetId = ids[0];
        img.crop = { zoom: 1, cx: 0.5, cy: 0.5 };
        img.name = imageMetas[0].name;
      });
      s.select([target.id]);
      return;
    }
  }
  if (opts.dropAt && ids.length <= 3) {
    placeAssets(ids, opts.dropAt);
    return;
  }
  if (ids.length >= 2) {
    s.set({ traySelection: ids, leftTab: 'photos', modal: 'arrange' });
    if (big) s.toast(`Imported ${ids.length} photos`, 'success');
    return;
  }
  s.set({ traySelection: ids, leftTab: 'photos' });
  s.toast('Added to Photos. Drag one onto a slide.');
}

/**
 * What a table's photo cell can hold: a photo already in the project (id or name), a web link or a
 * file path. Returns the photo's id, bringing it in first if it's new.
 */
export async function photoCell(value: string): Promise<string> {
  const v = value.trim();
  if (!v) return '';
  const known = useStore.getState().doc.assets;
  if (known[v]) return v;
  const named = Object.values(known).find((a) => a.name === v || a.name.replace(/\.[^.]+$/, '') === v);
  if (named) return named.id;
  let blob: Blob;
  if (/^https?:\/\//i.test(v)) {
    const r = await fetchImage(v);
    blob = new Blob([r.data as BlobPart], { type: r.type });
  } else if (/^(\/|[a-z]:\\)/i.test(v)) {
    blob = new Blob([(await readFile(v)).data as BlobPart]);
  } else throw new Error(`No photo called "${v}"`);
  const name = decodeURIComponent(v.split(/[?#]/)[0].split(/[\\/]/).pop() || 'Photo');
  const { meta } = await importImage(blob, name, { source: { name } });
  useStore.getState().addAssets([meta]);
  return meta.id;
}

function pick(configure: (input: HTMLInputElement) => void) {
  const input = document.createElement('input');
  input.type = 'file';
  input.style.display = 'none';
  configure(input);
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.remove();
    if (files.length) void importFiles(files);
  });
  document.body.appendChild(input);
  input.click();
}

export function pickImages() {
  pick((i) => {
    i.multiple = true;
    i.accept = 'image/*,.heic,.heif,.ttf,.otf,.woff,.woff2';
  });
}

export function pickFolder() {
  pick((i) => {
    i.multiple = true;
    (i as any).webkitdirectory = true;
    i.setAttribute('webkitdirectory', '');
  });
}

/** Asks for photos, or a whole folder of them. Resolves to nothing when the picker is closed. */
export function choosePhotos(folder: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.style.display = 'none';
    if (folder) input.setAttribute('webkitdirectory', '');
    else input.accept = 'image/*,.heic,.heif';
    const end = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => end(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => end([]));
    document.body.appendChild(input);
    input.click();
  });
}

/** Brings photos into the tray without placing them. Returns them in file name order, once each. */
export async function importToTray(files: File[], onProgress?: (done: number, total: number) => void): Promise<{ metas: AssetMeta[]; failed: string[] }> {
  const images = sortFiles(files).filter((f) => !f.name.startsWith('.') && (isImageFile(f) || isHeic(f)));
  const metas: AssetMeta[] = [];
  const failed: string[] = [];
  for (let i = 0; i < images.length; i++) {
    onProgress?.(i + 1, images.length);
    try {
      const { meta } = await importImage(images[i], images[i].name, { source: sourceOf(images[i]) });
      if (!metas.some((m) => m.id === meta.id)) metas.push(meta);
    } catch {
      failed.push(images[i].name);
    }
  }
  if (metas.length) useStore.getState().addAssets(metas);
  return { metas, failed };
}

/** Picks one image and puts it into an existing image node. */
export function pickReplacement(targetImageId: string) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*,.heic,.heif';
  input.style.display = 'none';
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.remove();
    if (files.length) void importFiles(files.slice(0, 1), { targetImageId });
  });
  document.body.appendChild(input);
  input.click();
}

/** Picks font files and registers them. */
export function pickFonts() {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.accept = '.ttf,.otf,.woff,.woff2';
  input.style.display = 'none';
  input.addEventListener('change', () => {
    const files = Array.from(input.files ?? []);
    input.remove();
    if (files.length) void importFiles(files);
  });
  document.body.appendChild(input);
  input.click();
}
