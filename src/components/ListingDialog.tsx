import { useMemo, useState } from 'react';
import { create } from 'zustand';
import { croppedPhotoUrl, parseListingLinks, type ListingFacts } from '../email/listings';
import { fillFromListing, listingChanges, listingName, listingPhotos, planListing, readListingPage } from '../listing';
import { isElectron } from '../platform';
import { useStore } from '../store';
import { Button, Modal, Toggle } from '../ui/controls';
import './listingcards.css';

// "Fill from a listing link…": paste the link, see what the page says and what would change on the row,
// then fill it (or a copy of it, which is how the next post starts from the last good one).

const useListing = create<{ boardId: string | null }>(() => ({ boardId: null }));

export function openListing(boardId?: string) {
  const s = useStore.getState();
  const id = boardId ?? s.project.activeBoardId;
  if (id !== s.project.activeBoardId) s.setActiveBoard(id);
  useListing.setState({ boardId: id });
}

const close = () => useListing.setState({ boardId: null });

export default function ListingDialog() {
  const boardId = useListing((s) => s.boardId);
  return boardId ? <Listing key={boardId} boardId={boardId} /> : null;
}

const flat = (t: string) => t.replace(/\s*\n\s*/g, ' ');

function Listing({ boardId }: { boardId: string }) {
  const doc = useStore((s) => s.project.boards.find((b) => b.id === boardId));
  const [link, setLink] = useState(doc?.listing?.url ?? '');
  const [facts, setFacts] = useState<ListingFacts | null>(null);
  const [copy, setCopy] = useState(true);
  const [photos, setPhotos] = useState(true);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const url = useMemo(() => parseListingLinks(link)[0] ?? '', [link]);
  const f = facts && facts.url === url ? facts : null;
  const plan = useMemo(() => (doc && f ? planListing(doc, f) : null), [doc, f]);
  if (!doc) return null;
  const locked = !!doc.finished;
  const email = doc.kind === 'email';

  const run = async (label: string, fn: () => Promise<void>) => {
    setError(null);
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const check = () =>
    run('Reading the page…', async () => {
      const got = await readListingPage(url);
      const p = planListing(doc, got);
      setFacts(got);
      setOff(new Set());
      setCopy(locked || (!p.same && p.edits.length > 0));
      setPhotos(!p.same);
    });
  const fill = () =>
    run('Filling the row…', async () => {
      const got = photos && f!.photos.length ? await listingPhotos(f!, (d, t) => setBusy(`Got ${d} of ${t} photos…`)) : null;
      const r = await fillFromListing(boardId, f!, { copy: copy || locked, keep: [...off], photos: got, place: photos });
      const left = r.plan.check.length;
      const s = useStore.getState();
      s.toast(`${copy || locked ? `Made “${listingName(f!)}”` : 'Updated the row'}${left ? `. ${left === 1 ? 'One line is' : `${left} lines are`} still yours to write` : ''}.`, 'success');
      if (got?.skipped.length) s.toast(`Couldn't get ${got.skipped.length === 1 ? 'one photo' : `${got.skipped.length} photos`}`, 'error');
      if (copy || locked) requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));
      close();
    });

  const changes = f && doc.listing && plan?.same ? listingChanges(doc.listing, f) : null;
  const several = plan?.several ?? [];
  const n = plan ? plan.edits.filter((e) => !off.has(e.id)).length : 0;
  const line = f && [f.price ? `$${f.price.toLocaleString('en-US')}` : null, f.beds === 0 ? 'Studio' : f.beds !== null ? `${f.beds} bed` : null, f.baths !== null ? `${f.baths} bath` : null, f.sqft ? `${f.sqft.toLocaleString('en-US')} sq ft` : null, f.neighborhood].filter(Boolean).join(' · ');
  const status = !f ? 'Reads the rent, size, features and photos off the page.' : several.length ? 'This row is about several listings.' : plan!.same ? (n ? 'This row is about this listing.' : 'The row matches the page.') : n ? `${n} ${n === 1 ? 'layer changes' : 'layers change'}.` : 'Found nothing on the row to change.';

  return (
    <Modal
      title="Fill from a listing link"
      width={640}
      onClose={close}
      footer={
        <>
          <span className="lc-status">{busy ?? (error ? <span className="lc-error">{error}</span> : status)}</span>
          <Button onClick={close}>Cancel</Button>
          {f && !several.length ? (
            <Button primary disabled={!!busy} onClick={() => void fill()}>
              {copy || locked ? 'Make the new row' : n || photos ? 'Fill the row' : 'Save the listing'}
            </Button>
          ) : (
            <Button primary disabled={!!busy || !url || !!f} onClick={() => void check()}>
              Check the page
            </Button>
          )}
        </>
      }
    >
      <div className="lc">
        <div className="field">
          <input
            value={link}
            autoFocus
            spellCheck={false}
            placeholder="https://example.com/listing/123-main-street-unit-8/"
            aria-label="Listing link"
            onChange={(e) => setLink(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || !url || busy || f) return;
              e.preventDefault();
              void check();
            }}
          />
        </div>
        {!isElectron && <p className="lc-note">Reading listing pages needs the Spread desktop app.</p>}
        {f && (
          <>
            <div className="ls-head">
              {f.photos[0] && <img src={croppedPhotoUrl(f.photos[0], 192, 128)} alt="" />}
              <div>
                <b>{listingName(f)}</b>
                <br />
                {line}
                <br />
                <span className="lc-sub">{f.photos.length ? `${f.photos.length} photos` : 'No photos on the page'}</span>
              </div>
            </div>
            {f.available === false && <p className="lc-note warn">The page says this apartment is off the market.</p>}
            {changes && <p className={`lc-note ${changes.length ? 'warn' : ''}`}>{changes.length ? changes.join(' ') : 'Nothing has changed on the page since it was last read.'}</p>}
            {several.length > 0 && (
              <p className="lc-note warn">
                It names {several.slice(0, 4).join(', ')}
                {several.length > 4 ? ` and ${several.length - 4} more` : ''}, so one page can’t fill it. {email ? 'Use Fill cards from listing links instead.' : 'Start from a row about a single listing.'}
              </p>
            )}
            {plan && plan.edits.length > 0 && (
              <div className="lc-table ls-edits">
                <table>
                  <tbody>
                    {plan.edits.map((e) => (
                      <tr key={e.id} className={off.has(e.id) ? 'ls-off' : ''}>
                        <td className="lc-num">
                          <input
                            type="checkbox"
                            aria-label={`Change ${e.what}`}
                            checked={!off.has(e.id)}
                            onChange={() => {
                              const next = new Set(off);
                              if (!next.delete(e.id)) next.add(e.id);
                              setOff(next);
                            }}
                          />
                        </td>
                        <td className="lc-label">{e.what}</td>
                        <td>{flat(e.from)}</td>
                        <td>{flat(e.to)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {plan && plan.missing.length > 0 && <p className="lc-note">Not on the page, so left as it is: {plan.missing.join(', ')}.</p>}
            {plan && plan.check.length > 0 && (
              <div className="lc-note">
                Still yours to write if it’s about the other apartment:
                <ul className="ls-check">
                  {plan.check.map((c) => (
                    <li key={c.id}>{flat(c.text)}</li>
                  ))}
                </ul>
              </div>
            )}
            {!several.length && (
              <>
                {locked ? <p className="lc-note">This row is finished, so a new row is made from it.</p> : <Toggle checked={copy} onChange={setCopy} label="Make a new row and leave this one as it is" />}
                {f.photos.length > 0 && <Toggle checked={photos} onChange={setPhotos} label={plan?.same ? 'Bring the photos into the project' : 'Bring in the photos and put them on the slides, in page order'} />}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
