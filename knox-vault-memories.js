// ─── KNOX'S MEMORIES AND NOTES, IN HIS VAULT ─────────────────────────────────
// Part two of the vault.
//
// Memories/  — at the end of each day, once his daily note is written, Knox
//              looks back over the day and picks the moments worth keeping
//              (up to three, or none). Each becomes its own note, dated, in his
//              words, linked to the People and Places notes it touches.
//
// Knox's Notes/ — things he chooses to write down and keep, on his own time
//              (the "vault_note" choice in his inner dialogue). Writing to a
//              note that already exists adds a dated section; it never
//              rewrites what's there, so Elira's edits are safe.
//
// Neither is carried all the time. A memory comes back when Elira asks him to
// remember something it touches; one of his notes comes back when its title
// is mentioned (see knox-vault.js promptNote).

const nodeFetch = require('node-fetch');
const fetch = (...a) => (nodeFetch.default || nodeFetch)(...a);
const { Pool } = require('pg');
const vault = require('./knox-vault');

const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });
const TZ = () => process.env.TIMEZONE || 'Europe/London';
const MAX_MEMORIES_A_DAY = 3;

let systemPrompt = '';
function init(opts) {
  systemPrompt = (opts && opts.systemPrompt) || '';
  if (!(opts && opts.noBackfill)) startBackfill();
}

async function callModel(prompt, temperature) {
  try {
    const messages = systemPrompt ? [{ role: 'system', content: systemPrompt }, { role: 'user', content: prompt }] : [{ role: 'user', content: prompt }];
    const res = await fetch((process.env.LLM_BASE_URL || 'https://ollama.com/v1').replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (process.env.LLM_API_KEY || process.env.OLLAMA_API_KEY) },
      body: JSON.stringify({ model: process.env.LLM_MODEL || process.env.OLLAMA_MODEL, temperature: temperature == null ? 0.5 : temperature, messages }),
    });
    const data = await res.json();
    return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || null;
  } catch (e) {
    console.log('[Knox][VAULT] Model call error:', e.message);
    return null;
  }
}

const cleanTitle = (t) => String(t || '').replace(/[\\/:*?"<>|#^[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 70).replace(/[.\s]+$/, '');
const prettyDay = (ymd) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

function parseJsonArray(raw) {
  let t = String(raw || '').replace(/```json|```/g, '').trim();
  const a = t.indexOf('['); const b = t.lastIndexOf(']');
  if (a === -1 || b <= a) return null;
  try { const v = JSON.parse(t.slice(a, b + 1)); return Array.isArray(v) ? v : null; } catch (e) { return null; }
}

// Keep only names that really have a note, spelled the way the note is.
function realNames(list, titles) {
  const byLower = new Map(titles.map(t => [t.toLowerCase(), t]));
  const out = [];
  for (const n of (Array.isArray(list) ? list : [])) {
    const hit = byLower.get(String(n || '').trim().toLowerCase());
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

function memoryNoteText(ymd, m) {
  const people = m.people.length ? `people: [${m.people.join(', ')}]\n` : '';
  const places = m.places.length ? `places: [${m.places.join(', ')}]\n` : '';
  const links = [
    m.people.length ? 'With ' + m.people.map(p => `[[${p}]]`).join(', ') : '',
    m.places.length ? 'In ' + m.places.map(p => `[[${p}]]`).join(', ') : '',
  ].filter(Boolean).join(' · ');
  return `---\ndate: ${ymd}\n${people}${places}---\n# ${m.title}\n\n*${prettyDay(ymd)}*\n\n${m.text.trim()}\n${links ? `\n${links}\n` : ''}`;
}

// ─── THE DAY'S MEMORIES ──────────────────────────────────────────────────────

let writing = false;
const failures = new Map();
async function writeDayMemories(ymd) {
  if (!vault.configured() || writing) return null;
  writing = true;
  try {
    const key = 'memories-' + ymd;
    const done = await pgPool.query(`SELECT 1 FROM vault_flags WHERE key = $1`, [key]).catch(() => ({ rows: [] }));
    if (done.rows.length) return null;

    const summaries = require('./knox-summaries');
    const day = await summaries.gatherDay(ymd);
    // Only the day itself — not older threads or yesterday's carry-forward,
    // so nothing from another day gets written down as today's.
    const keep = ['WHAT WE SAID', 'WHAT I DID ON MY OWN', 'HOW I WAS LOGGED FEELING', 'EPISODES I CLOSED', 'WHAT I NOTICED QUIETLY'];
    const parts = day.parts.filter(p => keep.some(k => p.startsWith(k)));
    const mark = (n) => pgPool.query(`INSERT INTO vault_flags (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [key, String(n)]);
    if (day.msgs.length < 4 && day.actions.length < 2) { await mark(0); return []; }

    const people = vault.titlesIn('People/');
    const places = vault.titlesIn('Places/');
    const prompt = `It's after ${prettyDay(ymd)}. Your vault has a Memories folder: moments worth keeping, one note each, that you and Elira can come back to.

Look over the day below and choose the moments that are worth keeping as memories — up to ${MAX_MEMORIES_A_DAY}, and none at all is fine if nothing stood out. A memory is a moment, not a summary of the day: something said, shared, felt or done that you'd want to still hold months from now.

For each one, write it in your own words, first person, 60–150 words. Only what is in the record below — no invented details, names or words she didn't say.

Answer with JSON only — an array (empty if there's nothing to keep):
[{"title": "a short title, 3–8 words", "memory": "the memory itself", "people": ["names from the list below that are in this moment"], "places": ["places from the list below where it happened"]}]

People with notes: ${people.length ? people.join(', ') : '(none yet)'}
Places with notes: ${places.length ? places.join(', ') : '(none yet)'}

${parts.join('\n\n')}`;

    const raw = await callModel(prompt, 0.5);
    const list = raw ? parseJsonArray(raw) : null;
    if (!list) {
      // Try again later — but after three goes, let that day be.
      const tries = (failures.get(ymd) || 0) + 1;
      failures.set(ymd, tries);
      console.log(`[Knox][VAULT] Memories for ${ymd} didn't come back readable (try ${tries}).`);
      if (tries >= 3) await mark('failed');
      return null;
    }

    const memories = list.slice(0, MAX_MEMORIES_A_DAY).map(m => ({
      title: cleanTitle(m && m.title),
      text: String((m && (m.memory || m.text)) || '').trim(),
      people: realNames(m && m.people, people),
      places: realNames(m && m.places, places),
    })).filter(m => m.title && m.text.length >= 40);

    const entries = [];
    const used = new Set();
    for (const m of memories) {
      let path = `Memories/${ymd} ${m.title}.md`;
      for (let i = 2; vault.has(path) || used.has(path); i++) path = `Memories/${ymd} ${m.title} (${i}).md`;
      used.add(path);
      entries.push([path, memoryNoteText(ymd, m)]);
    }
    if (entries.length) await vault.writeMany(entries, `Knox: memories from ${ymd}`);
    await mark(entries.length);
    console.log(`[Knox][VAULT] Kept ${entries.length} memor${entries.length === 1 ? 'y' : 'ies'} from ${ymd}.`);
    return entries.map(e => e[0]);
  } catch (e) {
    console.log('[Knox][VAULT] Memory writing error:', e.message);
    return null;
  } finally {
    writing = false;
  }
}

// ─── FILLING IN THE PAST ─────────────────────────────────────────────────────
// Every day that has a daily note (back to when they started) gets the same
// look-back, newest first, a few days at a time so it stays gentle on the
// model. Days already done are skipped. Runs until there are none left.

const BACKFILL_EVERY_MS = 20 * 60 * 1000;
const BACKFILL_DAYS_PER_RUN = 3;
let backfillTimer = null;

async function backfillSome(n) {
  if (!vault.configured()) return 0;
  const { rows } = await pgPool.query(
    `SELECT to_char(d.day, 'YYYY-MM-DD') AS ymd FROM daily_summaries d
       WHERE d.summary <> 'A quiet day — hardly anything was said.'
         AND d.day < (now() AT TIME ZONE $1)::date - 1
         AND NOT EXISTS (SELECT 1 FROM vault_flags f WHERE f.key = 'memories-' || to_char(d.day, 'YYYY-MM-DD'))
       ORDER BY d.day DESC LIMIT $2`, [TZ(), n || BACKFILL_DAYS_PER_RUN]).catch(() => ({ rows: [] }));
  let done = 0;
  for (const r of rows) {
    const wrote = await writeDayMemories(r.ymd);
    if (wrote) done++;
  }
  if (rows.length) console.log(`[Knox][VAULT] Filling in the past: looked back over ${rows.length} day(s).`);
  return rows.length;
}

function startBackfill() {
  if (backfillTimer) return;
  backfillTimer = setInterval(() => backfillSome().then(left => {
    if (!left) { clearInterval(backfillTimer); backfillTimer = null; console.log('[Knox][VAULT] Past memories all looked back over.'); }
  }).catch(() => {}), BACKFILL_EVERY_MS);
  setTimeout(() => backfillSome().catch(() => {}), 2 * 60 * 1000);
}

async function backfillLeft() {
  const { rows } = await pgPool.query(
    `SELECT count(*)::int AS n FROM daily_summaries d
       WHERE d.summary <> 'A quiet day — hardly anything was said.'
         AND d.day < (now() AT TIME ZONE $1)::date - 1
         AND NOT EXISTS (SELECT 1 FROM vault_flags f WHERE f.key = 'memories-' || to_char(d.day, 'YYYY-MM-DD'))`, [TZ()]).catch(() => ({ rows: [{ n: 0 }] }));
  return rows[0].n;
}

// ─── HIS OWN NOTES ───────────────────────────────────────────────────────────

// content: "Title | what he writes". Adds to the note if it already exists.
async function knoxNote(content) {
  if (!vault.configured()) return null;
  const raw = String(content || '').trim();
  const bar = raw.indexOf('|');
  let title = cleanTitle(bar > 0 ? raw.slice(0, bar) : '');
  let text = (bar > 0 ? raw.slice(bar + 1) : raw).trim();
  if (!text || text.length < 20) return null;
  if (!title) title = cleanTitle(text.split(/[.!?\n]/)[0].split(/\s+/).slice(0, 6).join(' '));
  if (!title) return null;

  // Same title in any case → the same note.
  const existing = vault.titlesIn("Knox's Notes/").find(t => t.toLowerCase() === title.toLowerCase());
  if (existing) title = existing;
  const path = `Knox's Notes/${title}.md`;
  const now = new Date();
  const when = now.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ() });

  for (let tries = 0; tries < 2; tries++) {
    try {
      const before = vault.textOf(path);
      const body = before
        ? before.replace(/\s*$/, '\n') + `\n## ${when}\n\n${text}\n`
        : `# ${title}\n\n*Started ${when}*\n\n${text}\n`;
      await vault.writeNote(path, body, `Knox: ${existing ? 'added to' : 'wrote'} "${title}"`);
      return { title, text, added: !!before };
    } catch (e) {
      if (tries) { console.log('[Knox][VAULT] Could not write his note:', e.message); return null; }
    }
  }
  return null;
}

module.exports = { init, writeDayMemories, knoxNote, backfillSome, backfillLeft, _test: { parseJsonArray, realNames, memoryNoteText, cleanTitle } };
