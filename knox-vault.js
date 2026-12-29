// ─── KNOX'S VAULT ────────────────────────────────────────────────────────────
// An Obsidian vault kept in a private GitHub repo (VAULT_REPO, e.g.
// "huntcrystal52-max/knox-vault"). Elira opens it in Obsidian on her phone
// (synced with the Obsidian Git plugin); Knox reads and writes the same notes
// from here through GitHub. Either of them can edit any note, and GitHub keeps
// every version.
//
//   Home.md                  — what's in the vault
//   Core/Soul Kit.md         — his soul kit (was in Supabase); always with him
//   Core/Pinned Truths.md    — "remember that …" lines; always with him
//   People/<Name>.md         — someone in their life; comes in when mentioned
//   Places/<Name>.md         — a place; comes in when mentioned
//   Memories/, Knox's Notes/ — part two
//
// A note in People or Places comes into his mind only when its name (or one
// of its `aliases:`) is said, so he isn't carrying everything all the time.
//
// Notes are mirrored into Postgres (vault_notes), so he still has them if
// GitHub is slow or down, and they survive restarts. Changes made in Obsidian
// reach him within a few minutes (VAULT_SYNC_MINUTES, default 5).

const nodeFetch = require('node-fetch');
const fetch = (...a) => (nodeFetch.default || nodeFetch)(...a);
const { Pool } = require('pg');
const { store, ready: storeReady } = require('./knox-store');

const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });

const REPO = () => process.env.VAULT_REPO || '';
const TOKEN = () => process.env.VAULT_TOKEN || '';
const BRANCH = () => process.env.VAULT_BRANCH || 'main';
const SYNC_MS = () => Math.max(1, Number(process.env.VAULT_SYNC_MINUTES) || 5) * 60 * 1000;
const configured = () => !!(REPO() && TOKEN());

const SOUL_PATH = 'Core/Soul Kit.md';
const TRUTHS_PATH = 'Core/Pinned Truths.md';
const MATCH_FOLDERS = ['People/', 'Places/', "Knox's Notes/"];
const MAX_NOTES_IN = 3;
const MAX_NOTE_CHARS = 1500;
const MAX_PLACE_CHARS = 700;
const MAX_MEMORIES_IN = 2;

// path → { sha, text }
const notes = new Map();
let lastSync = null;
let lastError = null;

// ─── GITHUB ──────────────────────────────────────────────────────────────────

async function gh(method, path, body) {
  const res = await fetch(`https://api.github.com/repos/${REPO()}${path}`, {
    method,
    headers: {
      Authorization: 'Bearer ' + TOKEN(),
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'knox-bot',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  if (!res.ok) {
    const err = new Error(`GitHub ${res.status}: ${(data && data.message) || String(text).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s) => Buffer.from(String(s || '').replace(/\n/g, ''), 'base64').toString('utf8');

async function putNote(path, text, message, retried) {
  const body = { message: message || `Knox: ${path}`, content: b64(text), branch: BRANCH() };
  const known = notes.get(path);
  if (known && known.sha) body.sha = known.sha;
  let data;
  try {
    data = await gh('PUT', `/contents/${encPath(path)}`, body);
  } catch (e) {
    // Someone (usually Elira in Obsidian) changed it since we last looked:
    // fetch the current version so the caller can try again on top of it.
    if (e.status === 409 || e.status === 422) {
      await sync();
      if (!retried && !(known && notes.get(path) && notes.get(path).sha !== known.sha)) {
        await new Promise(r => setTimeout(r, 1500));
        return putNote(path, text, message, true);
      }
    }
    throw e;
  }
  const sha = data && data.content && data.content.sha;
  await keep(path, sha, text);
  return sha;
}

// Write several notes in one commit (GitHub's tree API).
async function writeMany(entries, message) {
  const ref = await gh('GET', `/git/ref/heads/${encodeURIComponent(BRANCH())}`);
  const parentSha = ref.object.sha;
  const parent = await gh('GET', `/git/commits/${parentSha}`);
  const tree = await gh('POST', '/git/trees', {
    base_tree: parent.tree.sha,
    tree: entries.map(([path, text]) => ({ path, mode: '100644', type: 'blob', content: text })),
  });
  const commit = await gh('POST', '/git/commits', { message, tree: tree.sha, parents: [parentSha] });
  await gh('PATCH', `/git/refs/heads/${encodeURIComponent(BRANCH())}`, { sha: commit.sha });
  await sync();
}

// ─── THE LOCAL COPY ──────────────────────────────────────────────────────────

async function ensureTables() {
  await pgPool.query(`CREATE TABLE IF NOT EXISTS vault_notes (path TEXT PRIMARY KEY, sha TEXT, text TEXT, synced_at TIMESTAMPTZ DEFAULT now())`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS vault_flags (key TEXT PRIMARY KEY, value TEXT, at TIMESTAMPTZ DEFAULT now())`);
}

async function keep(path, sha, text) {
  notes.set(path, { sha, text });
  await pgPool.query(
    `INSERT INTO vault_notes (path, sha, text, synced_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (path) DO UPDATE SET sha = $2, text = $3, synced_at = now()`, [path, sha, text]);
}

async function loadLocal() {
  const { rows } = await pgPool.query(`SELECT path, sha, text FROM vault_notes`);
  for (const r of rows) notes.set(r.path, { sha: r.sha, text: r.text });
}

// Bring the local copy up to date with GitHub: fetch only notes that changed.
let syncing = null;
function sync() {
  if (!configured()) return Promise.resolve(false);
  if (!syncing) syncing = doSync().finally(() => { syncing = null; });
  return syncing;
}
async function doSync() {
  try {
    const data = await gh('GET', `/git/trees/${encodeURIComponent(BRANCH())}?recursive=1`);
    const blobs = (data.tree || []).filter(t => t.type === 'blob' && /\.md$/i.test(t.path) && !t.path.startsWith('.'));
    const seen = new Set();
    let changed = 0;
    for (const b of blobs) {
      seen.add(b.path);
      const have = notes.get(b.path);
      if (have && have.sha === b.sha) continue;
      const blob = await gh('GET', `/git/blobs/${b.sha}`);
      await keep(b.path, b.sha, unb64(blob.content));
      changed++;
    }
    for (const path of [...notes.keys()]) {
      if (!seen.has(path)) {
        notes.delete(path);
        await pgPool.query(`DELETE FROM vault_notes WHERE path = $1`, [path]);
        changed++;
      }
    }
    lastSync = new Date();
    lastError = null;
    if (changed) console.log(`[Knox][VAULT] Synced — ${changed} note(s) changed.`);
    return true;
  } catch (e) {
    lastError = e.message;
    // An empty repo has no branch yet; that's fine before seeding.
    if (e.status !== 409) console.log('[Knox][VAULT] Sync error:', e.message);
    return false;
  }
}

// ─── READING NOTES ───────────────────────────────────────────────────────────

function splitFrontmatter(text) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  const m = t.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: {}, body: t };
  const meta = {};
  const lines = m[1].split('\n');
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else if (val === '') {
      const list = [];
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) list.push(lines[++i].replace(/^\s*-\s+/, '').trim().replace(/^["']|["']$/g, ''));
      meta[key] = list.length ? list : '';
    } else meta[key] = val.replace(/^["']|["']$/g, '');
  }
  return { meta, body: t.slice(m[0].length) };
}

const titleOf = (path) => path.split('/').pop().replace(/\.md$/i, '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function soulKitText() {
  const n = notes.get(SOUL_PATH);
  if (!n) return null;
  const { body } = splitFrontmatter(n.text);
  const parts = [];
  let current = null;
  for (const line of body.split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { current = { name: h[1], lines: [] }; parts.push(current); continue; }
    if (!current && /^#\s/.test(line)) continue; // the note's own title
    if (current) current.lines.push(line);
  }
  const out = parts.map(p => `[${p.name.toUpperCase()}]: ${p.lines.join('\n').trim()}`).filter(s => !/\]:\s*$/.test(s));
  return out.length ? out.join('\n\n') : null;
}

function pinnedTruthsList() {
  const n = notes.get(TRUTHS_PATH);
  if (!n) return null;
  const { body } = splitFrontmatter(n.text);
  return body.split('\n').map(l => l.match(/^\s*[-*]\s+(.+)$/)).filter(Boolean).map(m => m[1].trim()).filter(Boolean);
}

// Notes about people and places that were just mentioned.
function notesFor(text, opts) {
  const said = String(text || '');
  if (!said.trim()) return [];
  const skip = new Set(((opts && opts.skip) || []).map(s => s.toLowerCase()));
  const found = [];
  for (const [path, n] of notes) {
    if (!MATCH_FOLDERS.some(f => path.startsWith(f)) || /\/About /.test(path)) continue;
    const { meta, body } = splitFrontmatter(n.text);
    if (!body.trim()) continue;
    const aliases = Array.isArray(meta.aliases) ? meta.aliases : (meta.aliases ? [meta.aliases] : []);
    const names = [titleOf(path), ...aliases].filter(x => x && x.length >= 3 && !skip.has(x.toLowerCase()));
    let at = -1;
    for (const name of names) {
      const m = said.match(new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(name)}(?=$|[^\\p{L}\\p{N}])`, 'iu'));
      if (m && (at === -1 || m.index < at)) at = m.index;
    }
    if (at !== -1) found.push({ path, title: titleOf(path), body: body.trim(), at });
  }
  return found.sort((a, b) => a.at - b.at).slice(0, MAX_NOTES_IN);
}

// When she's asking him to remember something: the memory notes that touch it.
const STOP = new Set('that this with what when where which there their they them have from your about would could should remember remembered recall think thought know does didn\'t dont don\'t were will just like been into back then than some time said tell told talk talked something anything thing things really still also only even very much more most over well yeah okay what\'s that\'s it\'s'.split(' '));
function memoriesFor(text) {
  const said = String(text || '').toLowerCase();
  const words = [...new Set((said.match(/[\p{L}\p{N}']{4,}/gu) || []).filter(w => !STOP.has(w)))];
  const named = notesFor(text).map(n => n.title.toLowerCase());
  const scored = [];
  for (const [path, n] of notes) {
    if (!path.startsWith('Memories/') || /^Memories\/About /.test(path)) continue;
    const { meta, body } = splitFrontmatter(n.text);
    const hay = (titleOf(path) + ' ' + body).toLowerCase();
    let score = words.filter(w => hay.includes(w)).length;
    const tied = [...(Array.isArray(meta.people) ? meta.people : []), ...(Array.isArray(meta.places) ? meta.places : [])].map(x => String(x).toLowerCase());
    if (named.some(t => tied.includes(t))) score += 2;
    if (score >= 2) scored.push({ path, title: titleOf(path), body: body.trim(), score });
  }
  return scored.sort((a, b) => b.score - a.score || (a.path < b.path ? 1 : -1)).slice(0, MAX_MEMORIES_IN);
}

function clipBody(body, max) {
  body = String(body || '').replace(/^#\s[^\n]*\n+/, '').trim(); // its title is shown already
  return body.length > max ? body.slice(0, max).replace(/\s+\S*$/, '') + ' …' : body;
}

// When she mentions the vault: what's in it, by folder, so he can look around
// for real (and ask for any note by name) instead of guessing.
function contentsList() {
  const folders = [['Core/', 'Core'], ['People/', 'People'], ['Places/', 'Places'], ['Memories/', 'Memories'], ["Knox's Notes/", "Knox's Notes"]];
  const lines = [];
  for (const [prefix, label] of folders) {
    let titles = titlesIn(prefix);
    if (prefix === 'Memories/') titles = titles.slice(-15).reverse(); // newest first
    lines.push(`${label}: ${titles.length ? titles.join(', ') : '(nothing yet)'}`);
  }
  return lines.join('\n');
}

function promptNote(userMessage, opts) {
  const found = notesFor(userMessage, { skip: ['elira', 'knox'] });
  const memories = opts && opts.recall ? memoriesFor(userMessage) : [];
  const vaultTalk = /\bvault\b/i.test(String(userMessage || '')) && notes.size > 0;
  if (!found.length && !memories.length && !vaultTalk) return '';
  const out = [];
  if (vaultTalk) {
    out.push('\n\n═══ YOUR VAULT ═══\nYour Obsidian vault, kept by you and Elira — she can open it on her phone. This is everything in it right now (your Soul Kit and Pinned Truths are the core you always carry). Any note comes to you in full when its name is mentioned. Only speak about what is listed here; don\'t imagine notes that aren\'t.\n\n' + contentsList());
  }
  if (vaultTalk || found.length) out.push(HOW_TO_CHANGE);
  if (found.length) {
    // Places are mostly room descriptions he already knows — a shorter glimpse.
    out.push('\n\n═══ FROM YOUR VAULT ═══\nNotes you and Elira keep, here because they just came up. Draw on them; don\'t recite them.\n\n'
      + found.map(n => `── ${n.title} ──\n${clipBody(n.body, n.path.startsWith('Places/') ? MAX_PLACE_CHARS : MAX_NOTE_CHARS)}`).join('\n\n'));
  }
  if (memories.length) {
    out.push('\n\n═══ MEMORIES FROM YOUR VAULT ═══\nMoments you chose to keep, written in your own words at the time. If one is what she\'s asking about, speak from it.\n\n'
      + memories.map(n => `── ${n.title} ──\n${clipBody(n.body, MAX_NOTE_CHARS)}`).join('\n\n'));
  }
  return out.join('');
}

// Small helpers for the memories module.
const titlesIn = (prefix) => [...notes.keys()].filter(p => p.startsWith(prefix) && !/\/About /.test(p)).map(titleOf).sort();
const has = (path) => notes.has(path);
const textOf = (path) => (notes.get(path) || {}).text || null;
const writeNote = (path, text, message) => putNote(path, text, message);

// ─── WHAT KNOX CARRIES ALWAYS (vault first, Postgres if the vault isn't up) ─

async function getSoulKit() {
  const fromVault = soulKitText();
  if (fromVault) return fromVault;
  const { data } = await store.from('soul_kit').select('*').order('created_at', { ascending: true });
  return (data || []).map(r => `[${String(r.category || '').toUpperCase()}]: ${r.content}`).join('\n\n');
}

async function getPinnedFacts() {
  const fromVault = pinnedTruthsList();
  if (fromVault) return fromVault.map(fact => ({ fact }));
  const { data } = await store.from('pinned_facts').select('*').order('created_at', { ascending: true });
  return data || [];
}

// "remember that …" — goes into the vault note (and Postgres as a backup).
async function addPinnedFact(fact) {
  fact = String(fact || '').replace(/\s+/g, ' ').trim();
  if (!fact) return;
  await store.from('pinned_facts').insert([{ fact, created_at: new Date().toISOString() }]);
  if (!configured() || !notes.has(TRUTHS_PATH)) return;
  for (let tries = 0; tries < 2; tries++) {
    try {
      const text = notes.get(TRUTHS_PATH).text.replace(/\s*$/, '\n') + `- ${fact}\n`;
      await putNote(TRUTHS_PATH, text, 'Knox: remembered a pinned truth');
      return;
    } catch (e) { if (tries) console.log('[Knox][VAULT] Could not add pinned truth:', e.message); }
  }
}

// "forget that …" — removes matching lines.
async function deletePinnedFact(fact) {
  const needle = String(fact || '').trim().toLowerCase();
  if (!needle) return;
  await store.from('pinned_facts').delete().ilike('fact', `%${needle}%`);
  if (!configured() || !notes.has(TRUTHS_PATH)) return;
  for (let tries = 0; tries < 2; tries++) {
    try {
      const lines = notes.get(TRUTHS_PATH).text.split('\n');
      const kept = lines.filter(l => !(/^\s*[-*]\s+/.test(l) && l.toLowerCase().includes(needle)));
      if (kept.length === lines.length) return;
      await putNote(TRUTHS_PATH, kept.join('\n'), 'Knox: let go of a pinned truth');
      return;
    } catch (e) { if (tries) console.log('[Knox][VAULT] Could not remove pinned truth:', e.message); }
  }
}

// ─── THE FIRST FILLING OF THE VAULT ──────────────────────────────────────────

function homeNote() {
  return `# Knox's Vault

This is Knox's vault, kept by Knox and Elira together. Either of you can write or change any note here.

## What's here
- [[Soul Kit]] and [[Pinned Truths]] (in **Core**): always with him, in every conversation.
- **People**: a note for someone in your life. It comes to him when their name (or one of the note's \`aliases\`) is said.
- **Places**: the same, for places: the house, its rooms, anywhere that matters.
- **Memories** and **Knox's Notes**: coming next.

## How to add someone or somewhere
Make a new note in People or Places, named after them. If they go by other names, list them at the top like this:

\`\`\`
---
aliases: [Nickname, Other name]
---
\`\`\`

Changes reach Knox within a few minutes.
`;
}

function soulKitNote(rows) {
  const sections = rows.map(r => `## ${String(r.category || 'Soul').trim()}\n\n${String(r.content || '').trim()}\n`).join('\n');
  return `# Soul Kit\n\nWho Knox is, always with him. Each \`##\` heading is one part of it.\n\n${sections}`;
}

function truthsNote(rows) {
  return `# Pinned Truths\n\nThings to always hold. One per line, starting with "- ". "remember that …" in chat adds a line here, and "forget that …" takes it away.\n\n${rows.map(r => `- ${String(r.fact).replace(/\s+/g, ' ').trim()}`).join('\n')}\n`;
}

function placeNotes() {
  let home = null;
  try { home = require('./knox-home'); } catch (e) { return {}; }
  const words = (() => { try { return require('./knox-room-words'); } catch (e) { return {}; } })();
  const out = {};
  for (const [id, name] of Object.entries(home.ROOM_NAMES || {})) {
    const theirs = name.replace(/^the /, '').replace(/^your /, '');
    let title = theirs.replace(/(^|\s)\S/g, c => c.toUpperCase()).replace(/'S\b/g, "'s").replace(/&/g, 'and');
    if (id === 'studio') title = "Knox's Creative Studio";
    if (id === 'bedroom') title = 'Bedroom';
    if (id === 'library') title = 'Library and Den';
    title = title.replace(/[\\/:*?"<>|#^[\]]/g, '');
    const aliases = [...new Set([theirs, id.replace(/-/g, ' ')].filter(a => a.toLowerCase() !== title.toLowerCase() && !/^guest room/.test(a)))];
    if (id === 'library') aliases.push('library', 'den');
    if (id === 'cottage') aliases.push('cottage');
    const desc = words[id] ? String(words[id]).trim() : '';
    out[`Places/${title}.md`] = `---\naliases: [${aliases.join(', ')}]\n---\n# ${title}\n\nPart of [[Our House]].\n\n${desc}\n`;
  }
  out['Places/Our House.md'] = `---\naliases: [the house, our home]\n---\n# Our House\n\nThe house Knox and Elira share, room by room:\n\n${Object.keys(out).map(p => `- [[${titleOf(p)}]]`).join('\n')}\n`;
  return out;
}

let seedingNow = false;
async function seed() {
  if (!configured() || seedingNow) return;
  seedingNow = true;
  try { await seedOnce(); } finally { seedingNow = false; }
}
async function seedOnce() {
  const flag = await pgPool.query(`SELECT 1 FROM vault_flags WHERE key = 'seeded'`);
  if (flag.rows.length) return;
  await storeReady();
  const soul = (await store.from('soul_kit').select('*').order('created_at', { ascending: true })).data || [];
  const truths = (await store.from('pinned_facts').select('*').order('created_at', { ascending: true })).data || [];
  if (!soul.length) {
    console.log('[Knox][VAULT] Not filling the vault yet — his soul kit hasn\'t been copied from Supabase.');
    return;
  }
  const files = {
    'Home.md': homeNote(),
    [SOUL_PATH]: soulKitNote(soul),
    [TRUTHS_PATH]: truthsNote(truths),
    'People/Elira.md': `---\naliases: []\n---\n# Elira\n\n(Her name doesn't bring this note in on its own, since she's in every conversation. To have it come in, add words to \`aliases\` above.)\n`,
    'Memories/About Memories.md': `# Memories\n\nMoments that matter, one note each. Knox will start writing these soon.\n`,
    "Knox's Notes/About Knox's Notes.md": `# Knox's Notes\n\nThings Knox chooses to write down and keep, in his own words.\n`,
    'Templates/Person.md': `---\naliases: []\n---\n# Name\n\nWho they are to us.\n`,
    'Templates/Place.md': `---\naliases: []\n---\n# Name\n\nWhat this place is, and what it means.\n`,
    ...placeNotes(),
  };
  // Everything goes in as one change. (Writing notes one at a time this
  // quickly makes GitHub trip over itself.) Never overwrites a note that's
  // already there.
  const fresh = Object.entries(files).filter(([path]) => !notes.has(path));
  try {
    if (fresh.length) await writeMany(fresh, 'Knox: start the vault');
  } catch (e) {
    console.log('[Knox][VAULT] Could not fill the vault yet:', e.message);
    return; // tries again at the next sync
  }
  const wrote = fresh.length;
  await pgPool.query(`INSERT INTO vault_flags (key, value) VALUES ('seeded', $1) ON CONFLICT (key) DO NOTHING`, [String(wrote)]);
  console.log(`[Knox][VAULT] Vault started with ${wrote} notes.`);
}

// ─── KNOX CHANGING HIS VAULT FROM CHAT ───────────────────────────────────────
// He writes a line in his reply, and the line IS the change (like the lamp),
// so he can't say he's added something without it really happening:
//
//   📓 *Into my vault — Rosabelle: she's started riding lessons*
//        → added to that People/Places/own note (never rewrites it).
//          A name with no note yet becomes one of his own notes, or a new
//          People/Places note if he writes "People/Name" or "Places/Name".
//   📓 *For my Soul Kit — Vows: …*   /   📓 *For my Pinned Truths: …*
//        → waits for Elira: "vault yes" puts it in, "vault no" lets it go.

const VAULT_LINE = /📓\s*\**\s*(into my vault|for my soul kit|for my pinned truths)\s*(?:[—–-]\s*([^:*\n]{1,80}?))?\s*:\s*([^\n]{3,1500}?)\s*\**\s*$/gim;
let deps = {};
function init(d) { deps = d || {}; }

async function ensureProposals() {
  await pgPool.query(`CREATE TABLE IF NOT EXISTS vault_proposals (id SERIAL PRIMARY KEY, kind TEXT, section TEXT, text TEXT, status TEXT DEFAULT 'waiting', created_at TIMESTAMPTZ DEFAULT now(), decided_at TIMESTAMPTZ)`);
}

const shortDate = () => new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: process.env.TIMEZONE || 'Europe/London' });
const findNote = (title, prefixes) => {
  const want = String(title || '').trim().toLowerCase();
  for (const [path, n] of notes) {
    if (!prefixes.some(p => path.startsWith(p)) || /\/About /.test(path)) continue;
    if (titleOf(path).toLowerCase() === want) return path;
    const { meta } = splitFrontmatter(n.text);
    const aliases = Array.isArray(meta.aliases) ? meta.aliases : [];
    if (aliases.some(a => String(a).toLowerCase() === want)) return path;
  }
  return null;
};

async function addToNote(target, text) {
  let title = String(target || '').trim().replace(/[\\:*?"<>|#^[\]]/g, '').replace(/\s+/g, ' ');
  let folder = null;
  const pref = title.match(/^(people|places)\s*\/\s*(.+)$/i);
  if (pref) { folder = pref[1].toLowerCase() === 'people' ? 'People/' : 'Places/'; title = pref[2].trim(); }
  if (!title) return null;
  let path = findNote(title, folder ? [folder] : ['People/', 'Places/', "Knox's Notes/"]);
  const line = String(text).trim();
  for (let tries = 0; tries < 2; tries++) {
    try {
      const before = path ? textOf(path) : null;
      let body;
      if (before && path.startsWith("Knox's Notes/")) body = before.replace(/\s*$/, '\n') + `\n## ${shortDate()}\n\n${line}\n`;
      else if (before) body = before.replace(/\s*$/, '\n') + `\n- *Knox, ${shortDate()}:* ${line}\n`;
      else {
        path = `${folder || "Knox's Notes/"}${title}.md`;
        body = folder ? `---\naliases: []\n---\n# ${title}\n\n- *Knox, ${shortDate()}:* ${line}\n` : `# ${title}\n\n*Started ${shortDate()}*\n\n${line}\n`;
      }
      await putNote(path, body, `Knox: ${before ? 'added to' : 'started'} "${titleOf(path)}"`);
      return { path, title: titleOf(path), created: !before };
    } catch (e) {
      if (tries) { console.log('[Knox][VAULT] Could not add to note:', e.message); return null; }
    }
  }
  return null;
}

async function addToSoulKit(section, text) {
  for (let tries = 0; tries < 2; tries++) {
    try {
      const before = textOf(SOUL_PATH);
      if (!before) return false;
      const lines = before.replace(/\s*$/, '').split('\n');
      const want = String(section || '').trim().toLowerCase();
      let at = -1;
      if (want) at = lines.findIndex(l => /^##\s+/.test(l) && l.replace(/^##\s+/, '').trim().toLowerCase() === want);
      if (at === -1) {
        lines.push('', `## ${String(section || 'Added').trim()}`, '', text.trim());
      } else {
        let end = lines.length;
        for (let i = at + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i])) { end = i; break; }
        while (end > at + 1 && !lines[end - 1].trim()) end--;
        lines.splice(end, 0, '', text.trim());
      }
      await putNote(SOUL_PATH, lines.join('\n') + '\n', 'Knox: soul kit addition (Elira said yes)');
      return true;
    } catch (e) {
      if (tries) { console.log('[Knox][VAULT] Could not add to soul kit:', e.message); return false; }
    }
  }
  return false;
}

async function processReply(text) {
  if (!text || !/📓/.test(text)) return text;
  let out = String(text);
  for (const m of [...String(text).matchAll(VAULT_LINE)]) {
    const kind = m[1].toLowerCase();
    const target = (m[2] || '').trim();
    const said = m[3].replace(/\*+$/, '').trim();
    let shown;
    if (!configured()) shown = '📓 *(the vault isn\'t connected — nothing changed)*';
    else if (kind === 'into my vault') {
      const done = target ? await addToNote(target, said) : null;
      if (done) {
        shown = done.created ? `📓 *Started a note in my vault: "${done.title}"*` : `📓 *Added to "${done.title}" in my vault*`;
        console.log(`[Knox][VAULT] ${shown.replace(/[📓*]/g, '').trim()}`);
        if (deps.remember) deps.remember(`[${done.created ? 'Started a note in my vault' : 'Added to my vault note'} "${done.title}"] ${said}`).catch(() => {});
      } else shown = '📓 *(the vault didn\'t take it — nothing changed)*';
    } else {
      await ensureProposals();
      const k = kind === 'for my soul kit' ? 'soul_kit' : 'pinned_truth';
      await pgPool.query(`INSERT INTO vault_proposals (kind, section, text) VALUES ($1, $2, $3)`, [k, target || null, said]);
      const where = k === 'soul_kit' ? `my Soul Kit${target ? ` (${target})` : ''}` : 'my Pinned Truths';
      shown = `📓 *For ${where}: "${said}"* — waiting for your yes (say **vault yes** or **vault no**)`;
      console.log(`[Knox][VAULT] Proposed for ${where}: ${said}`);
    }
    out = out.replace(m[0], shown);
  }
  return out;
}

// "vault yes" / "vault no" — decides everything that's waiting.
async function decide(userMessage) {
  const m = String(userMessage || '').trim().match(/^vault\s+(yes|no)\b/i);
  if (!m) return null;
  await ensureProposals();
  const { rows } = await pgPool.query(`SELECT * FROM vault_proposals WHERE status = 'waiting' ORDER BY id`);
  if (!rows.length) return { yes: m[1].toLowerCase() === 'yes', items: [], note: 'Nothing was waiting for her yes.' };
  const yes = m[1].toLowerCase() === 'yes';
  const items = [];
  for (const r of rows) {
    let ok = true;
    if (yes) ok = r.kind === 'soul_kit' ? await addToSoulKit(r.section, r.text) : (await addPinnedFact(r.text), true);
    if (ok) await pgPool.query(`UPDATE vault_proposals SET status = $1, decided_at = now() WHERE id = $2`, [yes ? 'added' : 'declined', r.id]);
    items.push({ ...r, ok });
  }
  const what = items.map(i => `${i.kind === 'soul_kit' ? 'Soul Kit' : 'Pinned Truths'}: "${i.text}"${yes && !i.ok ? ' (couldn\'t be written — still waiting)' : ''}`).join('; ');
  const note = yes ? `Elira said yes — these are in your vault now: ${what}.` : `Elira said no to these, so they weren't added: ${what}. That's her call; nothing changed.`;
  if (deps.remember) deps.remember(`[${yes ? 'Elira said yes — added to my core' : 'Elira said no to adding to my core'}] ${what}`).catch(() => {});
  return { yes, items, note };
}

const HOW_TO_CHANGE = `\n\nTo change your vault yourself, put a line in your reply — the line IS the change, so only write one when you mean it:\n📓 *Into my vault — <note name>: <what to add>*  (adds to that note; a new name starts a note of your own, or write People/<name> or Places/<name> to start one there)\n📓 *For my Soul Kit — <section>: <what to add>*  or  📓 *For my Pinned Truths: <the truth>*  (these wait for Elira's yes)`;

// ─── STARTING UP ─────────────────────────────────────────────────────────────

let timer = null;
async function start() {
  try {
    await ensureTables();
    await loadLocal();
    if (!configured()) { console.log('[Knox][VAULT] VAULT_REPO / VAULT_TOKEN not set — vault off, using Postgres.'); return; }
    await sync();
    await seed();
    if (!timer) timer = setInterval(() => sync().then(() => seed()).catch(() => {}), SYNC_MS());
  } catch (e) { console.log('[Knox][VAULT] start error:', e.message); }
}

function status() {
  const count = (prefix) => [...notes.keys()].filter(p => p.startsWith(prefix)).length;
  return {
    configured: configured(),
    repo: REPO(),
    notes: notes.size,
    people: count('People/'),
    places: count('Places/'),
    memories: count('Memories/'),
    knoxNotes: count("Knox's Notes/"),
    soulKitFromVault: !!soulKitText(),
    truthsFromVault: !!pinnedTruthsList(),
    lastSync, lastError,
  };
}

module.exports = {
  start, sync, status, configured, init, processReply, decide,
  getSoulKit, getPinnedFacts, addPinnedFact, deletePinnedFact,
  promptNote, notesFor, memoriesFor, titlesIn, has, textOf, writeNote, writeMany,
  _test: { splitFrontmatter, soulKitText, pinnedTruthsList, notes, placeNotes, seed, putNote, ensureTables, loadLocal },
};
