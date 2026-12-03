/** The Spread mark ("Slip"): one disc cut along the seam and slid, left half up and right half down.
 *  Same geometry as docs/brand/spread-mark.svg; on a 64-unit grid the seam sits at x 30–34, so at
 *  16px its edges land on half pixels and stay crisp on Retina. One colour: it takes currentColor. */
export function BrandMark({ size = 16, className = 'brand-mark' }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 64 64" fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M30 4A21 21 0 0 0 30 46Z" />
      <path d="M34 18A21 21 0 0 1 34 60Z" />
    </svg>
  );
}
