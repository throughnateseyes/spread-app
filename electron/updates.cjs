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

/** Checks now. Resolves to { version, available } or throws. */
async function checkNow() {
  if (!updater) throw new Error(process.platform === 'win32' ? 'Updates only run in the installed app.' : 'On a Mac, Spread is updated by building it from the source.');
  const r = await updater.checkForUpdates();
  const latest = r && r.updateInfo ? r.updateInfo.version : app.getVersion();
  return { version: latest, available: latest !== app.getVersion() };
}

/** Quits and installs the downloaded update, then reopens Spread. */
function installNow() {
  if (updater && ready) updater.quitAndInstall(true, true);
}

module.exports = { start, status, checkNow, installNow };
