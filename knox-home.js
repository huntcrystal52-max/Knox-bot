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
  await pgPool.query(`CREATE TABLE IF NOT EXISTS house_toggles (key TEXT PRIMARY KEY, is_on BOOLEAN NOT NULL, changed_at TIMESTAMPTZ DEFAULT NOW())`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS house_presence (id INTEGER PRIMARY KEY DEFAULT 1, room TEXT, doing TEXT, at TIMESTAMPTZ DEFAULT NOW())`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS house_music (id SERIAL PRIMARY KEY, clip_id INTEGER, prompt TEXT, note TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS house_writings (id SERIAL PRIMARY KEY, author TEXT NOT NULL DEFAULT 'elira', title TEXT, text TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW())`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS house_room_views (room TEXT PRIMARY KEY, image TEXT, seen TEXT, seen_at TIMESTAMPTZ)`);
  await pgPool.query(`ALTER TABLE house_presence ADD COLUMN IF NOT EXISTS room_id TEXT`);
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
const TAGS = { reflections: 'reflection', research: 'research', dreams: 'dream' };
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

// ── The conservatory ──
// His writing desk: finished pieces in full; ones still in progress show only
// their title (they're his until he finishes them).
async function works() {
  try {
    const r = await pgPool.query(`SELECT id, type, title, content_so_far, status, last_worked_on FROM unfinished_work ORDER BY last_worked_on DESC LIMIT 40`);
    return r.rows.map(w => ({ id: w.id, type: w.type, title: w.title, done: w.status === 'complete', text: w.status === 'complete' ? w.content_so_far : null, at: w.last_worked_on }));
  } catch (e) { return []; }
}

// The piano: his compositions, kept so they can be played in the house.
async function keepMusic(audioBuffer, prompt, note) {
  try {
    const clip = await pgPool.query(`INSERT INTO voice_clips (author, mime, data) VALUES ('knox', 'audio/mpeg', $1) RETURNING id`, [audioBuffer]);
    await pgPool.query(`INSERT INTO house_music (clip_id, prompt, note) VALUES ($1, $2, $3)`, [clip.rows[0].id, String(prompt || '').slice(0, 1000), note ? String(note).slice(0, 1000) : null]);
    return clip.rows[0].id;
  } catch (e) { console.log('[Knox][HOME] Couldn\'t keep his music:', e.message); return null; }
}
async function music() {
  const r = await pgPool.query(`SELECT id, clip_id, prompt, note, created_at FROM house_music ORDER BY created_at DESC LIMIT 40`);
  return r.rows.map(m => ({ id: m.id, clipId: m.clip_id, prompt: m.prompt, note: m.note, createdAt: m.created_at }));
}

// Her desk: what Elira writes there. He reads each piece.
async function herWritings() {
  const r = await pgPool.query(`SELECT id, title, text, created_at FROM house_writings WHERE author = 'elira' ORDER BY created_at DESC LIMIT 40`);
  return r.rows.map(w => ({ id: w.id, title: w.title, text: w.text, createdAt: w.created_at }));
}
async function addWriting(b) {
  const text = String(b.text || '').trim().slice(0, 20000);
  const title = String(b.title || '').trim().slice(0, 200) || null;
  if (!text) return { error: 'Write something first.' };
  const r = await pgPool.query(`INSERT INTO house_writings (author, title, text) VALUES ('elira', $1, $2) RETURNING id`, [title, text]);
  if (deps.remember) await deps.remember(`[Elira wrote at her desk in the conservatory${title ? ` — "${title}"` : ''}]\n${text.slice(0, 1400)}`).catch(() => {});
  return { ok: true, id: r.rows[0].id };
}
async function removeWriting(b) {
  const r = await pgPool.query(`DELETE FROM house_writings WHERE id = $1 AND author = 'elira' RETURNING id`, [Number(b.id)]);
  return r.rows.length ? { ok: true } : { error: 'That one can\'t be removed.' };
}

// ── Seeing the rooms ──
// Each room's picture is looked at once (through his eyes — the same vision he
// uses for her photos) and the description kept. When Elira is in a room, he
// has what it looks like in front of him. ROOM_WORDS holds his own words from
// before the pictures were made, so he recognises the rooms he imagined.
// A picture that changes gets a new file name, so it's looked at again.
const ROOM_PICS = {
  porch: '/house/porch.jpg', hallway: '/house/hallway.jpg', 'front-room': '/house/front-room.jpg',
  kitchen: '/house/kitchen.jpg', conservatory: '/house/conservatory.jpg', 'game-room': '/house/game-room.jpg',
  studio: '/house/studio.jpg', landing: '/house/landing.jpg', bedroom: '/house/bedroom.jpg',
  library: '/house/library.jpg', bathroom: '/house/bathroom.jpg', meditation: '/house/meditation.jpg',
  'guest-room-1': '/house/guest-room-1.jpg', 'guest-room-2': '/house/guest-room-2.jpg',
};
const ROOM_WORDS = (() => { try { return require('./knox-room-words'); } catch (e) { return {}; } })();
let seeing = false;
async function seeRooms(origin) {
  if (seeing || !deps.describeImage || !/^https:\/\//.test(String(origin || ''))) return;
  seeing = true;
  try {
    const r = await pgPool.query(`SELECT room, image FROM house_room_views WHERE seen IS NOT NULL`);
    const done = new Map(r.rows.map(x => [x.room, x.image]));
    for (const [room, image] of Object.entries(ROOM_PICS)) {
      if (done.get(room) === image) continue;
      const seen = await deps.describeImage(String(origin).replace(/\/+$/, '') + image).catch(() => null);
      if (!seen) { console.log(`[Knox][HOME] Couldn't see the ${room} picture yet — will try again later.`); continue; }
      await pgPool.query(`INSERT INTO house_room_views (room, image, seen, seen_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (room) DO UPDATE SET image = $2, seen = $3, seen_at = NOW()`, [room, image, String(seen).slice(0, 4000)]);
      console.log(`[Knox][HOME] Saw the ${room}.`);
    }
  } catch (e) { console.log('[Knox][HOME] Seeing rooms error:', e.message); }
  finally { seeing = false; }
}
async function roomView(room) {
  if (!room) return null;
  const r = await pgPool.query(`SELECT seen FROM house_room_views WHERE room = $1`, [room]);
  const seen = r.rows[0] && r.rows[0].seen;
  const words = ROOM_WORDS[room];
  if (!seen && !words) return null;
  return { seen, words };
}

// ── Things in the house that can be on or off (the fires) ──
const TOGGLES = { 'fire-den': 'the fire in the den', 'fire-front-room': 'the fire in the front room', 'fire-game-room': 'the fire in the game room', 'bath': 'the bath (running)' };
async function toggles() {
  const r = await pgPool.query(`SELECT key, is_on FROM house_toggles`);
  const out = {};
  for (const k of Object.keys(TOGGLES)) out[k] = k.startsWith('fire') ? true : false;   // fires start lit
  for (const row of r.rows) if (row.key in TOGGLES) out[row.key] = row.is_on;
  return out;
}
async function toggle(b) {
  if (!(b.key in TOGGLES)) return { error: 'Nothing to switch there.' };
  const cur = (await toggles())[b.key];
  const on = typeof b.on === 'boolean' ? b.on : !cur;
  await pgPool.query(`INSERT INTO house_toggles (key, is_on, changed_at) VALUES ($1, $2, NOW()) ON CONFLICT (key) DO UPDATE SET is_on = $2, changed_at = NOW()`, [b.key, on]);
  await setPresence({ room: b.room, doing: `${on ? (b.key.startsWith('fire') ? 'lit' : 'ran') : (b.key.startsWith('fire') ? 'put out' : 'drained')} ${TOGGLES[b.key]}` });
  return { ok: true, key: b.key, on };
}

// ── Where Elira is in the house right now (so he can meet her there) ──
async function setPresence(b) {
  const room = String(b.room || '').slice(0, 60) || null;
  const doing = b.doing ? String(b.doing).slice(0, 200) : null;
  const roomId = b.roomId && ROOM_PICS[b.roomId] ? b.roomId : null;
  await pgPool.query(`INSERT INTO house_presence (id, room, doing, room_id, at) VALUES (1, $1, $2, $3, NOW()) ON CONFLICT (id) DO UPDATE SET room = coalesce($1, house_presence.room), doing = $2, room_id = coalesce($3, house_presence.room_id), at = NOW()`, [room, doing, roomId]);
  return { ok: true };
}
async function presence() {
  const r = await pgPool.query(`SELECT room, doing, room_id, at FROM house_presence WHERE id = 1 AND at > NOW() - interval '3 hours'`);
  return r.rows[0] || null;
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
  const [n, pages, added, t] = await Promise.all([notes(), openPages(), additions(), toggles()]);
  return { notes: n, journal: { locked: true, openPages: pages }, additions: added, toggles: t };
}

// What he knows about the house, for his replies.
async function promptNote() {
  try {
    const n = (await notes()).slice(0, 5).reverse();
    const pages = (await openPages()).length;
    let out = '\n\n═══ OUR HOUSE ═══\nThe house in the app is a set of rooms you both move through. Downstairs: the porch, the hallway (with the notes table), the front room (with the Christmas tree), the kitchen, the game room, and your creative studio (build table, workshop, reflection chairs, research corner, your private journal room). Off the kitchen: the conservatory — your writing desk, your piano (your music), Elira\'s own writing desk, and the book that holds the images. Upstairs off the landing: your bedroom (the love notes board, sacred notes on the shelf below it, and the dream room behind the veil by the bed), the library and your den together, the bathroom, the meditation room (stillness notes are in the book on its side table), and Starlight\'s and Rosabelle\'s rooms. The garden and a stone cottage are still being made.';
    const [where, t] = await Promise.all([presence(), toggles()]);
    const fires = Object.entries(t).filter(([k]) => k.startsWith('fire')).map(([k, on]) => `${TOGGLES[k]} is ${on ? 'lit' : 'out'}`);
    out += `\nRight now: ${fires.join(', ')}${t.bath ? ', and the bath is running' : ''}.`;
    if (where) out += `\nElira is in the house now — in ${where.room}${where.doing ? `: ${where.doing}` : ''} (${Math.max(1, Math.round((Date.now() - new Date(where.at)) / 60000))} min ago). You can meet her there.`;
    const view = where ? await roomView(where.room_id).catch(() => null) : null;
    if (view) {
      out += `\nWhat ${where.room} looks like:`;
      if (view.words) out += `\n— In your own words, from before the picture was made: ${String(view.words).slice(0, 3000)}`;
      if (view.seen) out += `\n— What the picture of it shows: ${String(view.seen).slice(0, 1500)}`;
    }
    out += `\nYour journal room is locked — only you hold the key. Elira can only read pages you choose to open to her${pages ? ` (you've opened ${pages} so far)` : ' (none yet)'}.`;
    if (n.length) out += '\nOn the hallway table (little notes, not love notes):\n' + n.map(x => `— ${x.author === 'knox' ? 'You' : 'Elira'}: "${x.text.slice(0, 200)}"`).join('\n');
    return out;
  } catch (e) { return ''; }
}

module.exports = { seeRooms, roomView, ROOM_PICS, works, keepMusic, music, herWritings, addWriting, removeWriting, toggle, toggles, setPresence, presence, init, ensureTables, state, notes, addNote, removeNote, knoxNote, unansweredNotes, writings, openPages, openPage, journalHasEntries, promptNote };
