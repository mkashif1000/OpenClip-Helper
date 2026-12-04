/**
 * Finding, installing and updating the two programs the helper runs:
 * yt-dlp (gets the video) and ffmpeg (joins HD video and sound).
 *
 * A copy the helper installed itself lives in <dataDir>/bin and is kept up
 * to date. Otherwise a copy already on this computer (winget, scoop, pip,
 * brew) is used as it is.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const WIN = process.platform === 'win32';
const EXE = WIN ? '.exe' : '';

export const YTDLP_URL = WIN
  ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
  : process.platform === 'darwin' ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_macos'
    : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux';
/** ffmpeg builds made for yt-dlp (Windows). */
export const FFMPEG_URL = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip';

export function probe(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return r.status === 0 ? (r.stdout || '').trim().split(/\r?\n/)[0] : null;
  } catch { return null; }
}

/** Re-read PATH from the registry (a running program keeps its old PATH after an install). */
function refreshPath() {
  if (!WIN) return;
  const read = (hive) => {
    try {
      const r = spawnSync('reg', ['query', hive, '/v', 'Path'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      const m = (r.stdout || '').match(/Path\s+REG(?:_EXPAND)?_SZ\s+(.+)/i);
      return m ? m[1].trim().replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? '') : '';
    } catch { return ''; }
  };
  const BS = String.fromCharCode(92);
  const fresh = [read(['HKCU', 'Environment'].join(BS)), read(['HKLM', 'SYSTEM', 'CurrentControlSet', 'Control', 'Session Manager', 'Environment'].join(BS))].filter(Boolean).join(';');
  if (fresh) process.env.PATH = `${fresh};${process.env.PATH ?? ''}`;
}

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

function systemYtDlp() {
  if (process.env.OPENCLIP_YTDLP) return process.env.OPENCLIP_YTDLP;
  refreshPath();
  if (probe('yt-dlp', ['--version'])) return 'yt-dlp';
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const c = [];
  if (WIN) {
    c.push(join(local, 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'));
    try { const pk = join(local, 'Microsoft', 'WinGet', 'Packages'); for (const d of readdirSync(pk)) if (/^yt-dlp/i.test(d)) c.push(join(pk, d, 'yt-dlp.exe')); } catch { /* no winget */ }
    c.push(join(home, 'scoop', 'shims', 'yt-dlp.exe'), join(home, 'Downloads', 'yt-dlp.exe'));
    for (const base of [join(local, 'Programs', 'Python'), join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Python')]) {
      try { for (const d of readdirSync(base)) c.push(join(base, d, 'Scripts', 'yt-dlp.exe')); } catch { /* none */ }
    }
  } else {
    c.push('/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp', join(home, '.local', 'bin', 'yt-dlp'));
  }
  return c.find((p) => isFile(p) && probe(p, ['--version'])) ?? null;
}

function systemFfmpeg() {
  if (probe('ffmpeg', ['-version'])) return 'ffmpeg';
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const c = [];
  if (WIN) {
    c.push(join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'), join(home, 'scoop', 'shims', 'ffmpeg.exe'), 'C:/ffmpeg/bin/ffmpeg.exe');
    try {
      const pk = join(local, 'Microsoft', 'WinGet', 'Packages');
      for (const d of readdirSync(pk)) {
        if (!/ffmpeg/i.test(d)) continue;
        try { for (const sub of readdirSync(join(pk, d))) c.push(join(pk, d, sub, 'bin', 'ffmpeg.exe')); } catch { /* not a folder */ }
      }
    } catch { /* no winget */ }
  } else {
    c.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg');
  }
  return c.find((p) => isFile(p) && probe(p, ['-version'])) ?? null;
}

/**
 * The programs in use. `managed` = installed by the helper (it may update them).
 */
export function createTools(dataDir) {
  const bin = join(dataDir, 'bin');
  const own = { ytdlp: join(bin, `yt-dlp${EXE}`), ffmpeg: join(bin, `ffmpeg${EXE}`) };
  const state = { ytdlp: null, ytdlpVersion: null, ytdlpManaged: false, ffmpeg: null, ffmpegManaged: false, setup: null };

  function find() {
    if (isFile(own.ytdlp) && probe(own.ytdlp, ['--version'])) { state.ytdlp = own.ytdlp; state.ytdlpManaged = true; }
    else { state.ytdlp = systemYtDlp(); state.ytdlpManaged = false; }
    state.ytdlpVersion = state.ytdlp ? probe(state.ytdlp, ['--version']) : null;
    if (isFile(own.ffmpeg) && probe(own.ffmpeg, ['-version'])) { state.ffmpeg = own.ffmpeg; state.ffmpegManaged = true; }
    else { state.ffmpeg = systemFfmpeg(); state.ffmpegManaged = false; }
    return state;
  }

  /** Download a file with progress (0–1). */
  async function fetchTo(url, dest, onPct) {
    const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'OpenClip-Helper' } });
    if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}) from ${new URL(url).host}.`);
    const total = Number(res.headers.get('content-length')) || 0;
    let got = 0;
    const counter = new TransformStream({ transform(chunk, ctl) { got += chunk.byteLength; if (total) onPct(got / total); ctl.enqueue(chunk); } });
    await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), createWriteStream(dest));
  }

  /**
   * Install what's missing into <dataDir>/bin (yt-dlp, and ffmpeg on Windows).
   * Progress is in state.setup; it never throws (the error is kept there).
   */
  async function install({ force = false } = {}) {
    if (state.setup?.running) return;
    state.setup = { running: true, step: 'Starting…', pct: 0, error: '' };
    try {
      mkdirSync(bin, { recursive: true });
      if (force || !state.ytdlp) {
        state.setup.step = 'Getting yt-dlp';
        const tmp = `${own.ytdlp}.download`;
        await fetchTo(YTDLP_URL, tmp, (p) => { state.setup.pct = p; });
        rmSync(own.ytdlp, { force: true });
        renameSync(tmp, own.ytdlp);
        if (!WIN) spawnSync('chmod', ['+x', own.ytdlp]);
      }
      if (WIN && (force || !state.ffmpeg)) {
        state.setup.step = 'Getting ffmpeg';
        state.setup.pct = 0;
        const work = mkdtempSync(join(tmpdir(), 'openclip-ffmpeg-'));
        try {
          const zip = join(work, 'ffmpeg.zip');
          await fetchTo(FFMPEG_URL, zip, (p) => { state.setup.pct = p; });
          state.setup.step = 'Unpacking ffmpeg';
          // Windows 10+ has tar, which reads zip files.
          const r = spawnSync('tar', ['-xf', zip, '-C', work], { windowsHide: true });
          if (r.status !== 0) throw new Error('Couldn’t unpack ffmpeg.');
          const found = (dir) => {
            for (const d of readdirSync(dir, { withFileTypes: true })) {
              const p = join(dir, d.name);
              if (d.isDirectory()) { const f = found(p); if (f) return f; } else if (d.name.toLowerCase() === 'ffmpeg.exe') return dir;
            }
            return null;
          };
          const binDir = found(work);
          if (!binDir) throw new Error('ffmpeg wasn’t in the download.');
          for (const name of ['ffmpeg.exe', 'ffprobe.exe']) if (existsSync(join(binDir, name))) copyFileSync(join(binDir, name), join(bin, name));
        } finally { rmSync(work, { recursive: true, force: true }); }
      }
      find();
      state.setup = { running: false, step: 'Done', pct: 1, error: '' };
    } catch (err) {
      find();
      state.setup = { running: false, step: 'Failed', pct: 0, error: String(err?.message || err) };
    }
  }

  /** Bring yt-dlp up to date (sites change; old versions stop working). */
  function update() {
    return new Promise((resolve) => {
      if (!state.ytdlp) return resolve({ ok: false, message: 'yt-dlp isn’t installed.' });
      if (!state.ytdlpManaged) {
        return resolve({ ok: false, message: WIN ? 'This yt-dlp came from winget. Update it in a terminal with: winget upgrade yt-dlp' : 'Update yt-dlp the way you installed it (for example: brew upgrade yt-dlp).' });
      }
      const p = spawn(state.ytdlp, ['-U'], { windowsHide: true });
      let out = '';
      p.stdout.on('data', (c) => { out += c; });
      p.stderr.on('data', (c) => { out += c; });
      p.on('close', (code) => { find(); resolve({ ok: code === 0, message: out.trim().split(/\r?\n/).pop() || (code === 0 ? 'Up to date.' : 'Update failed.') }); });
      p.on('error', (e) => resolve({ ok: false, message: String(e.message || e) }));
    });
  }

  find();
  return { state, find, install, update };
}
