import { useMemo, useState } from 'react';
import { useStore } from '../store';
import { Button, Modal } from '../ui/controls';
import { cleanNumbers, FIELDS, keepRate, numbersLine, parseInsights, pct } from '../performance';
import type { PostNumbers } from '../types';
import './library.css';
import './storage.css';

// How a post did: the user pastes its Instagram insights (or types the numbers) onto the row it was
// made from. No Instagram login: the numbers are whatever they paste. Spread ranks posts by how many
// of the people reached saved or shared them, and Claude starts the next one from what did best.

type Draft = Record<string, string>;

const toDraft = (p: PostNumbers | undefined): Draft => {
  const d: Draft = {};
  for (const { key } of FIELDS) if (p?.[key] !== undefined) d[key] = String(p[key]);
  if (p?.postedAt) d.postedAt = new Date(p.postedAt).toISOString().slice(0, 10);
  if (p?.url) d.url = p.url;
  return d;
};

export default function PostNumbersDialog() {
  const set = useStore((s) => s.set);
  const board = useStore((s) => s.doc);
  const close = () => set({ modal: null });
  const [paste, setPaste] = useState('');
  const [draft, setDraft] = useState<Draft>(() => toDraft(board.performance));
  const [read, setRead] = useState<string[]>([]);

  const numbers = useMemo(() => cleanNumbers({ ...draft, postedAt: draft.postedAt ? `${draft.postedAt}T12:00:00` : undefined }), [draft]);
  const has = FIELDS.some((f) => numbers[f.key] !== undefined);
  const k = keepRate(numbers);

  const onPaste = (text: string) => {
    setPaste(text);
    const found = parseInsights(text);
    const keys = Object.keys(found);
    setRead(keys);
    if (keys.length) setDraft((d) => ({ ...d, ...Object.fromEntries(Object.entries(found).map(([key, v]) => [key, String(v)])) }));
  };

  const save = () => {
    const s = useStore.getState();
    s.updateBoard(board.id, { performance: { ...numbers, at: Date.now() } });
    s.toast(`Saved: ${numbersLine(numbers)}`, 'success');
    close();
  };
  const remove = () => {
    useStore.getState().updateBoard(board.id, { performance: undefined });
    close();
  };

  return (
    <Modal
      title={`Instagram numbers · ${board.name}`}
      onClose={close}
      width={480}
      footer={
        <>
          <span className="muted">{k !== null ? `${pct(k)} saved or shared` : numbers.reach ? 'Add saves or shares to rank it' : 'Add reach to rank it'}</span>
          {board.performance && <Button onClick={remove}>Remove</Button>}
          <Button onClick={close}>Cancel</Button>
          <Button primary onClick={save} disabled={!has}>
            Save
          </Button>
        </>
      }
    >
      <label className="lib-field">
        <span className="em-label">Paste the post’s insights</span>
        <textarea
          className="brands-text"
          rows={4}
          autoFocus
          value={paste}
          onChange={(e) => onPaste(e.target.value)}
          placeholder={'Copy the numbers from the post’s View insights in Instagram (or Meta Business Suite) and paste them here, e.g.\nAccounts reached 3,204 · Saves 96 · Shares 41'}
        />
      </label>
      {paste.trim() && <p className="hint">{read.length ? `Read ${read.join(', ')}. Check them below.` : 'No numbers found in that. Type them below.'}</p>}
      <div className="post-fields">
        {FIELDS.map((f) => (
          <label key={f.key} className="lib-field">
            <span className="em-label">{f.label}</span>
            <div className="field">
              <input inputMode="numeric" value={draft[f.key] ?? ''} placeholder="–" onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))} />
            </div>
          </label>
        ))}
        <label className="lib-field">
          <span className="em-label">Posted on</span>
          <div className="field">
            <input type="date" value={draft.postedAt ?? ''} onChange={(e) => setDraft((d) => ({ ...d, postedAt: e.target.value }))} />
          </div>
        </label>
      </div>
      <label className="lib-field">
        <span className="em-label">Post link (optional)</span>
        <div className="field">
          <input value={draft.url ?? ''} placeholder="https://www.instagram.com/p/…" onChange={(e) => setDraft((d) => ({ ...d, url: e.target.value }))} />
        </div>
      </label>
      <p className="hint">Numbers settle over a week. Paste them again later and the new ones replace these. Your taste view (app menu) ranks every post you’ve added.</p>
    </Modal>
  );
}
