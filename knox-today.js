// knox-today.js
// ─── WHAT ELIRA SAID EARLIER TODAY ───────────────────────────────────────────
// His replies only see the last few messages, and his daily notes are written
// at the end of each day, so during the day anything she told him a few hours
// ago could slip out of reach. He'd then ask her about something she'd already
// told him. This gives him the conversation from the last several hours,
// trimmed, so it stays in front of him until the day's note takes over.

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });

const TZ = () => process.env.TIMEZONE || 'Europe/London';
const HOURS = Math.max(4, Math.min(36, parseInt(process.env.EARLIER_TODAY_HOURS, 10) || 16));
const MAX_CHARS = Math.max(2000, Math.min(20000, parseInt(process.env.EARLIER_TODAY_CHARS, 10) || 7000));
const PER_MESSAGE = 320;

function clock(t) {
  try { return new Date(t).toLocaleTimeString('en-GB', { timeZone: TZ(), hour: '2-digit', minute: '2-digit' }); }
  catch (e) { return ''; }
}

function dayOf(t) {
  try { return new Date(t).toLocaleDateString('en-GB', { timeZone: TZ(), weekday: 'long' }); }
  catch (e) { return ''; }
}

function oneLine(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > PER_MESSAGE ? t.slice(0, PER_MESSAGE) + '…' : t;
}

// Returns the conversation lines from the last HOURS, oldest first, leaving out
// anything already in `excludeIds` (the recent history he's already shown).
// Newest lines are kept when it has to be trimmed.
async function earlierLines({ excludeIds = [], maxChars = MAX_CHARS } = {}) {
  const skip = new Set((excludeIds || []).map(String));
  let rows = [];
  try {
    const r = await pgPool.query(
      `SELECT id, role, content, created_at FROM memories
        WHERE created_at > NOW() - ($1::text || ' hours')::interval
          AND (emotional_tag IS NULL OR emotional_tag = '')
          AND role IN ('user', 'assistant')
        ORDER BY created_at DESC LIMIT 150`,
      [String(HOURS)]
    );
    rows = r.rows;
  } catch (e) {
    console.log('[Knox][TODAY] Read error:', e.message);
    return [];
  }
  const today = dayOf(Date.now());
  const out = [];
  let used = 0;
  for (const m of rows) {
    if (skip.has(String(m.id))) continue;
    const text = oneLine(m.content);
    if (!text) continue;
    const when = dayOf(m.created_at) === today ? clock(m.created_at) : `${dayOf(m.created_at)} ${clock(m.created_at)}`;
    const line = `[${when}] ${m.role === 'user' ? 'Elira' : 'You'}: ${text}`;
    if (used + line.length > maxChars) break;
    out.push(line);
    used += line.length + 1;
  }
  return out.reverse();
}

async function earlierText(opts) {
  return (await earlierLines(opts)).join('\n');
}

module.exports = { earlierText, earlierLines, HOURS };
