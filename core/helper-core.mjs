/**
 * OpenClip Helper: a small server on http://127.0.0.1:5199 that runs yt-dlp
 * on this computer, so the OpenClip website can import YouTube, TikTok and
 * Instagram links (a web page can't download those by itself).
 *
 * Runs inside the OpenClip Helper app (Electron, tray). The website talks to
 * it with plain HTTP requests; the app's window is a page served at /app.
 *
 *   GET  /status                 what's installed, which options exist
 *   POST /info {url}             title, qualities, subtitle languages
 *   POST /download {url, quality, subs, save, forSite}
 *   GET  /job/:id                progress (percent, speed, time left)
 *   GET  /job/:id/file           the finished video (for the website)
 *   GET  /job/:id/subs           its subtitles as timed lines (OpenClip can use them instead of transcribing)
 *   POST /job/:id/cancel
 *   POST /job/:id/pause  POST /job/:id/resume   (yt-dlp carries on from where it stopped)
 *   GET  /jobs                   every download (the app window)
 *   GET|POST /settings           folder, defaults…
 *   POST /pick-folder            opens the folder chooser (app only)
 *   POST /open-folder {id?}      shows the folder or the saved file
 *   POST /job/:id/remove         takes a finished download off the list (app only)
 *   POST /job/:id/delete         moves its saved video and subtitles to the Recycle Bin (app only)
 *   POST /jobs/clear             takes every finished download off the list (app only)
 *   GET  /tools  POST /tools/install  POST /tools/update
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join, parse } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createTools } from './tools.mjs';
import { BROWSERS, PRIVATE_KEYS, createSettings } from './settings.mjs';
import { cleanCues, parseSrt, parseVtt, sliceCues, toSrt } from './subtitles.mjs';

export const VERSION = 6;
/** The hosted OpenClip site. Other sites can't use the helper. */
export const LIVE_ORIGINS = ['https://openclip.vercel.app', 'https://open-clip-frontend-rlxu.vercel.app'];
const MEDIA = /\.(mp4|mkv|webm|mov|m4a|mp3|opus|ogg)$/i;

function openWith(target, reveal) {
  try {
    if (process.platform === 'win32') spawn('explorer', reveal ? [`/select,${target}`] : [target], { detached: true, windowsHide: false }).unref();
    else if (process.platform === 'darwin') spawn('open', reveal ? ['-R', target] : [target], { detached: true }).unref();
    else spawn('xdg-open', [reveal ? parse(target).dir : target], { detached: true }).unref();
  } catch { /* no file manager */ }
}

/** A file name that isn't taken yet in a folder: "Name (2).mp4". */
function freeName(folder, name) {
  const { name: base, ext } = parse(name);
  let p = join(folder, name);
  for (let k = 2; existsSync(p); k++) p = join(folder, `${base} (${k})${ext}`);
  return p;
}

export function createHelper({ dataDir, port = Number(process.env.OPENCLIP_HELPER_PORT || 5199), uiDir, hooks = {} }) {
  const tools = createTools(dataDir);
  const settings = createSettings(dataDir);
  const self = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const extra = (process.env.OPENCLIP_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const allowed = (origin) => {
    try {
      const u = new URL(origin);
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname.endsWith('.localhost')) return true;
      return LIVE_ORIGINS.includes(u.origin) || extra.includes(u.origin);
    } catch { return false; }
  };
  const isSelf = (origin) => !!origin && self.includes(origin);
  const reveal = hooks.showItem ?? ((p) => openWith(p, true));
  const openFolder = hooks.openPath ?? ((p) => openWith(p, false));

  const jobs = new Map();

  // The Downloads list survives restarts: finished downloads are kept in history.json (the newest 100).
  const HISTORY = join(dataDir, 'history.json');
  const FINISHED = ['done', 'error', 'cancelled'];
  try {
    for (const h of JSON.parse(readFileSync(HISTORY, 'utf8'))) {
      if (h?.id && FINISHED.includes(h.status)) jobs.set(h.id, { ...h, dir: '', file: '', proc: null, log: [], parts: [], wake: null, savedSubs: h.savedSubs || [] });
    }
  } catch { /* none yet */ }
  let saveTimer = null;
  const saveHistory = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const list = [...jobs.values()].filter((j) => FINISHED.includes(j.status)).sort((a, b) => b.startedAt - a.startedAt).slice(0, 100).map(publicJob);
      try { mkdirSync(dataDir, { recursive: true }); writeFileSync(HISTORY, JSON.stringify(list)); } catch { /* read-only? */ }
    }, 300);
  };
  const t = () => tools.state;

  /** yt-dlp format for a quality: H.264 + AAC when there is one (plays and edits everywhere). */
  function formatFor(quality) {
    const hasFf = !!t().ffmpeg;
    if (quality === 'audio') return hasFf ? 'ba/b' : 'ba[ext=m4a]/ba/b';
    const lim = quality === 'best' ? '' : `[height<=${Math.max(144, Math.round(Number(quality) || 1080))}]`;
    return hasFf
      ? `bv*${lim}[vcodec^=avc1]+ba[ext=m4a]/bv*${lim}[ext=mp4]+ba[ext=m4a]/bv*${lim}+ba/b${lim}/b`
      : `b${lim}[ext=mp4]/b[ext=mp4]/b`;
  }

  /** Stop a run with everything it started (yt-dlp.exe is a launcher with a child process). */
  function killTree(proc) {
    if (!proc || proc.exitCode !== null) return;
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }).on('error', () => { try { proc.kill(); } catch { /* gone */ } });
    else try { proc.kill(); } catch { /* gone */ }
  }

  /** The YouTube sign-in to pass to yt-dlp, when it's turned on in Settings. */
  const signInArgs = () => {
    const s = settings.get();
    if (BROWSERS.includes(s.cookiesFrom)) return ['--cookies-from-browser', s.cookiesFrom];
    if (s.cookiesFrom === 'file' && s.cookiesFile && existsSync(s.cookiesFile)) return ['--cookies', s.cookiesFile];
    return [];
  };
  /** Start yt-dlp with the sign-in (if any) and UTF-8 output (so "you’re" isn't garbled). */
  const ytdlp = (args) => spawn(t().ytdlp, [...signInArgs(), ...args], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });

  /** yt-dlp's error, said plainly (what happened and what to do). */
  function explain(raw) {
    const msg = String(raw || '').replace(/^ERROR:\s*(\[[^\]]+\]\s*\S+:\s*)?/, '').replace(/\s+(Also\s+)?[Ss]ee\s+https?:\/\/\S+.*$/s, '').trim();
    const s = settings.get();
    const name = s.cookiesFrom === 'file' ? 'the cookies file' : s.cookiesFrom ? s.cookiesFrom[0].toUpperCase() + s.cookiesFrom.slice(1) : '';
    if (/could not (copy|find|open).*cookie|failed to decrypt|dpapi|cookie.*(database|locked)|permission denied.*cookies|unsupported browser/i.test(msg)) {
      return { reason: 'signin-failed', error: `OpenClip Helper couldn’t read your YouTube sign-in from ${name}. ${/chrome|edge|brave|opera|vivaldi/.test(s.cookiesFrom) ? `Close ${name} completely and try again. If it still fails, choose Firefox or a cookies file in Settings, under YouTube sign-in.` : 'Check it in Settings, under YouTube sign-in.'}` };
    }
    if (/confirm you.?re not a bot|sign in to confirm|429|too many requests/i.test(msg)) {
      return { reason: 'bot', error: s.cookiesFrom
        ? `YouTube still asks to confirm you’re not a bot. Make sure you’re signed in to YouTube in ${name}, then try again. Or wait a few hours.`
        : 'YouTube is asking this computer to confirm it’s not a bot. It does this after many downloads from one internet connection. In OpenClip Helper, open Settings and turn on YouTube sign-in. Or wait a few hours and try again.' };
    }
    return { reason: '', error: msg || 'yt-dlp couldn’t read this link.' };
  }

  /** Run yt-dlp for a job (Cancel stops whichever run is going). */
  function run(job, args, onLine) {
    return new Promise((resolve) => {
      if (job.status === 'cancelled') return resolve({ code: -1 });
      const proc = ytdlp(args);
      job.proc = proc;
      let buf = '';
      const feed = (chunk) => { buf += chunk.toString(); const lines = buf.split(/\r?\n|\r/); buf = lines.pop(); lines.forEach((l) => onLine?.(l)); };
      proc.stdout.on('data', feed); proc.stderr.on('data', feed);
      proc.on('error', (e) => resolve({ code: -1, error: String(e.message || e) }));
      proc.on('close', (code) => resolve({ code }));
    });
  }

  const publicJob = (j) => ({
    id: j.id, url: j.url, title: j.title, status: j.status, pct: j.pct, speed: j.speed, eta: j.eta, size: j.size,
    quality: j.quality, forSite: j.forSite, savedTo: j.savedTo, savedSubs: j.savedSubs, warning: j.warning, error: j.error, startedAt: j.startedAt, finishedAt: j.finishedAt, section: j.section || null, hasSubs: !!j.cues?.some((c) => c.cues.length),
    // Is the saved copy still where it was put?
    fileExists: !!j.savedTo && existsSync(j.savedTo), subsExist: (j.savedSubs || []).filter((x) => existsSync(x)).length,
  });

  /** 75 -> "1m15s", 3725 -> "1h02m05s" (for file names: no colons on Windows). */
  const stamp = (sec) => { const t = Math.round(sec), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), x = t % 60; return h ? `${h}h${String(m).padStart(2, '0')}m${String(x).padStart(2, '0')}s` : `${m}m${String(x).padStart(2, '0')}s`; };

  async function startJob({ url, quality, subs, save, forSite, section }) {
    const id = randomBytes(6).toString('hex');
    const dir = mkdtempSync(join(tmpdir(), 'openclip-link-'));
    const s = settings.get();
    const job = {
      id, url, dir, quality: String(quality || s.quality), forSite: !!forSite, save: !!save, subs, status: 'downloading', pct: 0, speed: '', eta: '', size: '',
      section: section || null, cues: [], title: '', error: '', warning: '', file: '', savedTo: '', savedSubs: [], proc: null, log: [], part: 0, parts: [], wake: null, startedAt: Date.now(), finishedAt: 0,
    };
    jobs.set(id, job);
    const hasFf = !!t().ffmpeg;
    // A part of the video: "Title (from 1m30s to 5m00s).mp4".
    const part = section ? ` (from ${stamp(section.start)} to ${stamp(section.end)})` : '';
    const args = ['--no-playlist', '--newline', '--no-mtime', '-f', formatFor(job.quality), '-o', join(dir, `%(title).110B${part}.%(ext)s`)];
    // Only the part between From and To (yt-dlp asks ffmpeg for just that stretch). Exact cuts re-encode around the cut points: slower, frame-accurate.
    if (section) { args.push('--download-sections', `*${section.start}-${section.end}`); if (section.exact) args.push('--force-keyframes-at-cuts'); }
    if (process.platform === 'win32') args.push('--windows-filenames');
    if (job.quality === 'audio') { if (hasFf) args.push('-x', '--audio-format', 'mp3'); }
    else if (hasFf) args.push('--merge-output-format', 'mp4');
    if (t().ffmpeg && t().ffmpeg !== 'ffmpeg') args.push('--ffmpeg-location', t().ffmpeg);
    args.push('--', url);

    const twoParts = hasFf && job.quality !== 'audio';
    const onLine = (line) => {
      job.log.push(line); if (job.log.length > 60) job.log.shift();
      // Which file is downloading (video, then sound). After a pause the finished one shows as "already been downloaded".
      const dest = line.match(/Destination:\s*(.+)$/)?.[1] || line.match(/^\[download\]\s+(.+?) has already been downloaded/)?.[1];
      if (dest && /^\[download\]/.test(line)) {
        const name = basename(dest.trim());
        if (!job.parts.includes(name)) job.parts.push(name);
        job.part = job.parts.indexOf(name) + 1;
        if (!job.title) job.title = name.replace(/\.f\d+\.\w+$|\.\w+$/, '');
      }
      const m = line.match(/\[download\]\s+([\d.]+)%(?:\s+of\s+~?\s*([\d.]+\s*\w+))?(?:\s+at\s+([\d.]+\s*\w+\/s))?(?:\s+ETA\s+([\d:]+))?/);
      if (m) {
        const p = Number(m[1]);
        job.pct = Math.max(job.pct, twoParts ? Math.min(99, (Math.max(1, job.part) - 1) * 50 + p / 2) : Math.min(99, p));
        if (m[3]) job.speed = m[3].replace(/\s+/g, '');
        if (m[4]) job.eta = m[4];
        if (m[2] && job.part <= 1) job.size = m[2].replace(/\s+/g, '');
      }
      // A part goes through ffmpeg, which reports how far it is as time=HH:MM:SS.ss
      if (section) {
        const tm = line.match(/time=(\d+):(\d+):([\d.]+)/);
        if (tm) {
          const done = Number(tm[1]) * 3600 + Number(tm[2]) * 60 + Number(tm[3]);
          job.pct = Math.max(job.pct, Math.min(99, (done / (section.end - section.start)) * 100));
          const sp = line.match(/speed=\s*([\d.]+)x/);
          if (sp) job.speed = `${sp[1]}× real time`;
        }
        const sz = line.match(/size=\s*([\d.]+\s*\w+)/);
        if (sz) job.size = sz[1].replace(/\s+/g, '').replace(/KiB$|kB$/, ' KB');
      }
      if (/\[Merger\]|\[VideoConvertor\]|\[ExtractAudio\]/.test(line)) job.status = 'merging';
    };

    (async () => {
      let r;
      for (;;) {
        r = await run(job, args, onLine);
        if (job.status === 'cancelled') return;
        if (job.status !== 'paused') break;
        // Paused: wait for Resume (or Cancel), then run again; yt-dlp continues the .part file.
        await new Promise((res) => { job.wake = res; });
        job.wake = null;
        if (job.status === 'cancelled') return;
        job.status = 'downloading';
      }
      const media = readdirSync(dir).filter((f) => MEDIA.test(f) && !/\.f\d+\.\w+$/.test(f) && !/\.(part|ytdl|temp)$/i.test(f))
        .map((f) => join(dir, f)).sort((a, b) => statSync(b).size - statSync(a).size);
      if (r.code !== 0 || !media.length) {
        job.status = 'error';
        const why = r.error ? null : job.log.filter((l) => /ERROR/.test(l)).pop();
        job.error = r.error || (why ? explain(why).error : `yt-dlp stopped (code ${r.code}).`);
        job.finishedAt = Date.now();
        saveHistory();
        cleanup(job); // a failed download can't be continued: free the space now
        return;
      }
      job.file = media[0];
      job.title = parse(job.file).name;
      job.pct = 100; job.speed = ''; job.eta = '';

      // Subtitles: written ones first, YouTube's automatic ones when allowed. Missing ones are only a warning.
      let srts = [];
      if (job.subs) {
        job.status = 'subtitles';
        const base = ['--skip-download', '--no-playlist', '--sub-langs', job.subs.lang, '--sub-format', 'vtt/best', '-o', join(dir, '%(title).120B.%(ext)s')];
        if (process.platform === 'win32') base.push('--windows-filenames');
        const grab = async (flag) => {
          await run(job, [flag, ...base, '--', url]);
          return readdirSync(dir).filter((f) => /\.(vtt|srt)$/i.test(f));
        };
        let files = await grab('--write-subs');
        let rolling = false;
        if (!files.length && job.subs.auto) { files = await grab('--write-auto-subs'); rolling = true; }
        if (job.status === 'cancelled') return;
        for (const f of files) {
          const src = join(dir, f);
          const lang = (f.match(/\.([\w-]+)\.(vtt|srt)$/i)?.[1] || job.subs.lang).replace(/-orig$/, '');
          const out = join(dir, `${job.title}.${lang}.srt`);
          const text = readFileSync(src, 'utf8');
          const vtt = /\.vtt$/i.test(f);
          let cues = cleanCues(vtt ? parseVtt(text) : parseSrt(text), { rolling: vtt && rolling });
          // A part of the video: only its lines, timed from the start of the part.
          if (job.section) cues = sliceCues(cues, job.section.start, job.section.end);
          job.cues.push({ lang, automatic: rolling, cues });
          writeFileSync(out, '﻿' + toSrt(cues));
          srts.push(out);
        }
        if (!srts.length) job.warning = `This video has no ${job.subs.auto ? '' : 'written '}subtitles in “${job.subs.lang}”.`;
      }

      // Copies in your folder.
      // Subtitles asked for only to use in OpenClip (save: false) aren't copied to the folder.
      const keepSubs = job.subs?.save !== false;
      if (job.save || (keepSubs && srts.length)) {
        job.status = 'saving';
        try {
          const folder = settings.get().folder;
          mkdirSync(folder, { recursive: true });
          if (job.save) { job.savedTo = freeName(folder, basename(job.file)); copyFileSync(job.file, job.savedTo); }
          const stem = job.savedTo ? parse(job.savedTo).name : job.title;
          for (const s of keepSubs ? srts : []) {
            const lang = s.match(/\.([\w-]+)\.srt$/)?.[1] || 'sub';
            let dest = join(folder, `${stem}.${lang}.srt`);
            for (let k = 2; existsSync(dest); k++) dest = join(folder, `${stem} (${k}).${lang}.srt`);
            copyFileSync(s, dest); job.savedSubs.push(dest);
          }
        } catch (err) {
          job.warning = `Couldn’t save in your folder: ${String(err?.message || err)}`;
        }
      }
      job.status = 'done';
      job.finishedAt = Date.now();
      saveHistory();
      if (!job.forSite) cleanup(job);
      hooks.onJobDone?.(publicJob(job));
    })();
    return job;
  }

  /** Delete a download's temp folder; Windows may hold the file for a moment after yt-dlp stops, so try again a few times. */
  function removeDir(dir, tries = 8) {
    if (!dir) return;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* in use */ }
    if (existsSync(dir) && tries > 1) setTimeout(() => removeDir(dir, tries - 1), 1500).unref?.();
  }
  function cleanup(job) {
    removeDir(job.dir);
    job.dir = ''; job.file = '';
  }
  // Videos the website never picked up are removed after two hours; the list keeps the last 40.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const j of jobs.values()) if (j.dir && j.finishedAt && now - j.finishedAt > 2 * 3600e3) cleanup(j);
    const old = [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(100);
    for (const j of old) { if (j.dir) cleanup(j); jobs.delete(j.id); }
    if (old.length) saveHistory();
  }, 10 * 60e3);
  sweep.unref?.();

  // Partial downloads left behind (the app was closed mid-download, or an old version): removed once they are 6 hours old.
  const ORPHAN_AGE = 6 * 3600e3;
  const sweepOrphans = () => {
    const mine = new Set([...jobs.values()].map((j) => j.dir).filter(Boolean));
    try {
      for (const name of readdirSync(tmpdir())) {
        if (!name.startsWith('openclip-link-')) continue;
        const dir = join(tmpdir(), name);
        try { if (!mine.has(dir) && Date.now() - statSync(dir).mtimeMs > ORPHAN_AGE) rmSync(dir, { recursive: true, force: true }); } catch { /* in use */ }
      }
    } catch { /* no temp folder */ }
  };
  sweepOrphans();
  const orphanTimer = setInterval(sweepOrphans, 3600e3);
  orphanTimer.unref?.();

  /** Thumbnails of videos looked up with /info, served by /thumb so OpenClip can show them (its page blocks other sites' images). */
  const thumbs = new Map();
  async function readInfo(url) {
    const out = { data: '', err: '' };
    const p = ytdlp(['-J', '--no-playlist', '--', url]);
    const code = await new Promise((resolve) => {
      p.stdout.on('data', (c) => { out.data += c; });
      p.stderr.on('data', (c) => { out.err += c; });
      const timer = setTimeout(() => p.kill(), 60000);
      p.on('close', (c) => { clearTimeout(timer); resolve(c); });
      p.on('error', (e) => { clearTimeout(timer); out.err = String(e); resolve(-1); });
    });
    if (code !== 0) {
      const e = explain(out.err.split(/\r?\n/).filter((l) => /ERROR/.test(l)).pop() || out.err.trim().split(/\r?\n/).pop());
      throw Object.assign(new Error(e.error), { code: 422, reason: e.reason });
    }
    const j = JSON.parse(out.data);
    const fmts = Array.isArray(j.formats) ? j.formats : [];
    const video = fmts.filter((f) => f.vcodec && f.vcodec !== 'none' && f.height);
    const withSound = video.filter((f) => f.acodec && f.acodec !== 'none');
    const pool = t().ffmpeg ? video : withSound;
    const heights = [...new Set(pool.map((f) => f.height))].filter((h) => h >= 144).sort((a, b) => b - a);
    const allHeights = [...new Set(video.map((f) => f.height))].sort((a, b) => b - a);
    // Subtitle languages: written ones, then the automatic captions in the video's own language (not the 100+ machine translations).
    const subs = [];
    const seen = new Set();
    for (const [code, list] of Object.entries(j.subtitles || {})) {
      if (code === 'live_chat' || seen.has(code)) continue;
      seen.add(code); subs.push({ code, name: list?.[0]?.name || code, auto: false });
    }
    const auto = j.automatic_captions || {};
    const own = Object.keys(auto).filter((k) => k.endsWith('-orig')).map((k) => k.replace(/-orig$/, ''));
    if (j.language && auto[j.language]) own.push(j.language);
    for (const code of own) {
      if (seen.has(code)) continue;
      seen.add(code); subs.push({ code, name: `${(auto[code]?.[0]?.name || auto[`${code}-orig`]?.[0]?.name || code).replace(/\s*\(.*\)$/, '')} (automatic)`, auto: true });
    }
    const thumbKey = randomBytes(6).toString('hex');
    if (/^https:\/\//.test(j.thumbnail || '')) {
      thumbs.set(thumbKey, j.thumbnail);
      if (thumbs.size > 50) thumbs.delete(thumbs.keys().next().value);
    }
    return {
      thumb: thumbs.has(thumbKey) ? `/thumb?k=${thumbKey}` : '',
      id: j.id || '', title: j.title || '', uploader: j.uploader || j.channel || '', duration: j.duration || 0, thumbnail: j.thumbnail || '',
      heights, maxHeight: allHeights[0] || 0, ffmpeg: !!t().ffmpeg, subs,
    };
  }

  const status = () => {
    const s = settings.get();
    return {
      ok: true, version: VERSION, app: !!hooks.isApp, ytdlp: t().ytdlpVersion, ffmpeg: !!t().ffmpeg,
      features: ['subs', 'save', 'progress', 'folder', 'thumb', 'pause', 'history', 'section', 'transcript'], folder: s.folder, keepCopy: s.keepCopy,
      subtitles: s.subtitles, subLang: s.subLang, autoSubs: s.autoSubs, canPickFolder: !!hooks.pickFolder, setup: t().setup,
      appUpdate: hooks.appUpdate?.() ?? null,
    };
  };

  const send = (res, code, body, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(body)); };
  const readBody = (req) => new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
  const needTools = (res) => {
    if (t().ytdlp) return false;
    tools.find();
    if (t().ytdlp) return false;
    send(res, 412, { error: 'yt-dlp isn’t installed yet. Open OpenClip Helper and press Set up.' });
    return true;
  };

  const server = createServer(async (req, res) => {
    // Only this computer's own address (blocks pages that rename a site to point here).
    const host = (req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: 'Wrong address.' });
    const origin = req.headers.origin;
    if (origin && !allowed(origin)) return send(res, 403, { error: 'Not an OpenClip page.' });
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Access-Control-Expose-Headers', 'X-Title, Content-Length');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const path = new URL(req.url, 'http://x').pathname;
    const post = req.method === 'POST';
    // Anything that starts work or changes something must come from an OpenClip page (browsers always send Origin on POST).
    if (post && !origin) return send(res, 403, { error: 'Not an OpenClip page.' });

    try {
      if (req.method === 'GET' && (path === '/' || path === '/app' || path === '/app/')) {
        if (!uiDir) return send(res, 404, { error: 'No window here.' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(readFileSync(join(uiDir, 'index.html')));
      }
      if (req.method === 'GET' && path === '/thumb') {
        const src = thumbs.get(new URL(req.url, 'http://x').searchParams.get('k') || '');
        if (!src) return send(res, 404, { error: 'No such picture.' });
        const r = await fetch(src, { signal: AbortSignal.timeout(15000) });
        const type = r.headers.get('content-type') || '';
        if (!r.ok || !type.startsWith('image/')) return send(res, 502, { error: 'Couldn’t get the picture.' });
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 8e6) return send(res, 502, { error: 'Picture too big.' });
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=3600', 'Cross-Origin-Resource-Policy': 'cross-origin', 'X-Content-Type-Options': 'nosniff' });
        return res.end(buf);
      }
      if (req.method === 'GET' && path === '/status') { if (!t().ytdlp) tools.find(); return send(res, 200, status()); }
      if (req.method === 'GET' && path === '/jobs') return send(res, 200, { jobs: [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).map(publicJob) });
      // The folder and the YouTube sign-in are chosen in the helper's own window, never by a website (which doesn't see them either).
      // No Origin = the helper's own page (a same-site GET) or a program on this computer, never a website.
      const forPage = (v) => { if (!origin || isSelf(origin)) return v; const o = { ...v }; for (const k of PRIVATE_KEYS) delete o[k]; return o; };
      if (req.method === 'GET' && path === '/settings') return send(res, 200, forPage(settings.get()));
      if (post && path === '/settings') {
        const patch = await readBody(req);
        if (!isSelf(origin)) for (const k of PRIVATE_KEYS) delete patch[k];
        if ('cookiesFrom' in patch && patch.cookiesFrom !== '' && patch.cookiesFrom !== 'file' && !BROWSERS.includes(patch.cookiesFrom)) delete patch.cookiesFrom;
        const next = settings.set(patch);
        hooks.onSettings?.(next);
        return send(res, 200, forPage(next));
      }
      if (post && path === '/app-update') {
        // Only the helper's own window can check for or install an app update.
        if (!isSelf(origin) || !hooks.appUpdate) return send(res, 403, { error: 'Update OpenClip Helper from its own window.' });
        const { action } = await readBody(req);
        if (action === 'install') hooks.installAppUpdate?.();
        else hooks.checkAppUpdate?.();
        return send(res, 200, hooks.appUpdate());
      }
      if (post && path === '/pick-folder') {
        if (!hooks.pickFolder) return send(res, 501, { error: 'Change the folder in the OpenClip Helper app.' });
        const chosen = await hooks.pickFolder(settings.get().folder);
        if (chosen) settings.set({ folder: chosen });
        return send(res, 200, { folder: settings.get().folder, changed: !!chosen });
      }
      if (post && path === '/open-folder') {
        const { id } = await readBody(req);
        const job = id && jobs.get(String(id));
        if (job?.savedTo && existsSync(job.savedTo)) reveal(job.savedTo);
        else if (job?.savedSubs?.[0] && existsSync(job.savedSubs[0])) reveal(job.savedSubs[0]);
        else { mkdirSync(settings.get().folder, { recursive: true }); openFolder(settings.get().folder); }
        return send(res, 200, { ok: true });
      }
      if (req.method === 'GET' && path === '/tools') return send(res, 200, { ...t(), dataDir });
      if (post && path === '/tools/install') { void tools.install({ force: !!(await readBody(req)).force }); return send(res, 200, { ok: true }); }
      if (post && path === '/tools/update') return send(res, 200, await tools.update());
      if (post && path === '/info') {
        const { url } = await readBody(req);
        let u; try { u = new URL(String(url)); } catch { return send(res, 400, { error: 'That isn’t a link.' }); }
        if (!/^https?:$/.test(u.protocol)) return send(res, 400, { error: 'Only http and https links.' });
        if (needTools(res)) return;
        try { return send(res, 200, await readInfo(u.toString())); } catch (e) { return send(res, e.code || 500, { error: e.message, reason: e.reason || '' }); }
      }
      if (post && path === '/download') {
        const body = await readBody(req);
        let u; try { u = new URL(String(body.url)); } catch { return send(res, 400, { error: 'That isn’t a link.' }); }
        if (!/^https?:$/.test(u.protocol)) return send(res, 400, { error: 'Only http and https links.' });
        if (needTools(res)) return;
        const s = settings.get();
        // Old websites send {height}; new ones {quality}.
        const quality = body.quality != null ? String(body.quality) : body.height ? String(body.height) : s.quality;
        if (!/^(best|audio|\d{3,4})$/.test(quality)) return send(res, 400, { error: 'Unknown quality.' });
        const forSite = body.forSite ?? !isSelf(origin);
        const lang = typeof body.subs?.lang === 'string' ? body.subs.lang.slice(0, 20).replace(/[^\w-]/g, '') : '';
        const subs = lang ? { lang, auto: body.subs.auto !== false, save: body.subs.save !== false } : null;
        // From/To in seconds; a part needs ffmpeg.
        let section = null;
        if (body.section && typeof body.section === 'object') {
          const a = Math.max(0, Number(body.section.start) || 0), b = Number(body.section.end);
          if (!Number.isFinite(b) || b - a < 1) return send(res, 400, { error: 'To must be at least a second after From.' });
          if (!t().ffmpeg) return send(res, 412, { error: 'Downloading part of a video needs ffmpeg. In OpenClip Helper, open Settings and press Reinstall.' });
          section = { start: Math.round(a * 100) / 100, end: Math.round(b * 100) / 100, exact: !!body.section.exact };
        }
        const save = forSite ? !!(body.save ?? s.keepCopy) : true;
        const job = await startJob({ url: u.toString(), quality, subs, save, forSite, section });
        return send(res, 200, { id: job.id });
      }
      // Tidying the list and deleting files: only from the helper's own window.
      if (post && path === '/jobs/clear') {
        if (!isSelf(origin)) return send(res, 403, { error: 'Only from the OpenClip Helper window.' });
        for (const j of [...jobs.values()]) if (FINISHED.includes(j.status)) { if (j.dir) cleanup(j); jobs.delete(j.id); }
        saveHistory();
        return send(res, 200, { ok: true });
      }
      const m = path.match(/^\/job\/([a-f0-9]+)(\/file|\/subs|\/cancel|\/pause|\/resume|\/remove|\/delete)?$/);
      const job = m && jobs.get(m[1]);
      if (!job) return send(res, 404, { error: 'Unknown download.' });
      if (req.method === 'GET' && !m[2]) return send(res, 200, publicJob(job));
      if (post && m[2] === '/cancel') {
        if (['done', 'error', 'cancelled'].includes(job.status)) return send(res, 200, publicJob(job));
        job.status = 'cancelled'; job.finishedAt = Date.now(); job.speed = ''; job.eta = '';
        saveHistory();
        killTree(job.proc);
        job.wake?.();
        // The partial download is deleted (Stop keeps it; Cancel doesn't).
        setTimeout(() => cleanup(job), 800);
        return send(res, 200, publicJob(job));
      }
      if (post && (m[2] === '/remove' || m[2] === '/delete')) {
        if (!isSelf(origin)) return send(res, 403, { error: 'Only from the OpenClip Helper window.' });
        if (!FINISHED.includes(job.status)) return send(res, 409, { error: 'Cancel the download first.' });
        if (m[2] === '/delete') {
          // Only the files this download saved; the Recycle Bin when the app can use it.
          const files = [job.savedTo, ...(job.savedSubs || [])].filter((x) => x && existsSync(x));
          for (const f of files) {
            try { if (hooks.trash) await hooks.trash(f); else rmSync(f, { force: true }); }
            catch (err) { return send(res, 500, { error: `Couldn’t delete ${basename(f)}: ${String(err?.message || err)}` }); }
          }
        }
        if (job.dir) cleanup(job);
        jobs.delete(job.id);
        saveHistory();
        return send(res, 200, { ok: true });
      }
      // Pause works while the video itself is downloading (joining and subtitles take seconds).
      if (post && m[2] === '/pause') {
        if (job.status !== 'downloading') return send(res, 409, { error: 'This download can’t be paused now.' });
        job.status = 'paused'; job.speed = ''; job.eta = '';
        killTree(job.proc);
        return send(res, 200, publicJob(job));
      }
      if (post && m[2] === '/resume') {
        if (job.status !== 'paused') return send(res, 409, { error: 'This download isn’t paused.' });
        if (!job.wake) return send(res, 409, { error: 'Still pausing, try again in a moment.' });
        job.wake();
        return send(res, 200, { ...publicJob(job), status: 'downloading' });
      }
      if (req.method === 'GET' && m[2] === '/subs') {
        if (job.status !== 'done') return send(res, 409, { error: 'The download isn’t finished.' });
        const first = job.cues[0];
        if (!first?.cues.length) return send(res, 404, { error: 'This video has no subtitles in that language.' });
        return send(res, 200, { lang: first.lang, automatic: !!first.automatic, cues: first.cues });
      }
      if (req.method === 'GET' && m[2] === '/file' && job.status === 'done' && job.file && existsSync(job.file)) {
        const size = statSync(job.file).size;
        const ext = extname(job.file).toLowerCase();
        const type = ext === '.mp3' ? 'audio/mpeg' : ext === '.m4a' ? 'audio/mp4' : ext === '.webm' ? 'video/webm' : ext === '.mkv' ? 'video/x-matroska' : 'video/mp4';
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'X-Title': encodeURIComponent(job.title) });
        const st = createReadStream(job.file);
        st.pipe(res);
        st.on('close', () => setTimeout(() => cleanup(job), 2000));
        return;
      }
      return send(res, 400, { error: 'Bad request.' });
    } catch (err) {
      return send(res, 500, { error: String(err?.message || err) });
    }
  });

  return {
    server, tools, settings, port, jobs,
    /** Resolves true when listening, false when the port is taken. */
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)));
        server.listen(port, '127.0.0.1', () => {
          const s = settings.get();
          if (s.autoUpdate && t().ytdlpManaged && Date.now() - s.lastUpdateCheck > 24 * 3600e3) {
            settings.set({ lastUpdateCheck: Date.now() });
            void tools.update();
          }
          resolve(true);
        });
      });
    },
    close() { clearInterval(sweep); clearInterval(orphanTimer); server.close(); for (const j of jobs.values()) { killTree(j.proc); if (j.dir) cleanup(j); } },
  };
}
