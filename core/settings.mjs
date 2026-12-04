/** The helper's settings, kept in <dataDir>/settings.json. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULTS = {
  /** Where downloads are saved. */
  folder: join(homedir(), 'Downloads', 'OpenClip'),
  /** Also keep a copy of videos imported into OpenClip in the folder. */
  keepCopy: false,
  /** Quality for downloads made in the app: 'best', a height (2160, 1080…) or 'audio'. */
  quality: '1080',
  /** Save subtitles (.srt) next to the video. */
  subtitles: false,
  /** Subtitle language (a code like "en"); the video's own language when missing. */
  subLang: 'en',
  /** Use YouTube's automatic captions when there are no written ones. */
  autoSubs: true,
  /** Start when you sign in to Windows (the app only). */
  startWithWindows: true,
  /** Check for a newer yt-dlp once a day (only one the helper installed). */
  autoUpdate: true,
  lastUpdateCheck: 0,
  /** You confirmed you only download videos you have permission to. */
  agreed: false, closeTip: false,
  /** Use a browser's YouTube sign-in (its cookies) so YouTube doesn't stop downloads with "confirm you're not a bot":
   *  '' (off), 'firefox', 'chrome', 'edge', 'brave', 'opera', 'vivaldi', or 'file' (a cookies.txt at cookiesFile). Set only in the helper's window. */
  cookiesFrom: '',
  cookiesFile: '',
};

/** Settings only the helper's own window may see or change (a website never gets them). */
export const PRIVATE_KEYS = ['folder', 'cookiesFrom', 'cookiesFile'];
export const BROWSERS = ['firefox', 'chrome', 'edge', 'brave', 'opera', 'vivaldi'];

export function createSettings(dataDir) {
  const file = join(dataDir, 'settings.json');
  let value = { ...DEFAULTS };
  try { value = { ...DEFAULTS, ...JSON.parse(readFileSync(file, 'utf8')) }; } catch { /* first run */ }
  const save = () => { try { mkdirSync(dataDir, { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); } catch { /* read-only */ } };
  return {
    get: () => value,
    set(patch) {
      const next = { ...value };
      for (const k of Object.keys(DEFAULTS)) if (k in patch && typeof patch[k] === typeof DEFAULTS[k]) next[k] = patch[k];
      value = next;
      save();
      return value;
    },
  };
}
