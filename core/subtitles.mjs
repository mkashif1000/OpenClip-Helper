/**
 * WebVTT (what YouTube gives) to a clean SRT file.
 *
 * YouTube's automatic captions "roll": every cue repeats the line before it
 * and adds a few words, with tiny 10 ms cues in between. Converted as they
 * are, every line shows up two or three times. With `rolling`, each cue keeps
 * only the words that are new.
 */

const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&nbsp;': ' ', '&quot;': '"', '&#39;': "'", '&lrm;': '', '&rlm;': '' };

function toSec(t) {
  const p = t.trim().split(':').map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
}
function srtTime(s) {
  const ms = Math.max(0, Math.round(s * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), sec = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  const two = (n) => String(n).padStart(2, '0');
  return `${two(h)}:${two(m)}:${two(sec)},${String(r).padStart(3, '0')}`;
}

export function parseVtt(text) {
  const cues = [];
  const blocks = text.replace(/\r/g, '').split(/\n{2,}/);
  for (const b of blocks) {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    const start = toSec(a), end = toSec(z.trim().split(/\s+/)[0]);
    const body = lines.slice(i + 1)
      .map((l) => l.replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, (e) => ENT[e] ?? e).replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (Number.isFinite(start) && Number.isFinite(end)) cues.push({ start, end, lines: body });
  }
  return cues;
}

export function cuesToSrt(cues, { rolling = false } = {}) {
  const out = [];
  let prevLines = [];
  for (const c of cues) {
    let lines = c.lines;
    if (rolling) {
      if (c.end - c.start < 0.05) continue; // the in-between flashes
      lines = lines.filter((l) => !prevLines.includes(l));
      if (!lines.length) { if (out.length) out[out.length - 1].end = Math.max(out[out.length - 1].end, c.end); continue; }
      prevLines = c.lines;
    }
    if (!lines.length) continue;
    out.push({ start: c.start, end: c.end, text: lines.join('\n') });
  }
  // No overlaps: a cue ends where the next begins.
  for (let k = 0; k < out.length - 1; k++) if (out[k].end > out[k + 1].start) out[k].end = out[k + 1].start;
  return out.map((c, k) => `${k + 1}\r\n${srtTime(c.start)} --> ${srtTime(c.end)}\r\n${c.text.replace(/\n/g, '\r\n')}\r\n`).join('\r\n');
}

export const vttToSrt = (vtt, opts) => cuesToSrt(parseVtt(vtt), opts);
