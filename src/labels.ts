import type { SceneNode } from './types';
import { walk } from './tree';

const TYPE_NAME: Record<SceneNode['type'], string> = { image: 'Photo', text: 'Text', rect: 'Rectangle', ellipse: 'Ellipse', frame: 'Frame' };
/** Names nobody chose: what a new layer is called until someone (or Claude) names it. */
const UNNAMED = /^(text|frame|stack|row|column|group|auto layout|photo|image|rectangle|ellipse|unit)( \d+)?$/i;

const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 40);

/** What a layer is called in the panels: its own name, else the words in it, else its type. */
export function layerLabel(n: SceneNode): string {
  const name = n.name.replace(/\s*\[[^\]]*\]/g, '').replace(/^(Section|Email) \/ /, '').trim();
  if (name && !UNNAMED.test(name)) return name;
  if (n.type === 'text') return oneLine(n.text) || 'Text';
  if (n.type === 'frame') {
    let words = '';
    walk(n.children, (c) => {
      if (!words && c.type === 'text') words = oneLine(c.text);
    });
    if (words) return words;
  }
  return name || TYPE_NAME[n.type];
}
