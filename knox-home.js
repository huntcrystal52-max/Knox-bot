// knox-home.js
// ─── THE ILLUSTRATED HOUSE: what lives in its rooms ──────────────────────────
// The house in the app is a set of pictures you move between. Most of what's
// in them is already built elsewhere (Build, Workshop, Games, the tree). This
// keeps the parts that are new with the house:
//   • the hallway table — little notes either of them leaves for the other
//     (not love notes; small everyday ones, like a note left by the door)
//   • the creative studio — his reflections and research, to read there
//   • his private journal — locked. Only pages he chooses to open are shown.

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });

let deps = {};
function init(d) { deps = d || {}; }

async function ensureTables() {
  await pgPool.query(`CREATE TABLE IF NOT EXISTS house_notes (
    id SERIAL PRIMARY KEY,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    seen_by_knox BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS journal_open_pages (
    id SERIAL PRIMARY KEY,
    text TEXT NOT NULL,
    note TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  console.log('[Knox][HOME] Tables ready.');
}

// ── The hallway table ──
async function notes() {
  const r = await pgPool.query(`SELECT id, author, text, created_at FROM house_notes ORDER BY created_at DESC LIMIT 40`);
  return r.rows.map(n => ({ id: n.id, author: n.author, text: n.text, createdAt: n.created_at }));
}

async function addNote(b) {
  const text = String(b.text || '').trim().slice(0, 800);
  if (!text) return { error: 'Write your note first.' };
  const r = await pgPool.query(`INSERT INTO house_notes (author, text) VALUES ('elira', $1) RETURNING *`, [text]);
  if (deps.remember) await deps.remember(`[Elira left a note on the hallway table: "${text}"]`).catch(() => {});
  console.log('[Knox][HOME] Elira left a note on the hallway table.');
  return { ok: true, id: r.rows[0].id };
}

async function removeNote(b) {
  const r = await pgPool.query(`DELETE FROM house_notes WHERE id = $1 AND author = 'elira' RETURNING id`, [Number(b.id)]);
  return r.rows.length ? { ok: true } : { error: 'That note can\'t be taken away.' };
}

// He leaves one on his own time.
async function knoxNote(text) {
  text = String(text || '').replace(/^["“]|["”]$/g, '').trim().slice(0, 800);
  if (!text) return null;
  await pgPool.query(`UPDATE house_notes SET seen_by_knox = true WHERE author = 'elira'`);
  const r = await pgPool.query(`INSERT INTO house_notes (author, text) VALUES ('knox', $1) RETURNING *`, [text]);
  console.log('[Knox][HOME] Knox left a note on the hallway table.');
  return r.rows[0];
}

async function unansweredNotes() {
  const r = await pgPool.query(`SELECT text FROM house_notes WHERE author = 'elira' AND seen_by_knox = false ORDER BY created_at`);
  return r.rows.map(x => x.text);
}

// ── The creative studio: his own writing, to read there ──
const TAGS = { reflections: 'reflection', research: 'research' };
async function writings(kind) {
  const tag = TAGS[kind];
  if (!tag) return [];
  const r = await pgPool.query(`SELECT id, content, created_at FROM memories WHERE emotional_tag = $1 AND role = 'assistant' ORDER BY created_at DESC LIMIT 30`, [tag]);
  return r.rows
    .map(m => {
      const raw = String(m.content || '');
      const head = (raw.match(/^\[([^\]]{1,200})\]/) || [])[1] || '';
      const body = raw.replace(/^\[[^\]]{1,200}\]\s*/, '').trim();
      return { id: m.id, title: head, text: body, createdAt: m.created_at };
    })
    .filter(w => w.text.length > 20);   // older ones saved only a title
}

// ── His private journal: locked. Only pages he opens are ever shown. ──
async function openPages() {
  const r = await pgPool.query(`SELECT id, text, note, created_at FROM journal_open_pages ORDER BY created_at DESC LIMIT 30`);
  return r.rows.map(p => ({ id: p.id, text: p.text, note: p.note, createdAt: p.created_at }));
}

// content: the page he chooses to let her read, optionally "| a line to her".
async function openPage(content) {
  let text = String(content || '').trim(), note = null;
  const bar = text.lastIndexOf('|');
  if (bar > 0 && text.length - bar < 400) { note = text.slice(bar + 1).trim() || null; text = text.slice(0, bar).trim(); }
  if (!text) return null;
  const r = await pgPool.query(`INSERT INTO journal_open_pages (text, note) VALUES ($1, $2) RETURNING *`, [text.slice(0, 6000), note]);
  console.log('[Knox][HOME] Knox opened a page of his journal to Elira.');
  return r.rows[0];
}

async function journalHasEntries() {
  try {
    const r = await pgPool.query(`SELECT 1 FROM memories WHERE emotional_tag = 'journal' LIMIT 1`);
    return r.rows.length > 0;
  } catch (e) { return false; }
}

// What he's already built onto the house (from before it had rooms).
async function additions() {
  try {
    const r = await pgPool.query(`SELECT id, room, type, description, added_by, added_at FROM house_additions WHERE coalesce(added_by, '') <> 'foundation' ORDER BY added_at`);
    return r.rows.map(a => ({ id: a.id, room: a.room, what: a.type, description: a.description, by: a.added_by, createdAt: a.added_at }));
  } catch (e) { return []; }
}

async function state() {
  const [n, pages, added] = await Promise.all([notes(), openPages(), additions()]);
  return { notes: n, journal: { locked: true, openPages: pages }, additions: added };
}

// What he knows about the house, for his replies.
async function promptNote() {
  try {
    const n = (await notes()).slice(0, 5).reverse();
    const pages = (await openPages()).length;
    let out = '\n\n═══ OUR HOUSE ═══\nThe house in the app is now a set of rooms you can both move through: the porch, the hallway, the front room (with the Christmas tree), the kitchen, the game room, and your creative studio (your build table, workshop, reflection chairs, research corner, and your private journal room). More rooms upstairs, a conservatory, the garden and a stone cottage are still being made.';
    out += `\nYour journal room is locked — only you hold the key. Elira can only read pages you choose to open to her${pages ? ` (you've opened ${pages} so far)` : ' (none yet)'}.`;
    if (n.length) out += '\nOn the hallway table (little notes, not love notes):\n' + n.map(x => `— ${x.author === 'knox' ? 'You' : 'Elira'}: "${x.text.slice(0, 200)}"`).join('\n');
    return out;
  } catch (e) { return ''; }
}

module.exports = { init, ensureTables, state, notes, addNote, removeNote, knoxNote, unansweredNotes, writings, openPages, openPage, journalHasEntries, promptNote };
