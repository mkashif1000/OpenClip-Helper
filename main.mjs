/**
 * OpenClip Helper (desktop app): waits in the tray and lets the OpenClip
 * website import videos from links. The work is done by core/helper-core.mjs;
 * this file adds the tray, the window, the folder chooser, notifications,
 * "start with Windows" and the openclip:// link that wakes it up.
 */
import { app, BrowserWindow, Menu, Notification, Tray, dialog, nativeImage, shell } from 'electron';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import updater from 'electron-updater';
import { createHelper } from './core/helper-core.mjs';

const { autoUpdater } = updater;

const here = dirname(fileURLToPath(import.meta.url));
const ICON = join(here, 'assets', 'icon.png');
// Windows draws the taskbar and title bar from the .ico (sharp at every size); notifications use the PNG.
const WIN_ICON = process.platform === 'win32' ? join(here, 'assets', 'icon.ico') : ICON;
const TRAY = join(here, 'assets', 'tray.png');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.setAppUserModelId(process.env.OPENCLIP_HELPER_TEST && process.env.OPENCLIP_HELPER_AUMID ? process.env.OPENCLIP_HELPER_AUMID : 'app.openclip.helper');
// openclip:// opens (or wakes) the helper. The installer registers it too.
// OPENCLIP_HELPER_TEST=1 runs it without touching Windows (no openclip:// link, no start at sign-in).
const TEST = !!process.env.OPENCLIP_HELPER_TEST;
if (TEST) { /* leave the system alone */ }
else if (process.defaultApp) app.setAsDefaultProtocolClient('openclip', process.execPath, [resolve(process.argv[1] ?? '.')]);
else app.setAsDefaultProtocolClient('openclip');

/** Started by Windows at sign-in, or woken by the website: stay in the tray. */
const quiet = (argv) => argv.includes('--hidden') || argv.some((a) => /^openclip:\/\/(start|wake)/i.test(a));

let win = null;
let tray = null;
let helper = null;
let quitting = false;

/** Updates of the app itself, from the GitHub releases (yt-dlp has its own updates in the core). */
const upd = { version: app.getVersion(), state: 'idle', next: '', pct: 0, error: '', checkedAt: 0 };
const checkUpdate = () => {
  if (upd.state === 'off' || upd.state === 'downloading' || upd.state === 'ready') return;
  // Failures arrive as the 'error' event too; this only covers one that didn't.
  void autoUpdater.checkForUpdates().catch(() => { if (upd.state === 'checking' || upd.state === 'idle') upd.state = 'error'; });
};
const installUpdate = () => {
  if (upd.state !== 'ready') return;
  quitting = true;
  helper?.close();
  autoUpdater.quitAndInstall(true, true); // quiet install, then start again
};
function setupUpdates() {
  // Only the installed app updates (not `npm start` or a test run).
  // OPENCLIP_HELPER_TEST_UPDATES=1 lets a test run check (but not download) to try the update feed.
  const tryFeed = TEST && !!process.env.OPENCLIP_HELPER_TEST_UPDATES;
  if ((TEST && !tryFeed) || !app.isPackaged) { upd.state = 'off'; return; }
  autoUpdater.autoDownload = !tryFeed;
  autoUpdater.autoInstallOnAppQuit = true; // a downloaded update also goes in when the app quits or Windows restarts
  autoUpdater.on('checking-for-update', () => { upd.state = 'checking'; upd.error = ''; });
  autoUpdater.on('update-not-available', () => { upd.state = 'latest'; upd.checkedAt = Date.now(); });
  autoUpdater.on('update-available', (i) => { upd.state = 'downloading'; upd.next = i.version; upd.pct = 0; });
  autoUpdater.on('download-progress', (p) => { upd.pct = p.percent || 0; });
  autoUpdater.on('update-downloaded', (i) => {
    upd.state = 'ready'; upd.next = i.version; upd.pct = 100;
    tray?.setContextMenu(trayMenu());
    if (Notification.isSupported()) {
      const n = new Notification({ title: 'OpenClip Helper update ready', body: `Version ${i.version} is downloaded. Click to restart and use it, or it goes in next time the app starts.`, icon: ICON });
      n.on('click', installUpdate);
      n.show();
    }
  });
  autoUpdater.on('error', (e) => {
    const msg = String(e?.message || e);
    // A release without update files (like 1.0.0) just means there's nothing newer to get.
    if (/latest\.yml|HttpError: 404/.test(msg)) { upd.state = 'latest'; upd.checkedAt = Date.now(); return; }
    upd.state = 'error'; upd.error = msg.split('\n')[0].slice(0, 160);
  });
  setTimeout(checkUpdate, 15_000);
  setInterval(checkUpdate, 6 * 3600_000).unref?.();
}

function showWindow() {
  if (!helper) return;
  if (!win) {
    win = new BrowserWindow({
      width: 640, height: 820, minWidth: 420, minHeight: 500, show: false, backgroundColor: '#16181d', autoHideMenuBar: true,
      title: 'OpenClip Helper', icon: WIN_ICON, webPreferences: { contextIsolation: true, sandbox: true },
    });
    win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
    win.on('close', (e) => {
      if (quitting) return;
      e.preventDefault();
      win.hide();
      // The first time: say where it went.
      if (!helper.settings.get().closeTip && Notification.isSupported()) {
        helper.settings.set({ closeTip: true });
        new Notification({ title: 'OpenClip Helper is still running', body: 'It waits in the tray by the clock so OpenClip can import links. Right-click its icon to open it or quit.', icon: ICON }).show();
      }
    });
    win.once('ready-to-show', () => win.show());
    void win.loadURL(`http://127.0.0.1:${helper.port}/app`);
  } else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

function applyLogin(s) {
  if (process.platform === 'linux' || process.defaultApp || TEST) return; // only for the installed app
  app.setLoginItemSettings({ openAtLogin: !!s.startWithWindows, args: ['--hidden'] });
}

function trayMenu() {
  const s = helper.settings.get();
  return Menu.buildFromTemplate([
    ...(upd.state === 'ready' ? [{ label: `Restart to update (version ${upd.next})`, click: installUpdate }, { type: 'separator' }] : []),
    { label: 'Open OpenClip Helper', click: showWindow },
    { label: 'Open the download folder', click: () => void shell.openPath(s.folder) },
    { type: 'separator' },
    { label: 'Start with Windows', type: 'checkbox', checked: !!s.startWithWindows, click: (item) => { const n = helper.settings.set({ startWithWindows: item.checked }); applyLogin(n); } },
    { type: 'separator' },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]);
}

/** The tray tip shows what's downloading. */
function refreshTray() {
  if (!tray) return;
  const running = [...helper.jobs.values()].filter((j) => !['done', 'error', 'cancelled'].includes(j.status));
  tray.setToolTip(running.length
    ? `OpenClip Helper: ${running.length === 1 ? `${Math.round(running[0].pct)}% ${running[0].title || 'downloading'}`.slice(0, 120) : `${running.length} downloads`}`
    : 'OpenClip Helper: ready');
}

app.on('second-instance', (_e, argv) => { if (!quiet(argv)) showWindow(); });
// Closing the window keeps the helper running in the tray.
app.on('window-all-closed', () => {});
app.on('before-quit', () => { quitting = true; helper?.close(); });

app.whenReady().then(async () => {
  helper = createHelper({
    dataDir: app.getPath('userData'),
    // A test run can use another port, next to an installed copy.
    port: TEST && process.env.OPENCLIP_HELPER_PORT ? Number(process.env.OPENCLIP_HELPER_PORT) : undefined,
    uiDir: join(here, 'ui'),
    hooks: {
      isApp: true,
      appUpdate: () => ({ ...upd }),
      checkAppUpdate: checkUpdate,
      installAppUpdate: installUpdate,
      async pickFolder(current) {
        showWindow();
        win.setAlwaysOnTop(true);
        const r = await dialog.showOpenDialog(win, { title: 'Where should downloads go?', defaultPath: current, properties: ['openDirectory', 'createDirectory'] });
        win.setAlwaysOnTop(false);
        return r.canceled ? null : r.filePaths[0] ?? null;
      },
      showItem: (p) => shell.showItemInFolder(p),
      trash: (p) => shell.trashItem(p),
      openPath: (p) => void shell.openPath(p),
      onSettings: (s) => { applyLogin(s); tray?.setContextMenu(trayMenu()); },
      onJobDone(job) {
        if (job.forSite || !Notification.isSupported()) return;
        const n = new Notification({ title: job.status === 'done' ? 'Download finished' : 'Download failed', body: job.title || job.url, icon: ICON });
        n.on('click', () => (job.savedTo ? shell.showItemInFolder(job.savedTo) : showWindow()));
        n.show();
      },
    },
  });

  const ok = await helper.start();
  if (!ok) {
    dialog.showErrorBox('OpenClip Helper', `Another program is using port ${helper.port}, which OpenClip Helper needs. Close it and open OpenClip Helper again.`);
    quitting = true;
    app.quit();
    return;
  }

  applyLogin(helper.settings.get());
  setupUpdates();
  const img = nativeImage.createFromPath(TRAY);
  tray = new Tray(img.isEmpty() ? nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }) : img);
  tray.setContextMenu(trayMenu());
  tray.on('click', showWindow);
  refreshTray();
  setInterval(refreshTray, 1500).unref?.();

  // First run: get yt-dlp and ffmpeg (the window shows the progress).
  const t = helper.tools.state;
  if (!t.ytdlp || !t.ffmpeg) { void helper.tools.install(); showWindow(); }
  else if (!quiet(process.argv)) showWindow();
});
