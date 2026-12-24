import { deepClone } from './tree';
import type { ReferenceMeta, Saved } from './library';
import { doneDate } from './library';
import { native } from './platform';
import { openClosedProject } from './project';
import { useStore } from './store';
import type { Doc } from './types';
import { copyRowHere, fileName, useWorkspace } from './workspace';

// Going back to done work: finding the row a library reference came from, and starting a new post
// from it, whichever project it is in.

type Ref = Saved<ReferenceMeta>;

const showRow = () => requestAnimationFrame(() => window.dispatchEvent(new Event('spread:fit')));

/** The words were written for the post that went up. */
const NEW_POST = { caption: undefined } as const;

/**
 * A new, open row made from another row of this project, below the active one (one undo step).
 * Returns its id.
 */
export function startFromRow(srcId: string): string | null {
  const s = useStore.getState();
  const src = s.project.boards.find((b) => b.id === srcId);
  if (!src) return null;
  const anchor = s.project.activeBoardId;
  const before = s.project;
  const id = s.duplicateBoard(src.id, `${src.name.trim()} (new)`, `Based on ${src.name.trim()}${src.finished ? ` (done ${doneDate(src.finished.at)})` : ''}`);
  if (!id) return null;
  useStore.getState().changeProject((p) => {
    const from = p.boards.findIndex((b) => b.id === id);
    const [b] = p.boards.splice(from, 1);
    Object.assign(b, NEW_POST);
    p.boards.splice(p.boards.findIndex((x) => x.id === anchor) + 1, 0, b);
  });
  // Placing it is part of making it: one undo step.
  const after = useStore.getState();
  const i = after.past.lastIndexOf(before);
  if (i >= 0) useStore.setState({ past: after.past.slice(0, i + 1) });
  showRow();
  return id;
}

/** The project file a reference's row is in now, or null when no project on Home has it. */
export async function findOriginal(r: Ref): Promise<{ path: string; boardId: string } | null> {
  const src = r.source;
  if (!src) return null;
  const s = useStore.getState();
  // Where it was saved from, then projects of that name, then the open one, then the rest: files get
  // renamed, rows move between projects, and a copied file has the same rows as the one it came from.
  // Only each file's project.json is read.
  const open = s.filePath;
  const rank = (path: string) => (path === src.path ? 0 : fileName(path).toLowerCase() === src.projectName.toLowerCase() ? 1 : 2) + (path === open ? 0 : 0.5);
  const paths = useWorkspace
    .getState()
    .projects.filter((p) => !p.missing && p.path !== open)
    .map((p) => p.path)
    .concat(open ?? [])
    .sort((a, b) => rank(a) - rank(b));
  for (const path of paths) {
    try {
      const boards = path === open ? s.project.boards : (await openClosedProject(path)).project.boards;
      if (boards.some((b) => b.id === src.boardId)) return { path, boardId: src.boardId };
    } catch {
      // Unreadable or gone: try the next one.
    }
  }
  return null;
}

/** The layers kept with a reference, for when its row is gone. Its photos aren't kept, so their places are empty. */
async function savedLayers(r: Ref): Promise<Partial<Doc>> {
  const raw = await native!.readFile(`${r.dir}/board.json`);
  return JSON.parse(new TextDecoder().decode(raw.data)) as Partial<Doc>;
}

/**
 * A new, open row in this project made from a reference: its row with its photos, or, when that row
 * is gone, the layers saved with the reference with empty places for the photos.
 */
export async function startFromReference(r: Ref): Promise<{ boardId: string; photos: boolean }> {
  if (!native) throw new Error('This needs the Spread desktop app');
  const s = useStore.getState();
  const from = await findOriginal(r);
  let boardId: string | null;
  if (from && from.path === s.filePath) boardId = startFromRow(from.boardId);
  else {
    const name = `${r.name.trim()} (new)`;
    const note = `Based on ${r.name.trim()}${r.finishedAt ? ` (done ${doneDate(r.finishedAt)})` : ''}`;
    boardId = await copyRowHere(from, from ? null : deepClone(await savedLayers(r)), (b) => Object.assign(b, { name, note, ...NEW_POST }));
    showRow();
  }
  if (!boardId) throw new Error("Couldn't make the new row.");
  return { boardId, photos: !!from };
}
