import { useMemo, useState } from 'react';
import { create } from 'zustand';
import { useThumbUrl } from '../assets';
import { choosePhotos, importToTray } from '../importer';
import { applySwap, planSwap, rowsWith, type SwapPlan } from '../photoswap';
import { useStore } from '../store';
import { Button, Modal, Select, Toggle } from '../ui/controls';
import './listingcards.css';

// "Swap in a new photo set…": choose the new photos, check what was matched to what, swap.

const useSwap = create<{ boardId: string | null }>(() => ({ boardId: null }));

export function openPhotoSwap(boardId?: string) {
  const s = useStore.getState();
  const id = boardId ?? s.project.activeBoardId;
  if (id !== s.project.activeBoardId) s.setActiveBoard(id);
  useSwap.setState({ boardId: id });
}

const close = () => useSwap.setState({ boardId: null });

export default function PhotoSwapDialog() {
  const boardId = useSwap((s) => s.boardId);
  return boardId ? <PhotoSwap key={boardId} boardId={boardId} /> : null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "Slide 1", "Slides 1 and 2", "Slides 1, 2 and 5". */
const slidesText = (list: number[], unit: string) => {
  const n = list.map((i) => i + 1);
  if (!n.length) return '';
  return n.length === 1 ? `${unit} ${n[0]}` : `${unit}s ${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
};

function Thumb({ id }: { id: string }) {
  const url = useThumbUrl(id);
  return url ? <img src={url} alt="" draggable={false} /> : <span />;
}

function PhotoSwap({ boardId }: { boardId: string }) {
  const doc = useStore((s) => s.project.boards.find((b) => b.id === boardId));
  const [plan, setPlan] = useState<SwapPlan | null>(null);
  /** The new photo chosen for each old one ('' keeps the old one). */
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [everyRow, setEveryRow] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [set, setSet] = useState<string[]>([]);
  const [inProject, setInProject] = useState(false);

  const match = async (ids: string[], sharper: boolean) => {
    setBusy('Comparing the photos…');
    const p = await planSwap(boardId, ids, { sharper });
    setPlan(p);
    setInProject(sharper);
    setSet(sharper ? p.items.flatMap((i) => (i.to ? [i.to] : [])) : ids);
    setPicks(Object.fromEntries(p.items.map((i) => [i.from, i.match === 'same' && i.to ? i.to : ''])));
  };
  const run = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const choose = (folder: boolean) =>
    run(async () => {
      const files = await choosePhotos(folder);
      if (!files.length) return;
      const { metas, failed } = await importToTray(files, (d, t) => setBusy(`Reading ${d} of ${t}…`));
      if (!metas.length) throw new Error(failed.length ? 'None of those photos could be read.' : 'There are no photos in there.');
      await match(metas.map((m) => m.id), false);
      if (failed.length) setError(`Couldn't read ${failed.join(', ')}.`);
    });

  const unit = doc?.kind === 'document' ? 'Page' : 'Slide';
  const pairs = useMemo(() => Object.entries(picks).filter(([, to]) => to).map(([from, to]) => ({ from, to })), [picks]);
  const others = useMemo(() => rowsWith(pairs.map((p) => p.from), boardId), [pairs, boardId, doc]);

  const swap = () =>
    run(async () => {
      setBusy('Swapping…');
      const r = await applySwap(everyRow ? [boardId, ...others] : [boardId], pairs);
      useStore.getState().toast(`Swapped ${plural(pairs.length, 'photo')}${r.boards.length > 1 ? ` on ${r.boards.length} rows` : ''}. ${r.moved.length ? `Look at ${slidesText([...new Set(r.moved.filter((m) => m.boardId === boardId).map((m) => m.slide))].sort((a, b) => a - b), unit.toLowerCase()) || 'the other rows'}: the new photo shows a little less there.` : 'Every crop kept.'}`, 'success');
      close();
    });

  if (!doc) return null;
  const maybes = plan?.items.filter((i) => i.match === 'maybe').length ?? 0;
  const status = !plan
    ? 'Matched by what each photo shows, so file names don’t matter.'
    : !plan.items.length
      ? 'There are no photos on this row.'
      : `${pairs.length} of ${plan.items.length} will change${maybes ? `. Look at the ${maybes === 1 ? 'one' : maybes} marked “Same picture?”` : ''}.`;

  return (
    <Modal
      title="Swap in a new photo set"
      width={720}
      onClose={close}
      footer={
        <>
          <span className="lc-status">{busy ?? (error ? <span className="lc-error">{error}</span> : status)}</span>
          <Button onClick={close}>Cancel</Button>
          {plan && (
            <Button primary disabled={!!busy || !pairs.length} onClick={() => void swap()}>
              Swap {plural(pairs.length, 'photo')}
            </Button>
          )}
        </>
      }
    >
      <div className="lc">
        <div className="lc-row">
          <Button primary={!plan} disabled={!!busy} onClick={() => void choose(true)}>
            Choose a folder…
          </Button>
          <Button disabled={!!busy} onClick={() => void choose(false)}>
            Choose photos…
          </Button>
          <Button disabled={!!busy} title="Find larger copies among the photos already in this project" onClick={() => void run(() => match(doc.assetOrder, true))}>
            Look in this project
          </Button>
        </div>
        {!plan && <p className="lc-note">Pick the sharp versions of the photos on “{doc.name}”. Each one replaces its match, with the same part of the picture showing.</p>}
        {plan && !!plan.items.length && (
          <div className="lc-table">
            <table>
              <thead>
                <tr>
                  <th>On the row</th>
                  <th />
                  <th>New</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {plan.items.map((i) => {
                  const a = doc.assets[i.from];
                  const to = picks[i.from];
                  const b = to ? doc.assets[to] : null;
                  const size = (m: typeof a) => `${m.width} × ${m.height}`;
                  // The likely one stays easy to pick, and named, even when it isn't chosen.
                  const choices = [...new Set([...(i.to ? [i.to] : []), ...set])].filter((id) => doc.assets[id]);
                  return (
                    <tr key={i.from}>
                      <td className="ps-photo">
                        <Thumb id={i.from} />
                      </td>
                      <td>
                        {doc.kind === 'email' ? plural(i.layers, 'picture') : slidesText(i.slides, unit)}
                        <br />
                        <span className="lc-sub">{size(a)}</span>
                      </td>
                      <td className="ps-photo">{to || i.to ? <div className={to ? '' : 'ps-off'}><Thumb id={to || i.to!} /></div> : <span />}</td>
                      <td>
                        <Select
                          title="New photo"
                          value={to}
                          options={[{ value: '', label: 'Keep the old one' }, ...choices.map((id) => ({ value: id, label: doc.assets[id].name }))]}
                          onChange={(v) => setPicks({ ...picks, [i.from]: v })}
                        />
                        <span className="lc-sub">
                          {b ? size(b) : i.match === 'maybe' ? <i>Same picture? Pick it if so</i> : i.match === 'smaller' ? 'The new copy is smaller' : i.match === 'already' ? 'This very file is already on it' : i.match === 'none' ? inProject ? 'No larger copy in this project' : 'No match in the new set' : 'Kept'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {plan && !!plan.linked.length && <p className="lc-note warn">{plural(plan.linked.length, 'picture loads', 'pictures load')} from a web address of {plan.linked.length === 1 ? 'its' : 'their'} own, so {plan.linked.length === 1 ? 'it stays' : 'they stay'} as {plan.linked.length === 1 ? 'it is' : 'they are'}. Change the address in the right panel.</p>}
        {plan && others.length > 0 && <Toggle checked={everyRow} onChange={setEveryRow} label={`Also on the ${others.length === 1 ? 'other row' : `${others.length} other rows`} using these photos`} />}
      </div>
    </Modal>
  );
}
