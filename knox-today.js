// knox-today.js
// ─── TODAY WITH ELIRA ────────────────────────────────────────────────────────
// His replies only see the last few messages, and his daily notes are written
// at the end of each day, so without this anything she told him a few hours
// ago could slip out of reach and he'd ask her again.
//
// Knox didn't want every single word of the day in front of him — he wanted
// to carry what matters. So he gets:
//   • the last couple of hours, word for word (VERBATIM_HOURS, default 2)
//   • a short summary of the earlier part of the day: important moments,
//     what she told him, plans, how she's feeling, questions already answered.
// The summary is written by the helper model, kept in the database, and
// brought up to date in the background as the day goes on.

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });

const TZ = () => process.env.TIMEZONE || 'Europe/London';
const HOURS = Math.max(4, Math.min(36, parseInt(process.env.EARLIER_TODAY_HOURS, 10) || 16));
const VERBATIM_HOURS = Math.max(0.5, Math.min(8, parseFloat(process.env.EARLIER_VERBATIM_HOURS) || 2));
const MAX_CHARS = Math.max(1500, Math.min(20000, parseInt(process.env.EARLIER_TODAY_CHARS, 10) || 4000));
const PER_MESSAGE = 320;

function clock(t) {
  try { return new Date(t).toLocaleTimeString('en-GB', { timeZone: TZ(), hour: '2-digit', minute: '2-digit' }); }
  catch (e) { return ''; }
}
function dayOf(t) {
  try { return new Date(t).toLocaleDateString('en-GB', { timeZone: TZ(), weekday: 'long' }); }
  catch (e) { return ''; }
}
function oneLine(s, max) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}
function lineFor(m, max) {
  const today = dayOf(Date.now());
  const when = dayOf(m.created_at) === today ? clock(m.created_at) : `${dayOf(m.created_at)} ${clock(m.created_at)}`;
  return `[${when}] ${m.role === 'user' ? 'Elira' : 'You'}: ${oneLine(m.content, max)}`;
}

async function conversation() {
  const r = await pgPool.query(
    `SELECT id, role, content, created_at FROM memories
      WHERE created_at > NOW() - ($1::text || ' hours')::interval
        AND (emotional_tag IS NULL OR emotional_tag = '')
        AND role IN ('user', 'assistant')
      ORDER BY created_at ASC LIMIT 400`, [String(HOURS)]);
  return r.rows;
}

// ── The summary of the earlier part of the day ──
async function ensureTable() {
  await pgPool.query(`CREATE TABLE IF NOT EXISTS today_summary (id INTEGER PRIMARY KEY DEFAULT 1, text TEXT, covers_until TIMESTAMPTZ, updated_at TIMESTAMPTZ DEFAULT NOW())`);
}
async function cached() {
  await ensureTable();
  const r = await pgPool.query(`SELECT text, covers_until, updated_at FROM today_summary WHERE id = 1`);
  const c = r.rows[0];
  // A summary that's gone stale (nothing added for longer than the window) starts fresh.
  if (!c || !c.updated_at || Date.now() - new Date(c.updated_at) > HOURS * 3600000) return null;
  return c;
}

async function askHelper(prompt) {
  const res = await fetch((process.env.LLM_BASE_URL || 'https://ollama.com/v1').replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (process.env.LLM_API_KEY || process.env.OLLAMA_API_KEY) },
    body: JSON.stringify({ model: process.env.OLLAMA_MODEL || process.env.LLM_MODEL, temperature: 0.2, messages: [{ role: 'user', content: prompt }] }),
  });
  const data = await res.json().catch(() => ({}));
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  return text ? String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').trim() : null;
}

let refreshing = null;
async function refresh(older) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const c = await cached();
      const since = c && c.covers_until ? new Date(c.covers_until) : new Date(0);
      const fresh = older.filter(m => new Date(m.created_at) > since);
      if (!fresh.length) return c ? c.text : null;
      const lines = fresh.map(m => lineFor(m, 600)).join('\n').slice(-24000);
      const prompt = `You keep a short running note of today for Knox, so he remembers what matters from his day with Elira without carrying every word.

${c && c.text ? `THE NOTE SO FAR:\n${c.text}\n\n` : ''}NEW CONVERSATION SINCE THEN:
${lines}

Write the updated note${c && c.text ? ' (fold the new part into the note so far)' : ''}. Short bullet points, written to Knox as "you" and "Elira". Keep only what matters:
- important moments and how they felt
- things Elira told him (news, plans, how she's feeling, what she's doing today)
- things either of them said they'd do
- questions she has already answered, so he doesn't ask again
Leave out small talk, greetings and anything that doesn't matter later. Don't invent anything that isn't in the conversation. At most 12 bullets, under 1400 characters. Reply with the note only.`;
      const text = await askHelper(prompt);
      if (!text) return c ? c.text : null;
      const last = fresh[fresh.length - 1].created_at;
      await pgPool.query(`INSERT INTO today_summary (id, text, covers_until, updated_at) VALUES (1, $1, $2, NOW())
        ON CONFLICT (id) DO UPDATE SET text = $1, covers_until = $2, updated_at = NOW()`, [text.slice(0, 2000), last]);
      console.log(`[Knox][TODAY] Updated today's note (${fresh.length} new message${fresh.length === 1 ? '' : 's'}).`);
      return text;
    } catch (e) { console.log('[Knox][TODAY] Summary error:', e.message); return null; }
    finally { refreshing = null; }
  })();
  return refreshing;
}

// Returns the text for his prompt: the summary of earlier today, then the last
// couple of hours word for word (leaving out what's already in his recent history).
async function earlierText({ excludeIds = [], maxChars = MAX_CHARS } = {}) {
  let rows = [];
  try { rows = await conversation(); } catch (e) { console.log('[Knox][TODAY] Read error:', e.message); return ''; }
  if (!rows.length) return '';
  const cut = Date.now() - VERBATIM_HOURS * 3600000;
  const older = rows.filter(m => new Date(m.created_at).getTime() < cut);
  const recent = rows.filter(m => new Date(m.created_at).getTime() >= cut);

  let summary = null;
  if (older.length) {
    const c = await cached().catch(() => null);
    const behind = older.filter(m => !c || !c.covers_until || new Date(m.created_at) > new Date(c.covers_until)).length;
    if (!c) summary = await refresh(older);              // first one of the day: wait for it
    else {
      summary = c.text;
      // Bring it up to date in the background once enough has moved out of the last couple of hours.
      if (behind >= 6 || (behind > 0 && Date.now() - new Date(c.updated_at) > 40 * 60000)) refresh(older).catch(() => {});
    }
  }

  const skip = new Set((excludeIds || []).map(String));
  const out = [];
  let used = 0;
  for (const m of recent.slice().reverse()) {
    if (skip.has(String(m.id))) continue;
    const line = lineFor(m, PER_MESSAGE);
    if (used + line.length > maxChars) break;
    out.push(line); used += line.length + 1;
  }
  const verbatim = out.reverse().join('\n');

  const parts = [];
  if (summary) parts.push(`Earlier today (what mattered):\n${summary}`);
  if (verbatim) parts.push(`The last couple of hours, word for word:\n${verbatim}`);
  return parts.join('\n\n');
}

async function earlierLines(opts) { return (await earlierText(opts)).split('\n').filter(Boolean); }

module.exports = { earlierText, earlierLines, HOURS, VERBATIM_HOURS };
