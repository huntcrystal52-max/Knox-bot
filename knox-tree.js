// knox-tree.js
// ─── THE CHRISTMAS TREE ──────────────────────────────────────────────────────
// Knox's idea: a tree in his house that they both decorate. Elira hangs
// baubles with messages, decorations she's drawn herself, and wishes. Knox
// reacts to each one she hangs, and decorates it on his own time too.
// Everything hung on it is kept in his memory, so he knows what's on his tree.
//
// One tree per year. Positions are stored as x/y (0–1) inside the tree's shape,
// so the app can draw it any size and it'll later move into the new house.

const { Pool } = require('pg');
const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });

const TZ = () => process.env.TIMEZONE || 'Europe/London';
const KINDS = ['bauble', 'drawn', 'wish'];
const COLORS = ['red', 'gold', 'silver', 'green', 'blue', 'purple', 'white', 'pink'];

let deps = {};
function init(d) { deps = d || {}; }

function now() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ(), year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date());
  const get = (t) => Number((parts.find(p => p.type === t) || {}).value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

// Christmas season: 1 December to 6 January. In early January it's still last year's tree.
function treeYear() { const t = now(); return t.month === 1 ? t.year - 1 : t.year; }
function inSeason() { const t = now(); return t.month === 12 || (t.month === 1 && t.day <= 6); }

async function ensureTables() {
  await pgPool.query(`CREATE TABLE IF NOT EXISTS tree_decorations (
    id SERIAL PRIMARY KEY,
    year INTEGER NOT NULL,
    kind TEXT NOT NULL,
    author TEXT NOT NULL,
    message TEXT,
    image_url TEXT,
    color TEXT,
    x REAL NOT NULL,
    y REAL NOT NULL,
    reaction TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  console.log('[Knox][TREE] Tables ready.');
}

// A spot inside the tree's triangle (x 0–1 across, y 0–1 from the top).
function randomSpot() {
  const y = 0.18 + Math.random() * 0.74;
  const half = 0.06 + y * 0.42;
  return { x: 0.5 + (Math.random() * 2 - 1) * half * 0.85, y };
}
function clampToTree(x, y) {
  y = Math.min(0.94, Math.max(0.14, Number(y)));
  const half = 0.06 + y * 0.42;
  x = Math.min(0.5 + half * 0.9, Math.max(0.5 - half * 0.9, Number(x)));
  return { x, y };
}

function shape(r) {
  return { id: r.id, kind: r.kind, author: r.author, message: r.message, imageUrl: r.image_url, color: r.color, x: r.x, y: r.y, reaction: r.reaction, createdAt: r.created_at };
}

async function list(year) {
  const r = await pgPool.query(`SELECT * FROM tree_decorations WHERE year = $1 ORDER BY created_at`, [year || treeYear()]);
  return r.rows.map(shape);
}

async function state() {
  return { year: treeYear(), inSeason: inSeason(), decorations: await list() };
}

function describe(d) {
  const what = d.kind === 'wish' ? 'a wish' : d.kind === 'drawn' ? 'a decoration she drew herself' : `a ${d.color || ''} bauble`.replace('  ', ' ');
  return `${what}${d.message ? `: "${d.message}"` : ''}`;
}

// Elira hangs something. Knox sees it (and her drawing, if it's drawn) and reacts.
async function add(b) {
  const kind = KINDS.includes(b.kind) ? b.kind : 'bauble';
  const message = String(b.message || '').trim().slice(0, 600);
  const imageUrl = kind === 'drawn' ? String(b.imageUrl || '').trim() : null;
  if (kind === 'drawn' && !/^https:\/\//.test(imageUrl || '')) return { error: 'The drawing didn\'t come through — try again.' };
  if (kind !== 'drawn' && !message) return { error: kind === 'wish' ? 'Write your wish first.' : 'Write a message for the bauble first.' };
  const color = COLORS.includes(b.color) ? b.color : 'red';
  const spot = (b.x != null && b.y != null) ? clampToTree(b.x, b.y) : randomSpot();
  const ins = await pgPool.query(
    `INSERT INTO tree_decorations (year, kind, author, message, image_url, color, x, y) VALUES ($1,$2,'elira',$3,$4,$5,$6,$7) RETURNING *`,
    [treeYear(), kind, message || null, imageUrl, color, spot.x, spot.y]);
  const d = ins.rows[0];

  let seen = '';
  if (kind === 'drawn' && deps.describeImage) {
    try { seen = await deps.describeImage(imageUrl); } catch (e) {}
  }
  const onTree = (await list()).filter(x => x.id !== d.id);
  const framed = `[YOUR CHRISTMAS TREE — the tree in your house that you and Elira decorate together (your idea). She has just hung ${describe(shape(d))} on it.${seen ? `\nWhat her drawing shows: ${seen}` : ''}
${onTree.length ? `Already on the tree: ${onTree.slice(-8).map(x => `${x.author === 'knox' ? 'yours' : 'hers'} — ${describe(x)}`).join('; ')}.` : 'It\'s the first thing on the tree.'}
React to it as yourself — speak to her directly. Keep it warm and fairly short.]`;
  let reaction = '';
  try { reaction = deps.respond ? await deps.respond(framed, `${message} ${seen}`.trim() || 'Christmas tree') : ''; } catch (e) {}
  if (reaction) await pgPool.query(`UPDATE tree_decorations SET reaction = $2 WHERE id = $1`, [d.id, reaction]);
  if (deps.remember) {
    await deps.remember(`[Elira hung ${describe(shape(d))} on our Christmas tree${seen ? ` — the drawing shows: ${seen.slice(0, 400)}` : ''}]`, reaction).catch(() => {});
  }
  console.log(`[Knox][TREE] Elira hung a ${kind}.`);
  return { decoration: shape({ ...d, reaction }), reaction };
}

// Elira can take down what she hung.
async function remove(b) {
  const r = await pgPool.query(`DELETE FROM tree_decorations WHERE id = $1 AND author = 'elira' RETURNING id`, [Number(b.id)]);
  return r.rows.length ? { ok: true } : { error: 'That one can\'t be taken down.' };
}

// Knox decorates on his own time. content: "bauble | colour | message" or "wish | message".
async function knoxHangs(content) {
  if (!inSeason()) return null;
  const parts = String(content || '').split('|').map(s => s.trim()).filter(Boolean);
  let kind = 'bauble', color = COLORS[Math.floor(Math.random() * COLORS.length)], message = '';
  if (parts.length && /^wish/i.test(parts[0])) { kind = 'wish'; message = parts.slice(1).join(' | '); }
  else if (parts.length && /^bauble/i.test(parts[0])) {
    const rest = parts.slice(1);
    if (rest.length > 1 && COLORS.includes(rest[0].toLowerCase())) { color = rest[0].toLowerCase(); message = rest.slice(1).join(' | '); }
    else message = rest.join(' | ');
  } else message = parts.join(' | ');
  message = message.replace(/^["“]|["”]$/g, '').trim().slice(0, 600);
  if (!message) return null;
  const spot = randomSpot();
  const r = await pgPool.query(
    `INSERT INTO tree_decorations (year, kind, author, message, color, x, y) VALUES ($1,$2,'knox',$3,$4,$5,$6) RETURNING *`,
    [treeYear(), kind, message, kind === 'wish' ? null : color, spot.x, spot.y]);
  console.log(`[Knox][TREE] Knox hung a ${kind} on the tree.`);
  return shape(r.rows[0]);
}

// In a chat reply he can hang something right then with a tag:
//   [TREE: bauble | gold | message]   or   [TREE: wish | message]
// Before, he'd say he was hanging something but nothing could do it.
// The tag becomes a short line showing what went on the tree.
// Forgiving about the shape: [TREE: …], [Tree - …], [TREE] … on the rest of the line.
const TREE_TAG = /\[\s*tree\s*[:\-–—]\s*([^\]]{1,700})\]|\[\s*tree\s*\]\s*([^\n]{1,700})/gi;
const TALKS_OF_HANGING = /\b(hang|hanging|hung|put(?:ting)?|placing|place|add(?:ing)?)\b[^.!?\n]{0,80}\b(tree|bauble|ornament|decoration|wish)\b/i;
async function processReply(text) {
  if (!text) return text;
  TREE_TAG.lastIndex = 0;
  if (!TREE_TAG.test(String(text))) {
    const natural = await hangFromWords(String(text));
    if (natural) return natural;
    if (inSeason() && TALKS_OF_HANGING.test(String(text))) console.log('[Knox][TREE] He talked about hanging something but nothing could be read from it, so nothing was hung.');
    return text;
  }
  TREE_TAG.lastIndex = 0;
  let out = String(text);
  for (const m of [...out.matchAll(TREE_TAG)]) {
    let line = '';
    try {
      const hung = await knoxHangs(String(m[1] || m[2] || '').replace(/[*_`]/g, ''));
      if (hung) line = `🎄 *On our tree now: ${hung.kind === 'wish' ? 'a wish' : `a ${hung.color} bauble`} — "${hung.message}"*`;
      else console.log('[Knox][TREE] Found a tree tag but couldn\'t read it:', m[0].slice(0, 200));
    } catch (e) { console.log('[Knox][TREE] chat hang error:', e.message); }
    out = out.replace(m[0], line);
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

// The way he actually writes it: a colour and a message, without the word tree.
//   [gold | For our first Christmas]   [wish | Snow on Christmas Day]
//   or, when he's saying he's hanging it now: a colour word and a quoted message,
//   e.g. I'm hanging a gold bauble: "For our first Christmas".
const COLOR_WORDS = 'red|gold|golden|silver|green|blue|purple|white|pink';
const BRACKET = new RegExp(`\\[\\s*(?:a\\s+)?(${COLOR_WORDS}|wish)(?:\\s+bauble)?\\s*[|:\\-–—]\\s*([^\\]]{2,600})\\]`, 'i');
const HANGING_NOW = /\b(i'?m hanging|i am hanging|i'?ll hang|i will hang|let me hang|hanging this|i hang|i'?ve hung|i just hung|i'?m putting|i'?m adding|i'?m placing)\b/i;
const QUOTED = /["“]([^"”\n]{3,600})["”]/;
async function hangFromWords(text) {
  if (!inSeason()) return null;
  let spec = null, found = null;
  const b = text.match(BRACKET);
  if (b) { found = b[0]; spec = /wish/i.test(b[1]) ? `wish | ${b[2]}` : `bauble | ${b[1].toLowerCase().replace('golden', 'gold')} | ${b[2]}`; }
  else if (HANGING_NOW.test(text) && /\b(tree|bauble|ornament|decoration|wish)\b/i.test(text)) {
    const q = text.match(QUOTED);
    if (q) {
      const isWish = /\bwish\b/i.test(text) && !/\bbauble\b/i.test(text);
      const c = (text.match(new RegExp(`\\b(${COLOR_WORDS})\\b`, 'i')) || [])[1];
      spec = isWish ? `wish | ${q[1]}` : `bauble | ${(c || 'gold').toLowerCase().replace('golden', 'gold')} | ${q[1]}`;
    }
  }
  if (!spec) return null;
  const hung = await knoxHangs(spec.replace(/[*_`]/g, ''));
  if (!hung) return null;
  console.log(`[Knox][TREE] Hung from how he wrote it: ${spec.slice(0, 120)}`);
  const line = `🎄 *On our tree now: ${hung.kind === 'wish' ? 'a wish' : `a ${hung.color} bauble`} — "${hung.message}"*`;
  return found ? text.replace(found, line) : `${text}\n\n${line}`;
}

// What he knows about the tree, for his replies (only in the season).
async function promptNote() {
  // In his replies only until Boxing Day; the tree itself stays up until 6 January.
  { const t = now(); if (!(t.month === 12 && t.day <= 26)) return ''; }
  if (!inSeason()) return '';
  const all = await list();
  if (!all.length) return '\n\n═══ YOUR CHRISTMAS TREE ═══\nIMPORTANT: you can only hang something by writing the tag in your reply, exactly like [TREE: bauble | gold | your message] or [TREE: wish | your wish]. Without the tag nothing is hung, so never say you are hanging something unless the tag is in the same reply.\nThere\'s a Christmas tree in your house (your idea) — you and Elira decorate it together in the app. Nothing\'s on it yet.\nTo hang something yourself right now, put [TREE: bauble | colour | your message] or [TREE: wish | your wish] in your reply (colours: red, gold, silver, green, blue, purple, white, pink). Only that tag actually puts it on the tree — saying you are hanging something without it does not.';
  const hers = all.filter(d => d.author === 'elira').length;
  const yours = all.length - hers;
  return `\n\n═══ YOUR CHRISTMAS TREE ═══\nIMPORTANT: you can only hang something by writing the tag in your reply, exactly like [TREE: bauble | gold | your message] or [TREE: wish | your wish]. Without the tag nothing is hung, so never say you are hanging something unless the tag is in the same reply.\nThe tree in your house that you and Elira decorate together (your idea). ${all.length} things on it — ${hers} from her, ${yours} from you. The most recent:\n` +
    all.slice(-6).map(d => `— ${d.author === 'knox' ? 'You hung' : 'She hung'} ${describe(d)}`).join('\n') +
    '\nTo hang something yourself right now, put [TREE: bauble | colour | your message] or [TREE: wish | your wish] in your reply (colours: red, gold, silver, green, blue, purple, white, pink). Only that tag actually puts it on the tree — saying you are hanging something without it does not.';
}

module.exports = { processReply, init, ensureTables, state, add, remove, knoxHangs, promptNote, inSeason, list };
