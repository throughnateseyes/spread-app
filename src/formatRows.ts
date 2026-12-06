import { useStore, currentLayout } from './store';
import { adaptBoard, FORMATS, readIdea, type FormatId } from './formats';
import { subjectMaps, type SubjectMap } from './subject';
import type { Doc } from './types';

// Puts a carousel's other formats in as new rows right below it, in one undo step. Used by the row
// menu and by spread_make_formats.

export interface MadeRow {
  format: FormatId;
  boardId: string;
  name: string;
  slides: number;
  size: string;
  notes: string[];
}

/** Subject maps for the main photo of each slide a format will use, so new crops land on the subject. */
export async function subjectsFor(src: Doc, slides?: number[]): Promise<Map<string, SubjectMap>> {
  const s = useStore.getState();
  const ideas = readIdea(src, src.id === s.doc.id ? currentLayout() : undefined);
  const pick = slides?.length ? slides : ideas.map((_, i) => i);
  const ids = pick.map((i) => ideas[i]?.photo?.node.assetId).filter((id): id is string => !!id);
  return subjectMaps(ids);
}

export async function addFormatRows(srcId: string, formats: FormatId[], opts: { slides?: number[]; name?: string; activate?: boolean; link?: string } = {}): Promise<MadeRow[]> {
  const first = useStore.getState().project.boards.find((b) => b.id === srcId);
  if (!first) throw new Error(`No row ${srcId}.`);
  // Reading the photos takes a moment; the row is read again after, as it is then.
  const subjects = await subjectsFor(first, opts.slides);
  const s = useStore.getState();
  const src = s.project.boards.find((b) => b.id === srcId);
  if (!src) throw new Error(`No row ${srcId}.`);
  const layout = src.id === s.doc.id ? currentLayout() : undefined;
  const made = formats.map((f) => ({ f, ...adaptBoard(src, f, { slides: opts.slides, layout, subjects, link: opts.link }) }));
  if (opts.name && made.length === 1) made[0].board.name = opts.name;
  const keep = s.project.activeBoardId;
  s.changeProject((p) => {
    let i = p.boards.findIndex((b) => b.id === srcId);
    for (const m of made) p.boards.splice(++i, 0, m.board);
    p.activeBoardId = opts.activate ? made[0].board.id : keep;
  });
  useStore.setState({ selection: [], editingTextId: null, croppingId: null });
  window.dispatchEvent(new CustomEvent('spread:fit', { detail: 'all' }));
  return made.map((m) => ({ format: m.f, boardId: m.board.id, name: m.board.name, slides: m.board.slides.length, size: `${m.board.slideWidth}x${m.board.slideHeight}`, notes: m.notes }));
}

export const formatLabel = (f: FormatId) => FORMATS[f].label;
