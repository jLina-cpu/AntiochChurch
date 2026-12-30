/**
 * sync-sermons.mjs — adds new sermons from the church YouTube channel.
 *
 * Run by .github/workflows/sync-sermons.yml. No packages needed (Node 20+).
 *   node scripts/sync-sermons.mjs            check the channel and update files
 *   node scripts/sync-sermons.mjs --dry-run  show what would change, write nothing
 *
 * js/sermons.js is the source of truth. Existing entries are never rewritten,
 * so corrections made there by hand are kept. The featured sermon on index.html
 * and pages/sermons.html is refreshed from the newest entry on every run, via
 * the data-sermon="..." attributes in those pages.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

/* ── SETTINGS ────────────────────────────────────────────────── */

const CHANNEL_ID = 'UCqxEgXHW-V3beFM14oWtHLA'; // youtube.com/@antiochchurch4769
const DEFAULT_SPEAKER = { zh: '郭毓安牧師', en: 'Pastor Andy Guo' };

// Videos on the channel that must never be added (11-character video IDs).
const IGNORED_VIDEOS = [];

const ROOT = new URL('../', import.meta.url);
const DATA_FILE = 'js/sermons.js';
const PAGES = ['index.html', 'pages/sermons.html'];
const DAY = 86400000;

/* ── TITLES AND DATES ────────────────────────────────────────── */

const CJK = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

const clean = s => String(s ?? '').replace(/[<>\u0000-\u001f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
const unwrap = s => { const m = s.match(/^\(\s*([^()]*?)\s*\)$/); return m ? m[1] : s; };

// Match the full-width punctuation already used in the Chinese titles.
function tidyChinese(s) {
  const wide = { '?': '？', '!': '！', ',': '，', ':': '：' };
  return s.replace(/([\u3400-\u9fff])\s*([?!,:])\s*/g, (_, c, p) => c + wide[p]).trim();
}

export function isRealDate(date) {
  const d = new Date(`${date}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && !isNaN(d) && d.toISOString().startsWith(date);
}

/** "2026.12.27 中文 English" → { date, zh, en }; missing parts are ''. */
export function parseTitle(raw) {
  let rest = clean(raw);
  let date = '';
  const m = rest.match(/^(\d{4})\s*[.\-\/年]\s*(\d{1,2})\s*[.\-\/月]\s*(\d{1,2})(?!\d)日?[\s.:：|｜-]*/);
  if (m) {
    date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    rest = rest.slice(m[0].length);
  }

  let zh = '';
  let en = '';
  const parts = rest.split(/\s*[|｜]\s*/).filter(Boolean);
  if (parts.length === 2 && CJK.test(parts[0]) !== CJK.test(parts[1])) {
    [zh, en] = CJK.test(parts[0]) ? parts : [parts[1], parts[0]];
  } else if (!CJK.test(rest)) {
    en = rest;
  } else {
    const chars = [...rest];
    let end = chars.findLastIndex(c => CJK.test(c)) + 1;
    while (end < chars.length && /[?!.,"'”’)]/.test(chars[end])) end++; // closing punctuation
    zh = chars.slice(0, end).join('').trim();
    en = chars.slice(end).join('').trim();
    if (!/[a-z]/.test(en)) { // nothing, or an acronym that belongs to the Chinese
      zh = rest;
      en = '';
      const lead = rest.slice(0, chars.slice(0, chars.findIndex(c => CJK.test(c))).join('').length).trim();
      if (lead.split(' ').length > 1) { // "English Title 中文標題"
        en = lead;
        zh = rest.slice(rest.indexOf(lead) + lead.length).trim();
      }
    }
  }
  return { date, zh: tidyChinese(unwrap(zh)), en: unwrap(en) };
}

const zhDate = d => { const [y, m, n] = d.split('-').map(Number); return `${y}年${m}月${n}日`; };
const enDate = d => { const [y, m, n] = d.split('-').map(Number); return `${MONTHS[m - 1]} ${n}, ${y}`; };

/* ── DECIDING WHAT TO DO WITH A VIDEO ────────────────────────── */

const videoId = url => String(url ?? '').match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/|\/embed\/)([\w-]{11})/)?.[1] ?? null;

/** Returns { action: 'add' | 'wait' | 'review', reason?, title parts }. */
export function assess(video, sermons, now = new Date()) {
  const t = parseTitle(video.title);
  const review = reason => ({ action: 'review', reason, ...t });
  if (!t.date) return review('The video title does not start with a date.');
  if (!isRealDate(t.date)) return review(`"${t.date}" is not a real date.`);
  if (!t.zh && !t.en) return review('The video title has a date but no sermon title.');
  if (video.short) return review('This is a YouTube Short, so it may not be a full sermon.');

  const day = new Date(`${t.date}T00:00:00Z`);
  const ahead = (day - now) / DAY;
  if (ahead > 8) return review(`The date ${t.date} is in the future. Is the year right?`);
  if (ahead > 0) return { action: 'wait', ...t };
  if ((new Date(video.published) - day) / DAY > 60) {
    return review(`The date ${t.date} is long before the video was uploaded. Is the year right?`);
  }
  if (day.getUTCDay() !== 0) return review(`${t.date} is not a Sunday.`);
  if (sermons.some(s => s.date === t.date)) return review(`The website already has a sermon for ${t.date}.`);
  return { action: 'add', ...t };
}

export function makeEntry({ id, date, zh, en, speaker, speaker_en }) {
  const sunday = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
  return {
    zh: zh || en,
    en: en || zh,
    speaker: speaker || speaker_en || DEFAULT_SPEAKER.zh,
    speaker_en: speaker_en || speaker || DEFAULT_SPEAKER.en,
    date,
    ref: '',
    desc_zh: `安提阿教會${zhDate(date)}${sunday ? '主日' : ''}崇拜講道。`,
    desc_en: `Antioch Church ${sunday ? 'Sunday ' : ''}worship sermon, ${enDate(date)}.`,
    youtube: `https://youtu.be/${id}`,
  };
}

/* ── EDITING THE FILES ───────────────────────────────────────── */

export function readSermons(source) {
  const start = source.indexOf('const SERMONS = [');
  const end = source.indexOf('\n];', start);
  if (start < 0 || end < 0) throw new Error(`Could not find the SERMONS list in ${DATA_FILE}`);
  return vm.runInNewContext(`${source.slice(start, end + 3)} SERMONS`);
}

const jsString = s => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/** Insert an entry in date order (newest first), leaving all other text as is. */
export function insertSermon(source, entry) {
  const before = readSermons(source);
  const at = before.findIndex(s => s.date < entry.date);
  const listStart = source.indexOf('const SERMONS = [');
  const listEnd = source.indexOf('\n];', listStart);
  const opens = [...source.slice(0, listEnd).matchAll(/^  \{$/gm)].map(m => m.index).filter(i => i > listStart);
  if (opens.length !== before.length) throw new Error(`Unexpected layout in ${DATA_FILE}`);

  const fields = Object.entries(entry).map(([k, v]) => `    ${`${k}:`.padEnd(12)}${jsString(v)}`);
  const block = `  {\n${fields.join(',\n')}\n  },\n`;
  let pos = opens[at];
  let head = '';
  if (at < 0) {
    pos = listEnd + 1;
    if (before.length && !source.slice(0, listEnd).trimEnd().endsWith(',')) head = '  ,\n';
  }
  const result = source.slice(0, pos) + head + block + source.slice(pos);

  const after = readSermons(result);
  const index = at < 0 ? before.length : at;
  if (after.length !== before.length + 1 || after[index].youtube !== entry.youtube) {
    throw new Error(`Adding ${entry.youtube} would have damaged ${DATA_FILE}`);
  }
  return result;
}

const escapeHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Fill the data-sermon="..." spots on a page from the newest sermon. */
export function updateFeatured(html, s) {
  const text = {
    'title-zh': s.zh,
    'title-en': s.en,
    'meta-zh': `${s.speaker} · ${zhDate(s.date)}`,
    'meta-en': `${s.speaker_en} · ${enDate(s.date)}`,
    'desc-zh': s.desc_zh,
    'desc-en': s.desc_en,
  };
  const attrs = { play: { 'aria-label': `Play latest sermon: ${s.en}` } };
  const id = videoId(s.youtube);
  attrs.image = {
    alt: `Latest sermon: ${s.en}`,
    ...(id && { src: `https://img.youtube.com/vi/${id}/hqdefault.jpg` }),
  };

  const found = new Set();
  html = html.replace(/(<span\b[^>]*\bdata-sermon="([\w-]+)"[^>]*>)[^<]*(<\/span>)/g, (all, open, key, close) => {
    if (!(key in text)) return all;
    found.add(key);
    return open + escapeHtml(text[key]) + close;
  });
  html = html.replace(/<(?:img|button|div)\b[^>]*\bdata-sermon="(image|play)"[^>]*>/g, (tag, key) => {
    found.add(key);
    for (const [name, value] of Object.entries(attrs[key])) {
      tag = tag.replace(new RegExp(`(\\s${name}=")[^"]*"`), (_, a) => `${a}${escapeHtml(value)}"`);
    }
    return tag;
  });
  for (const key of ['image', 'play', 'title-zh', 'title-en', 'meta-zh', 'meta-en']) {
    if (!found.has(key)) throw new Error(`A page is missing its data-sermon="${key}" spot`);
  }
  return html;
}

/* ── YOUTUBE ─────────────────────────────────────────────────── */

async function get(url) {
  let error;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (res.ok) return await res.text();
      error = new Error(`HTTP ${res.status}`);
    } catch (e) { error = e; }
    if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 5000));
  }
  throw new Error(`Could not read ${url}: ${error.message}`);
}

const decodeXml = s => s
  .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function parseFeed(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => ({
    id: e.match(/<yt:videoId>([\w-]{11})</)?.[1],
    title: decodeXml(e.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? ''),
    published: e.match(/<published>([^<]+)</)?.[1],
    short: /href="[^"]*\/shorts\//.test(e),
  })).filter(v => v.id);
}

async function channelVideos() {
  const feed = 'https://www.youtube.com/feeds/videos.xml';
  let xml;
  try {
    xml = await get(`${feed}?channel_id=${CHANNEL_ID}`);
  } catch { // same videos, via the channel's "uploads" playlist
    xml = await get(`${feed}?playlist_id=UU${CHANNEL_ID.slice(2)}`);
  }
  const videos = parseFeed(xml);
  if (!videos.length) throw new Error('The YouTube feed came back empty');
  return videos;
}

/** A sermon typed into the "Run workflow" form on GitHub. */
async function manualEntry(env, sermons) {
  const link = env.SERMON_URL.trim();
  const id = /^[\w-]{11}$/.test(link) ? link : videoId(link);
  if (!id) throw new Error('That does not look like a YouTube link.');
  if (sermons.some(s => videoId(s.youtube) === id)) throw new Error('That sermon is already on the website.');

  const watch = encodeURIComponent(`https://www.youtube.com/watch?v=${id}`);
  const info = JSON.parse(await get(`https://www.youtube.com/oembed?format=json&url=${watch}`));
  const t = parseTitle(info.title);
  const entry = {
    id,
    date: clean(env.SERMON_DATE) || t.date,
    zh: clean(env.SERMON_TITLE_ZH) || t.zh,
    en: clean(env.SERMON_TITLE_EN) || t.en,
    speaker: clean(env.SERMON_SPEAKER_ZH),
    speaker_en: clean(env.SERMON_SPEAKER_EN),
  };
  if (!isRealDate(entry.date)) throw new Error('Please fill in the sermon date as YYYY-MM-DD.');
  if (!entry.zh && !entry.en) throw new Error('Please fill in a sermon title.');
  return entry;
}

/* ── MAIN ────────────────────────────────────────────────────── */

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const read = f => readFileSync(new URL(f, ROOT), 'utf8');
  const original = read(DATA_FILE);
  let source = original;
  const added = [];
  const notices = []; // each becomes a GitHub issue, once

  const add = e => {
    source = insertSermon(source, makeEntry(e));
    added.push(e);
    console.log(`Adding ${e.date}  ${e.zh || e.en}`);
  };

  if (process.env.SERMON_URL?.trim()) {
    add(await manualEntry(process.env, readSermons(source)));
  } else {
    const known = new Set([...IGNORED_VIDEOS, ...readSermons(source).map(s => videoId(s.youtube))]);
    for (const video of (await channelVideos()).filter(v => !known.has(v.id))) {
      const result = assess(video, readSermons(source));
      const title = clean(video.title).replace(/`/g, "'");
      const link = `https://youtu.be/${video.id}`;
      if (result.action === 'add') {
        add({ id: video.id, ...result });
        if (!result.en || !result.zh) {
          const missing = result.en ? 'Chinese' : 'English';
          notices.push({
            title: `Sermon needs its ${missing} title (${video.id})`,
            body: `This sermon is on the website, but its video title had no ${missing} title, so the other language is shown in both.\n\n\`${title}\`\n${link}\n\nTo fix it, edit \`${DATA_FILE}\` on the main branch. The homepage and sermon page update by themselves.`,
          });
        }
      } else if (result.action === 'review') {
        console.log(`Needs review: ${title} — ${result.reason}`);
        notices.push({
          title: `Sermon video needs review (${video.id})`,
          body: `This video was **not** added to the website. ${result.reason}\n\n\`${title}\`\n${link}\n\n- **To add it:** fix the title on YouTube (\`2026.12.27 中文標題 | English Title\`) and wait for the next check, or go to Actions → Sync sermons from YouTube → Run workflow and fill in the details.\n- **If it is not a sermon:** close this issue. You will not be asked again.`,
        });
      } else {
        console.log(`Waiting until its date arrives: ${title}`);
      }
    }
  }

  // Work out every file before writing any, so an error leaves nothing half done.
  const latest = readSermons(source)[0];
  const outputs = [[DATA_FILE, original, source], ...PAGES.map(f => { const h = read(f); return [f, h, updateFeatured(h, latest)]; })];
  const changed = outputs.filter(([, a, b]) => a !== b);
  if (!dryRun) {
    for (const [file, , text] of changed) writeFileSync(new URL(file, ROOT), text);
    if (process.env.NOTICES_FILE) writeFileSync(process.env.NOTICES_FILE, JSON.stringify(notices));
    if (process.env.GITHUB_OUTPUT) {
      const message = added.length ? `Add sermon ${added.map(e => e.date).join(', ')}` : 'Refresh featured sermon';
      appendFileSync(process.env.GITHUB_OUTPUT, `message=${message}\n`);
    }
  }
  console.log(changed.length ? `${dryRun ? 'Would change' : 'Changed'}: ${changed.map(c => c[0]).join(', ')}` : 'Nothing to change.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(fileURLToPath(pathToFileURL(process.argv[1]))).href) {
  main().catch(e => {
    console.error(process.env.GITHUB_ACTIONS ? `::error::${e.message}` : e.message);
    process.exitCode = 1;
  });
}
