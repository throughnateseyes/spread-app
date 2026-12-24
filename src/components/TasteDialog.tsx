import { useEffect, useReducer, useState } from 'react';
import { useStore } from '../store';
import { Button, Modal } from '../ui/controls';
import { clearTaste, loadTaste, METRICS, MIN_LIKED, onTasteChange, plural, say, tasteEntries, tasteKinds, tasteProfile } from '../taste';
import { pct, performanceReport, type PerformanceReport } from '../performance';
import type { Doc } from '../types';
import './storage.css';

// Your taste: what Spread has measured in the rows that are done, picked or set aside, per medium.
// The same profile Claude reads with spread_taste and lint holds new drafts to. Opened from the app menu.

/** Short row names for the table (the profile's labels are written to follow a number). */
const NAME: Record<string, string> = {
  elements: 'Things per slide',
  words: 'Words per slide',
  textCover: 'Text cover',
  photoCover: 'Photo cover',
  leadRatio: 'Lead ÷ body size',
  lead: 'Lead size',
  smallest: 'Smallest text',
  accents: 'Accent colors',
  families: 'Typefaces',
  bodyLeading: 'Body line height',
  caps: 'All caps',
  centered: 'Centered text',
  margin: 'Tightest text margin',
};

const KIND_NAME: Record<Doc['kind'], string> = { carousel: 'Carousels', email: 'Emails', document: 'Pages' };

function KindCard({ kind }: { kind: Doc['kind'] }) {
  const p = tasteProfile(kind);
  const word = plural(kind);
  const enough = p.liked >= MIN_LIKED;
  return (
    <section className="storage-card">
      <div className="storage-total">
        <span className="storage-total-n">{KIND_NAME[kind] ?? kind}</span>
        <span className="muted">
          {p.liked} done or picked · {p.rejected} set aside
        </span>
      </div>
      {!enough && (
        <span className="muted taste-note">
          Get {MIN_LIKED - p.liked} more of your {word} done and Spread starts holding new drafts to what you like.
        </span>
      )}
      {enough && p.ranges.length > 0 && (
        <ul className="storage-legend taste-ranges">
          {p.ranges.map((r) => {
            const f = METRICS[r.metric].fmt;
            return (
              <li key={r.metric}>
                <span className="storage-legend-label">{NAME[r.metric] ?? r.label}</span>
                <span className="storage-legend-n" title={`Middle half of the ${word} you liked: ${f(r.low)} to ${f(r.high)}`}>
                  {f(r.median)} <span className="muted">({r.low === r.high ? f(r.low) : `${f(r.low)}–${f(r.high)}`})</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {p.reasons.length > 0 && (
        <ul className="storage-legend taste-reasons">
          {p.reasons.map((r) => (
            <li key={`${r.verdict}:${r.reason}`}>
              <span className={`taste-chip ${r.verdict}`}>{r.reason}</span>
              <span className="storage-legend-label">
                {r.rows}× {r.differs.length ? `· ${r.differs.map((d) => `${say(d.metric, d.raw)} (vs ${d.versus})`).join(', ')}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** What performs: posts the user gave Instagram numbers, ranked by how many of the people reached saved or shared them. */
function PerfCard({ report }: { report: PerformanceReport }) {
  return (
    <section className="storage-card">
      <div className="storage-total">
        <span className="storage-total-n">What performs</span>
        <span className="muted">
          {report.ranked} ranked post{report.ranked === 1 ? '' : 's'}
        </span>
      </div>
      {!report.ranked ? (
        <span className="muted taste-note">{report.summary[0]}</span>
      ) : (
        <>
          <ul className="storage-legend perf-rank">
            {report.top.map((p) => (
              <li key={`${p.project}:${p.boardId}`}>
                <span className="storage-legend-label">{p.boardName}</span>
                <span className="storage-legend-n" title={`Reach ${p.reach ?? '–'} · saves ${p.saves ?? '–'} · shares ${p.shares ?? '–'}`}>
                  {p.keepRate !== null ? `${pct(p.keepRate)} saved or shared` : ''}
                </span>
              </li>
            ))}
          </ul>
          {report.byTag.length > 0 && (
            <ul className="storage-legend taste-reasons">
              {report.byTag.slice(0, 6).map((t) => (
                <li key={t.tag}>
                  <span className="taste-chip liked">{t.tag}</span>
                  <span className="storage-legend-label">
                    {pct(t.medianKeepRate)} · {t.posts} posts
                  </span>
                </li>
              ))}
            </ul>
          )}
          {report.summary.slice(1).filter((line) => !line.startsWith("By series")).map((line) => (
            <span key={line} className="muted taste-note">
              {line}
            </span>
          ))}
        </>
      )}
    </section>
  );
}

export default function TasteDialog() {
  const set = useStore((s) => s.set);
  const close = () => set({ modal: null });
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const [confirm, setConfirm] = useState(false);
  const [perf, setPerf] = useState<PerformanceReport | null>(null);
  useEffect(() => {
    const read = () => void performanceReport().then(setPerf);
    void loadTaste().then(() => (refresh(), read()));
    const off = onTasteChange(() => (refresh(), read()));
    return () => void off();
  }, []);
  const n = tasteEntries().length;
  const kinds = tasteKinds();

  return (
    <Modal
      title="Your taste"
      onClose={close}
      width={560}
      footer={
        <>
          <span className="muted">Stored on this computer, across all your projects.</span>
          {n > 0 &&
            (confirm ? (
              <Button onClick={() => (clearTaste(), setConfirm(false))} title="Rows you already marked won't be learned again; new ones will.">
                Forget all {n}?
              </Button>
            ) : (
              <Button onClick={() => setConfirm(true)}>Clear history</Button>
            ))}
          <Button primary onClick={close}>
            Done
          </Button>
        </>
      }
    >
      <p className="muted taste-note">
        Every row you get done or set aside is measured: its type sizes, how busy it is, its colors, spacing and alignment. The reasons you give are matched to those numbers, and new
        drafts are checked against the middle half of what you liked (lint calls it “taste”).
      </p>
      {kinds.length ? kinds.map((k) => <KindCard key={k} kind={k} />) : <p className="muted taste-note">Nothing yet. Export a few posts, or set a few drafts aside, ideally saying why.</p>}
      {perf && <PerfCard report={perf} />}
    </Modal>
  );
}
