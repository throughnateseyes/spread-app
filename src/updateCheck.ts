import { useEffect, useState } from 'react';
import { native } from './platform';
import { useStore } from './store';
import { flushSave } from './project';

// The version you're on, and a check for a newer one, from the Spread menu. The installed Windows
// app downloads a newer release itself (and installs it on quit, or now from the toast). The Mac
// app is built from the source on this machine, so its check only says whether a newer release is out.

/** This app's version (null outside the desktop app, or until it's known). */
export function useAppVersion(): string | null {
  const [v, setV] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void native?.updateStatus?.().then((s) => live && setV(s.version)).catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return v;
}

let checking = false;

export async function checkForUpdates() {
  const { toast: say, dismissToast } = useStore.getState();
  if (!native?.updateCheck || checking) return;
  checking = true;
  const wait = say('Checking for updates…', 'info');
  // The answer replaces the "checking" toast.
  const toast: typeof say = (...a) => (dismissToast(wait), say(...a));
  try {
    const r = await native.updateCheck();
    if (!r.ok) return toast(`Couldn't check for updates: ${r.error}`, 'error');
    if (r.ready)
      return toast(`Spread ${r.version} is downloaded and ready.`, 'success', {
        ms: 30_000,
        action: { label: 'Restart now', run: () => void flushSave().then((ok) => { if (ok) void native?.updateInstall?.(); }) },
      });
    if (!r.available) return toast(`You're on the latest version (Spread ${r.current}).`, 'success');
    if (r.downloading) return toast(`Spread ${r.version} is out (you have ${r.current}). Downloading it now: you'll be asked to restart when it's ready.`, 'info', { ms: 12_000 });
    toast(`Spread ${r.version} is out (you have ${r.current}). This Mac's copy is built from the source: ask Claude to install the latest.`, 'info', { ms: 12_000 });
  } catch (e) {
    toast(`Couldn't check for updates: ${(e as Error).message ?? e}`, 'error');
  } finally {
    checking = false;
  }
}
