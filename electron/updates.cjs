// Updates for the installed Windows app (electron-updater, GitHub releases; the repo is build.publish
// in package.json). It checks a minute after launch and every six hours, downloads in the background
// and installs when Spread quits; the renderer gets 'update-ready' to offer a restart now.
// The Mac app is built and installed from the source on the same machine, so it never checks.
const { app } = require('electron');

const SIX_HOURS = 6 * 60 * 60 * 1000;
let updater = null;
let ready = null;
let lastError = null;

function enabled() {
  return app.isPackaged && process.platform === 'win32' && !process.env.SPREAD_NO_UPDATES;
}

/** Starts checking. send(channel, payload) reaches the window. */
function start(send) {
  if (!enabled()) return;
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
  } catch (e) {
    console.warn('Updates unavailable:', e.message);
    return;
  }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.logger = null;
  updater.on('update-downloaded', (info) => {
    ready = { version: info.version };
    send('update-ready', ready);
  });
  updater.on('error', (e) => {
    lastError = String((e && e.message) || e).split('\n')[0];
  });
  const check = () => updater.checkForUpdates().catch((e) => (lastError = String((e && e.message) || e).split('\n')[0]));
  setTimeout(check, 60_000);
  setInterval(check, SIX_HOURS);
}

/** For the renderer: whether updates run here, and a version waiting to install. */
function status() {
  return { enabled: !!updater, version: app.getVersion(), ready, error: lastError };
}

/** -1, 0 or 1: how version a compares with b ("0.9.3" style). */
function compare(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

/** The newest published release, read from GitHub (the public release repo; nothing is sent but the request). */
async function latestRelease() {
  const pub = (require('../package.json').build?.publish || [])[0] || { owner: 'throughnateseyes', repo: 'spread-app' };
  const r = await fetch(`https://api.github.com/repos/${pub.owner}/${pub.repo}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Spread-update-check' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`GitHub answered ${r.status}.`);
  const j = await r.json();
  return String(j.tag_name || '').replace(/^v/, '');
}

/**
 * Checks now. Resolves to { current, version, available, downloading, manual }: version is the
 * newest release. Where the updater runs (the installed Windows app) a newer one starts downloading
 * and 'update-ready' follows; elsewhere (the Mac app, built from the source) it only says what's out.
 */
async function checkNow() {
  const current = app.getVersion();
  if (updater) {
    if (ready) return { current, version: ready.version, available: true, downloading: false, ready: true, manual: false };
    const r = await updater.checkForUpdates();
    const latest = r && r.updateInfo ? r.updateInfo.version : current;
    const available = compare(latest, current) > 0;
    return { current, version: latest, available, downloading: available, ready: false, manual: false };
  }
  const latest = await latestRelease();
  return { current, version: latest || current, available: !!latest && compare(latest, current) > 0, downloading: false, ready: false, manual: true };
}

/** Quits and installs the downloaded update, then reopens Spread. */
function installNow() {
  if (updater && ready) updater.quitAndInstall(true, true);
}

module.exports = { start, status, checkNow, installNow, compare };
