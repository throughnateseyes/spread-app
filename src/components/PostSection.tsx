import { CAPTION_FOLD, CAPTION_MAX, captionProblems } from '../facts';
import { listingName } from '../listing';
import { useStore } from '../store';
import { Button, Section } from '../ui/controls';
import { openListing } from './ListingDialog';
import { openPhotoSwap } from './PhotoSwapDialog';

// What goes up with the design: the caption, the listing it is about, and its photo set. The caption is
// kept on the row, shown in Preview, and saved beside the exported slides.

export function PostSection() {
  const doc = useStore((s) => s.doc);
  const social = doc.kind === 'carousel' || (doc.kind === 'document' && doc.page?.units === 'px');
  if (doc.kind === 'document' && !social) return null;
  const caption = doc.caption ?? '';
  const problems = caption ? captionProblems(caption, doc.listing) : [];
  const l = doc.listing;
  const copy = () => {
    void navigator.clipboard?.writeText(caption.trim()).then(
      () => useStore.getState().toast('Caption copied', 'success'),
      () => useStore.getState().toast("Couldn't copy the caption", 'error'),
    );
  };
  return (
    <Section title={social ? 'Post' : 'Listing'}>
      {social && (
        <>
          <label className="inbox-field">
            <span className="inbox-label">
              Caption{' '}
              <span className={`inbox-count ${caption.length > CAPTION_MAX ? 'warn' : ''}`} title={`Instagram shows about the first ${CAPTION_FOLD} characters, then “more”.`}>
                {caption.length.toLocaleString('en-US')}/{CAPTION_MAX.toLocaleString('en-US')}
              </span>
            </span>
            <textarea className="text-area post-caption" rows={caption ? 7 : 3} value={caption} placeholder="What goes up with the slides" onChange={(e) => useStore.getState().updateBoard(doc.id, { caption: e.target.value || undefined })} />
          </label>
          {problems.map((p) => (
            <div key={p} className="hint warn">
              {p}
            </div>
          ))}
          {caption && (
            <Button className="block" onClick={copy}>
              Copy caption
            </Button>
          )}
        </>
      )}
      {l && (
        <div className="post-listing">
          <a href={l.url} target="_blank" rel="noreferrer" title={l.url}>
            {listingName(l)}
          </a>
          <span>
            {l.available === false ? 'Off the market' : l.price ? `$${l.price.toLocaleString('en-US')}` : 'No price'} on {new Date(l.readAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
          </span>
        </div>
      )}
      <Button className="block" title={l ? 'Read the page again, or start from another listing' : 'Fill the facts and photos from a listing page'} onClick={() => openListing()}>
        {l ? 'Check the listing…' : 'Fill from a listing link…'}
      </Button>
      {!doc.finished && (
        <Button className="block" title="Put a sharper set of the same photos in. Every crop stays." onClick={() => openPhotoSwap()}>
          Swap in a new photo set…
        </Button>
      )}
    </Section>
  );
}
