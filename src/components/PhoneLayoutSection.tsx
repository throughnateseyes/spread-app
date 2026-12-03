import { useStore } from '../store';
import { phoneStackSetting } from '../email/html';
import { Section, Segmented, Toggle } from '../ui/controls';
import type { FrameNode, SceneNode } from '../types';

// Phone layout on email boards: whether a row stacks on phones, and pictures that run edge to
// edge there. Both used to be hidden in layer-name tags ([stack] / [nostack]).

/** Unset means side by side: rows keep their desktop layout on phones unless set to stack. */
type StackChoice = 'stack' | 'side-by-side';

const hasPicture = (n: SceneNode): boolean => n.type === 'image' || (n.type === 'frame' && n.children.some((c) => c.visible && hasPicture(c)));

/** Drops the older name tags once the row has a real setting. */
const withoutStackTags = (name: string) => name.replace(/\s*\[(no)?stack\]/gi, '').trim() || name;

export function PhoneLayoutSection({ sel, upd }: { sel: SceneNode[]; upd: (fn: (n: SceneNode) => void, key?: string) => void }) {
  const emailStacks = useStore((s) => s.doc.email?.phoneLayout === 'stack');
  const rows = sel.filter((n): n is FrameNode => n.type === 'frame' && n.layout === 'row');
  const pictures = sel.filter((n) => n.type === 'image' || (n.type === 'frame' && hasPicture(n)));
  const showStack = rows.length > 0 && rows.length === sel.length;
  const showBleed = pictures.length > 0 && pictures.length === sel.length;
  if (!showStack && !showBleed) return null;

  const choices = rows.map((f): StackChoice => (phoneStackSetting(f) === 'stack' ? 'stack' : 'side-by-side'));
  const choice = choices.every((c) => c === choices[0]) ? choices[0] : null;
  const setStack = (v: StackChoice) =>
    upd((n) => {
      if (n.type !== 'frame') return;
      if (v === 'side-by-side') delete n.phoneStack;
      else n.phoneStack = v;
      n.name = withoutStackTags(n.name);
    });

  const bleed = pictures.every((n) => (n.type === 'image' || n.type === 'frame') && n.phoneFullWidth);
  const setBleed = (on: boolean) =>
    upd((n) => {
      if (n.type !== 'image' && n.type !== 'frame') return;
      if (on) n.phoneFullWidth = true;
      else delete n.phoneFullWidth;
    });

  return (
    <Section title="On phones">
      {showStack && (
        <>
          <Segmented<StackChoice>
            value={choice}
            options={[
              { value: 'side-by-side', label: 'Same as desktop', title: 'Keeps this layout on phones, shrunk to the screen' },
              { value: 'stack', label: 'Stack', title: 'One under another on phones' },
            ]}
            onChange={setStack}
          />
          <div className="hint">
            {choice === 'stack'
              ? emailStacks
                ? 'One under another on phones. Some sending tools (RentCafe) strip the styles that widen stacked columns, so they may not fill the screen there.'
                : 'Stacks only when the email is set to stack on phones (Export → On phones). Right now phones get the desktop layout.'
              : 'Looks the same on a phone, each cell taking its share of the screen. Check Preview: long text may wrap.'}
          </div>
        </>
      )}
      {showBleed && (
        <>
          <Toggle checked={bleed} onChange={setBleed} label="Full width on phones" title="The picture spans the phone screen edge to edge. Desktop doesn't change." />
          {bleed && <div className="hint">Edge to edge on phones, ignoring the padding around it. Desktop doesn't change.</div>}
        </>
      )}
    </Section>
  );
}
