import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store';
import { useThumbUrl } from '../assets';
import type { AssetMeta } from '../types';
import { clipAssetIds } from '../clipboard';
import { formatBytes, removeUnusedPhotos, storageReport, type StorageReport } from '../project';
import { Button, Modal } from '../ui/controls';
import './storage.css';

// Storage: how big the project's file is, what fills it, and a one-step cleanup of photos that sit
// in the tray but are drawn nowhere. Opened from the app menu and from the foot of the Photos tab.

/** The open project's storage report. Deferred, so typing on a big project never waits for it. */
export function useStorageReport(withJson = true): StorageReport {
  const project = useDeferredValue(useStore((s) => s.project));
  // Without project.json's size (cheap enough to run on every edit): the Photos tab's summary line.
  return useMemo(() => storageReport(project, { also: clipAssetIds(), ...(withJson ? {} : { jsonBytes: 0 }) }), [project, withJson]);
}

/** "36.6 MB · 13 unused", for the foot of the Photos tab. */
export function StorageLink() {
  const r = useStorageReport(false);
  const set = useStore((s) => s.set);
  if (!r.total) return null;
  return (
    <button className="link-btn muted-link storage-link" onClick={() => set({ modal: 'storage' })} title="See what fills this file, and clean it up">
      {formatBytes(r.total)}
      {r.unusedPhotos.count ? ` · ${r.unusedPhotos.count} unused` : ''}
    </button>
  );
}

export default function StorageDialog() {
  const r = useStorageReport();
  const set = useStore((s) => s.set);
  const close = () => set({ modal: null });
  const n = r.unusedPhotos.count;
  const segments = [
    { key: 'used', label: 'Photos in use', bytes: r.usedPhotos.bytes, count: r.usedPhotos.count },
    { key: 'unused', label: 'Unused photos', bytes: r.unusedPhotos.bytes, count: n },
    { key: 'fonts', label: 'Fonts', bytes: r.fonts.bytes, count: r.fonts.count },
    { key: 'other', label: 'Everything else', bytes: r.other, count: 0 },
  ];
  const top = r.boards.filter((b) => b.bytes > 0).slice(0, 5);
  const topMax = top[0]?.bytes || 1;

  const clean = () => {
    removeUnusedPhotos(
      r.unused.map((m) => m.id),
      clipAssetIds(),
    );
    close();
  };

  return (
    <Modal
      title="Storage"
      onClose={close}
      width={560}
      footer={
        <>
          <span className="muted">{n ? 'Undo brings them back.' : 'Every photo is in use.'}</span>
          <Button onClick={close}>{n ? 'Not now' : 'Done'}</Button>
          {n > 0 && (
            <Button primary onClick={clean} title="Takes them out of the Photos tray of every row. One undo step.">
              Remove {n} unused photo{n === 1 ? '' : 's'}
              {r.unusedPhotos.bytes ? ` (frees ${formatBytes(r.unusedPhotos.bytes)})` : ''}
            </Button>
          )}
        </>
      }
    >
      <section className="storage-card">
        <div className="storage-total">
          <span className="storage-total-n">{formatBytes(r.total)}</span>
          <span className="muted">about this size on disk</span>
        </div>
        <div className="storage-bar" role="img" aria-label={segments.map((s) => `${s.label} ${formatBytes(s.bytes)}`).join(', ')}>
          {segments.map((s) => (s.bytes > 0 ? <span key={s.key} className={`seg ${s.key}`} style={{ flexGrow: s.bytes }} /> : null))}
        </div>
        <ul className="storage-legend">
          {segments.map((s) => (
            <li key={s.key}>
              <span className={`dot ${s.key}`} />
              <span className="storage-legend-label">
                {s.label}
                {s.count ? <span className="muted"> · {s.count}</span> : null}
              </span>
              <span className="storage-legend-n">{formatBytes(s.bytes)}</span>
            </li>
          ))}
        </ul>
        {r.missing > 0 && (
          <p className="hint">
            {r.missing} file{r.missing === 1 ? " isn't" : "s aren't"} loaded, so the sizes leave {r.missing === 1 ? 'it' : 'them'} out.
          </p>
        )}
      </section>

      {n > 0 && (
        <section className="storage-card">
          <div className="storage-head">
            <span className="storage-title">
              {n} unused photo{n === 1 ? '' : 's'} · {formatBytes(r.unusedPhotos.bytes)}
            </span>
            <span className="hint">In the tray, drawn on no row. Photos on finished rows count as used.</span>
          </div>
          <div className="storage-grid">
            {r.unused.map((m) => (
              <UnusedThumb key={m.id} meta={m} bytes={r.sizes.get(m.id) ?? 0} />
            ))}
          </div>
        </section>
      )}

      {top.length > 0 && (
        <section className="storage-card">
          <div className="storage-head">
            <span className="storage-title">Largest rows</span>
            <span className="hint">The photos and fonts each row uses. A photo on two rows counts on both.</span>
          </div>
          <ul className="storage-rows">
            {top.map((b) => (
              <li key={b.id}>
                <span className="storage-row-letter">{b.letter}</span>
                <span className="storage-row-name ellipsis">{b.name || 'Untitled'}</span>
                <span className="storage-row-meter">
                  <span style={{ width: `${Math.max(2, (b.bytes / topMax) * 100)}%` }} />
                </span>
                <span className="storage-row-n">{formatBytes(b.bytes)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Modal>
  );
}

/**
 * One unused photo. These photos are on no row, so nothing has decoded them: the thumbnail comes
 * from the file, or is made only once the figure scrolls into view (the list can be long).
 */
function UnusedThumb({ meta, bytes }: { meta: AssetMeta; bytes: number }) {
  const ref = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [seen]);
  const thumb = useThumbUrl(meta.id, seen);
  return (
    <figure ref={ref} className="storage-thumb" title={`${meta.name}\n${meta.width} × ${meta.height} · ${formatBytes(bytes)}`}>
      {thumb ? <img src={thumb} alt={meta.name} draggable={false} /> : <div className="storage-thumb-missing" />}
    </figure>
  );
}
