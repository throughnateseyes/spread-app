import { useStore } from './store';
import { native } from './platform';
import { loadTaste, recordRow, tasteCleared, tasteEntries, verdictOf, splitReasons } from './taste';
import { postEntries, recordPost } from './performance';
import type { Doc } from './types';

// Keeps the taste log in step with the open project: a row is measured when the user picks,
// rejects or finishes it (or changes the reason), and dropped when they clear the verdict. When a
// project opens, rows it already has verdicts for are measured in the background, so the taste
// profile starts from the user's history, not from zero.

const stamp = (b: Doc) => `${b.status ?? ''}|${b.finished?.at ?? ''}|${b.statusReason ?? ''}|${b.finished?.why ?? ''}|${b.performance?.at ?? ''}`;

/** The project's identity in the log: its file, or its name until it's saved. */
export const projectKey = () => {
  const s = useStore.getState();
  return s.filePath ?? `unsaved:${s.project.name}`;
};

export function startTasteRecorder() {
  if (!native?.tasteRead) return;
  let seen = new Map<string, string>();
  let lastProject = '';
  let timer = 0;
  const queue: Doc[] = [];
  /** Rows queued only because their post numbers changed: their verdict is already logged (or was cleared). */
  const postOnly = new Set<string>();
  let draining = false;

  // Measuring is cheap per row, but a project can have hundreds: a few at a time, between frames.
  const drain = () => {
    if (draining) return;
    draining = true;
    const step = () => {
      const s = useStore.getState();
      const key = projectKey();
      for (const b of queue.splice(0, 4)) {
        // The row may have changed or gone since it was queued: judge it as it is now.
        const now = s.project.boards.find((x) => x.id === b.id);
        if (!now) continue;
        if (!postOnly.delete(b.id)) {
          const said = recordRow(now, key, s.project.brandId ?? null);
          if (said) s.toast(said, 'success');
        }
        recordPost(now, key);
      }
      if (queue.length) window.setTimeout(step, 30);
      else draining = false;
    };
    step();
  };

  const check = () => {
    const s = useStore.getState();
    const key = projectKey();
    const opened = key !== lastProject;
    if (opened) {
      lastProject = key;
      seen = new Map();
    }
    const logged = opened ? new Map(tasteEntries().filter((e) => e.project === key).map((e) => [e.boardId, e])) : null;
    const posted = opened ? new Map(postEntries().filter((e) => e.project === key).map((e) => [e.boardId, e])) : null;
    for (const b of s.project.boards) {
      const v = stamp(b);
      if (seen.get(b.id) === v) continue;
      seen.set(b.id, v);
      if (logged) {
        // Just opened: measure only rows whose verdict (or post numbers) the log doesn't have yet.
        const e = logged.get(b.id);
        const verdict = verdictOf(b);
        const reasons = [...splitReasons(b.statusReason), ...(b.finished?.why?.trim() ? [b.finished.why.trim()] : [])];
        // After "Clear", verdicts from before stay forgotten; only new ones are learned.
        const tasteStale = (verdict || e) && !(!e && tasteCleared()) && !(e && e.verdict === verdict && e.reasons.join('|') === reasons.join('|'));
        const postStale = (b.performance?.at ?? null) !== (posted!.get(b.id)?.numbers.at ?? null);
        if (!tasteStale && !postStale) continue;
        if (!tasteStale) postOnly.add(b.id);
      }
      queue.push(b);
    }
    if (queue.length) drain();
  };

  void loadTaste().then(() => {
    check();
    useStore.subscribe((st, prev) => {
      if (st.project === prev.project && st.filePath === prev.filePath) return;
      clearTimeout(timer);
      timer = window.setTimeout(check, 600);
    });
  });
}
