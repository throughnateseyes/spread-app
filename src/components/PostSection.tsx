import { CAPTION_FOLD, CAPTION_MAX, captionProblems } from '../facts';
import { listingName } from '../listing';
import { useStore } from '../store';
import type { Doc } from '../types';
import { IconButton, PanelRow, Section } from '../ui/controls';
import { ICON_DENSE, IconCopy } from '../ui/icons';
import { openListing } from './ListingDialog';
import { openPhotoSwap } from './PhotoSwapDialog';

// What goes up with the design: the caption, the listing it is about, and its photo set. The caption is
// kept on the row, shown in Preview, and saved beside the exported slides.

/** Rows that go up on Instagram: a carousel, or a single post sized in pixels. */
export const isSocial = (doc: Doc) => doc.kind === 'carousel' || (doc.kind === 'document' && doc.page?.units === 'px');

export function CaptionSection() {
  const doc = useStore((s) => s.doc);
  const caption = doc.caption ?? '';
  const problems = caption ? captionProblems(caption, doc.listing) : [];
  const copy = () => {
    void navigator.clipboard?.writeText(caption.trim()).then(
      () => useStore.getState().toast('Caption copied', 'success'),
      () => useStore.getState().toast("Couldn't copy the caption", 'error'),
    );
  };
  return (
    <Section
      title="Caption"
      actions={
        caption ? (
          <>
            <span className={`inbox-count muted ${caption.length > CAPTION_MAX ? 'warn' : ''}`} title={`Instagram shows about the first ${CAPTION_FOLD} characters, then “more”.`}>
              {caption.length.toLocaleString('en-US')}
            </span>
            <IconButton className="small" title="Copy caption" onClick={copy}>
              <IconCopy size={ICON_DENSE} />
            </IconButton>
          </>
        ) : undefined
      }
    >
      <textarea className="text-area post-caption" aria-label="Caption" rows={caption ? 7 : 3} value={caption} placeholder="What goes up with the slides" onChange={(e) => useStore.getState().updateBoard(doc.id, { caption: e.target.value || undefined })} />
      {problems.map((p) => (
        <div key={p} className="hint warn">
          {p}
        </div>
      ))}
    </Section>
  );
}

/** The listing this is about, and its photo set: one line each. */
export function ListingRows() {
  const doc = useStore((s) => s.doc);
  const l = doc.listing;
  const read = l && `${l.available === false ? 'Off the market' : l.price ? `$${l.price.toLocaleString('en-US')}` : 'No price'} on ${new Date(l.readAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
  return (
    <>
      <PanelRow label={l ? 'Listing' : 'Fill from a listing link'} value={l && listingName(l)} title={l ? `${read}. Read the page again, or start from another listing` : 'Fill the facts and photos from a listing page'} onClick={() => openListing()} />
      <PanelRow label="Swap in a new photo set" title="Put a sharper set of the same photos in. Every crop stays." onClick={() => openPhotoSwap()} />
    </>
  );
}
