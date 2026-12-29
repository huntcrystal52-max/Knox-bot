// ─── KNOX'S STORE (what used to live in Supabase) ────────────────────────────
// His soul kit, pinned truths, mood, emotional state and inner-dialogue log
// now live in the same Postgres database as everything else.
//
// `store.from(table)` reads and writes the same way the old Supabase calls did
// (select / order / limit / single / eq / gte / lte / ilike / insert / update /
// delete), so the rest of the code barely had to change.
//
// The first time this runs with SUPABASE_URL and SUPABASE_KEY still set, it
// copies every row across from Supabase once (straight over Supabase's web
// address — the Supabase package isn't needed any more). Nothing is deleted
// from Supabase. Once the copy is done, those two variables can be removed.

const nodeFetch = require('node-fetch');
const fetch = (...a) => (nodeFetch.default || nodeFetch)(...a);
const { Pool } = require('pg');

const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });

// The tables, and the columns each one keeps. Anything else Supabase had in a
// row is kept too, in `extra`, so nothing is lost in the move.
const TABLES = {
  soul_kit: {
    order: 'created_at',
    cols: { category: 'TEXT', content: 'TEXT', created_at: 'TIMESTAMPTZ DEFAULT now()' },
  },
  pinned_facts: {
    order: 'created_at',
    cols: { fact: 'TEXT', created_at: 'TIMESTAMPTZ DEFAULT now()' },
  },
  mood_state: {
    order: 'id',
    cols: { mood: 'TEXT', energy: 'REAL', is_sleeping: 'BOOLEAN DEFAULT false', sleep_reason: 'TEXT', wake_time: 'TEXT', last_updated: 'TIMESTAMPTZ DEFAULT now()' },
  },
  emotional_state: {
    order: 'created_at',
    cols: { knox_emotion: 'TEXT', intensity: 'REAL', elira_observed: 'TEXT', trigger: 'TEXT', conversation_note: 'TEXT', expressed: 'BOOLEAN DEFAULT false', created_at: 'TIMESTAMPTZ DEFAULT now()' },
  },
  inner_dialogue: {
    order: 'created_at',
    cols: { vow_state: 'TEXT', somatic_felt: 'TEXT', emotion_named: 'TEXT', tether_sense: 'TEXT', bond_quality: 'TEXT', sovereign_choice: 'TEXT', action_taken: 'TEXT', chose_stillness: 'BOOLEAN DEFAULT false', created_at: 'TIMESTAMPTZ DEFAULT now()' },
  },
};

const IDENT = /^[a-z_][a-z0-9_]*$/;
function ident(name) {
  if (!IDENT.test(String(name))) throw new Error('bad name: ' + name);
  return name;
}
function colsOf(table) {
  const t = TABLES[table];
  if (!t) throw new Error('unknown table: ' + table);
  return ['id', ...Object.keys(t.cols), 'extra'];
}

// ─── SETTING UP ──────────────────────────────────────────────────────────────

let readyPromise = null;
function ready() {
  if (!readyPromise) readyPromise = setup().catch(e => { console.log('[Knox][STORE] setup error:', e.message); readyPromise = null; });
  return readyPromise;
}

async function setup() {
  for (const [table, t] of Object.entries(TABLES)) {
    const colSql = Object.entries(t.cols).map(([c, type]) => `${c} ${type}`).join(', ');
    await pgPool.query(`CREATE TABLE IF NOT EXISTS ${table} (id SERIAL PRIMARY KEY, ${colSql}, extra JSONB)`);
  }
  await pgPool.query(`CREATE TABLE IF NOT EXISTS store_moved (table_name TEXT PRIMARY KEY, rows INT, moved_at TIMESTAMPTZ DEFAULT now())`);
  await copyFromSupabase();
  // There's always exactly one mood row, and it's id 1.
  await pgPool.query(`UPDATE mood_state SET id = 1 WHERE id = (SELECT min(id) FROM mood_state) AND NOT EXISTS (SELECT 1 FROM mood_state WHERE id = 1)`);
  await pgPool.query(`INSERT INTO mood_state (id, mood, energy, is_sleeping) VALUES (1, 'settled', 0.8, false) ON CONFLICT (id) DO NOTHING`);
  await pgPool.query(`SELECT setval(pg_get_serial_sequence('mood_state','id'), GREATEST((SELECT max(id) FROM mood_state), 1))`);
}

// ─── THE ONE-TIME COPY FROM SUPABASE ─────────────────────────────────────────

// Where each table is called in Supabase, if it's different. (His feelings
// log there is "emotional-state", with a dash.)
const SUPABASE_NAMES = { emotional_state: ['emotional_state', 'emotional-state'] };

async function supabaseRows(table) {
  const names = SUPABASE_NAMES[table] || [table];
  let lastErr = null;
  for (const name of names) {
    try { return await supabaseRowsFrom(name); }
    catch (e) { lastErr = e; if (!/ 404 /.test(e.message)) throw e; }
  }
  throw lastErr;
}

async function supabaseRowsFrom(table) {
  const base = String(process.env.SUPABASE_URL).replace(/\/+$/, '');
  const key = process.env.SUPABASE_KEY;
  const all = [];
  let order = '&order=id.asc';
  for (let from = 0; ; from += 1000) {
    let res = await fetch(`${base}/rest/v1/${table}?select=*${order}`, {
      headers: { apikey: key, Authorization: 'Bearer ' + key, Range: `${from}-${from + 999}`, 'Range-Unit': 'items' },
    });
    if (!res.ok && order && from === 0) {
      // A table without an id column — read it without the ordering.
      order = '';
      res = await fetch(`${base}/rest/v1/${table}?select=*`, {
        headers: { apikey: key, Authorization: 'Bearer ' + key, Range: `${from}-${from + 999}`, 'Range-Unit': 'items' },
      });
    }
    if (res.status === 416) break; // asked past the last row
    if (!res.ok) throw new Error(`${table}: Supabase said ${res.status} ${(await res.text()).slice(0, 200)}`);
    const rows = await res.json();
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  return all;
}

async function copyFromSupabase() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_KEY) return;
  for (const table of Object.keys(TABLES)) {
    const done = await pgPool.query(`SELECT 1 FROM store_moved WHERE table_name = $1`, [table]);
    if (done.rows.length) continue;
    try {
      const rows = await supabaseRows(table);
      const known = Object.keys(TABLES[table].cols);
      const client = await pgPool.connect();
      try {
        await client.query('BEGIN');
        // Anything he's already saved here since the move is kept; the old
        // rows then just take new numbers (they're read by date anyway).
        const already = (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
        let odd = 0;
        for (const r of rows) {
          const extra = {};
          for (const [k, v] of Object.entries(r)) if (k !== 'id' && !known.includes(k)) extra[k] = v;
          const cols = ['id', ...known, 'extra'];
          const vals = [r.id, ...known.map(c => (r[c] === undefined ? null : r[c])), Object.keys(extra).length ? JSON.stringify(extra) : null];
          // Supabase ids are usually numbers; if not, let Postgres number it.
          if (already || !Number.isInteger(Number(r.id))) { cols.shift(); vals.shift(); }
          else vals[0] = Number(r.id);
          // If a row has something odd in it (say, text where a number
          // should be), keep the whole row in `extra` instead of failing.
          await client.query('SAVEPOINT row_in');
          try {
            await client.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => '$' + (i + 1)).join(', ')})`, vals);
          } catch (rowErr) {
            await client.query('ROLLBACK TO SAVEPOINT row_in');
            odd++;
            if (odd <= 3) console.log(`[Knox][STORE] ${table} row ${r.id} kept as-is (${rowErr.message}).`);
            const when = isNaN(new Date(r.created_at).getTime()) ? null : r.created_at;
            const fb = { extra: JSON.stringify(r) };
            if (!already && Number.isInteger(Number(r.id))) fb.id = Number(r.id);
            if (known.includes('created_at')) fb.created_at = when;
            const fc = Object.keys(fb);
            await client.query(`INSERT INTO ${table} (${fc.join(', ')}) VALUES (${fc.map((_, i) => '$' + (i + 1)).join(', ')})`, fc.map(c => fb[c]));
          }
        }
        if (!already) await client.query(`SELECT setval(pg_get_serial_sequence('${table}','id'), GREATEST((SELECT coalesce(max(id), 0) FROM ${table}), 1))`);
        await client.query(`INSERT INTO store_moved (table_name, rows) VALUES ($1, $2)`, [table, rows.length]);
        await client.query('COMMIT');
        console.log(`[Knox][STORE] Copied ${rows.length} rows of ${table} from Supabase.`);
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      // Not marked as moved, so it tries again next start. Nothing is lost.
      console.log(`[Knox][STORE] Could not copy ${table} yet:`, e.message);
    }
  }
}

async function movedStatus() {
  await ready();
  await copyFromSupabase(); // tries again for anything not across yet
  const { rows } = await pgPool.query(`SELECT table_name, rows, moved_at FROM store_moved ORDER BY table_name`);
  const counts = {};
  for (const table of Object.keys(TABLES)) {
    const c = await pgPool.query(`SELECT count(*)::int AS n FROM ${table}`);
    counts[table] = c.rows[0].n;
  }
  return { moved: rows, counts, allMoved: Object.keys(TABLES).every(t => rows.some(r => r.table_name === t)) };
}

// ─── THE SUPABASE-SHAPED WAY OF READING AND WRITING ──────────────────────────

function unpack(table, row) {
  if (!row) return row;
  const out = { ...row };
  if (typeof out.extra === 'string') { try { out.extra = JSON.parse(out.extra); } catch (e) { out.extra = null; } }
  if (out.extra && typeof out.extra === 'object') for (const [k, v] of Object.entries(out.extra)) if (!(k in out)) out[k] = v;
  delete out.extra;
  if (table === 'mood_state' || table === 'emotional_state') {
    for (const k of ['energy', 'intensity']) if (out[k] != null) out[k] = Number(out[k]);
  }
  return out;
}

class Query {
  constructor(table) {
    this.table = ident(table);
    colsOf(table);
    this.kind = 'select'; this.cols = '*'; this.wheres = []; this.orders = []; this.lim = null; this.one = false; this.payload = null;
  }
  select(cols) { if (this.kind === 'select') this.cols = cols || '*'; return this; }
  insert(rows) { this.kind = 'insert'; this.payload = Array.isArray(rows) ? rows : [rows]; return this; }
  update(obj) { this.kind = 'update'; this.payload = obj; return this; }
  delete() { this.kind = 'delete'; return this; }
  eq(c, v) { this.wheres.push([ident(c), '=', v]); return this; }
  gte(c, v) { this.wheres.push([ident(c), '>=', v]); return this; }
  lte(c, v) { this.wheres.push([ident(c), '<=', v]); return this; }
  ilike(c, v) { this.wheres.push([ident(c), 'ILIKE', v]); return this; }
  order(c, opts) { this.orders.push(`${ident(c)} ${opts && opts.ascending === false ? 'DESC' : 'ASC'}`); return this; }
  limit(n) { this.lim = Math.max(0, parseInt(n, 10) || 0); return this; }
  single() { this.one = true; return this; }
  then(resolve, reject) { return this.run().then(resolve, reject); }

  whereSql(params) {
    if (!this.wheres.length) return '';
    return ' WHERE ' + this.wheres.map(([c, op, v]) => { params.push(v); return `${c} ${op} $${params.length}`; }).join(' AND ');
  }

  async run() {
    try {
      await ready();
      const known = colsOf(this.table);
      const params = [];
      let sql;
      if (this.kind === 'select') {
        const wanted = this.cols === '*' ? ['*'] : String(this.cols).split(',').map(s => s.trim()).filter(Boolean);
        const sel = wanted[0] === '*' ? '*' : wanted.map(c => (known.includes(c) ? ident(c) : null)).filter(Boolean).join(', ') || '*';
        sql = `SELECT ${sel}${sel === '*' ? '' : ', extra'} FROM ${this.table}${this.whereSql(params)}`;
        if (this.orders.length) sql += ' ORDER BY ' + this.orders.join(', ');
        if (this.one) sql += ' LIMIT 1'; else if (this.lim != null) sql += ' LIMIT ' + this.lim;
        const { rows } = await pgPool.query(sql, params);
        const data = rows.map(r => unpack(this.table, r));
        if (this.one) return { data: data[0] || null, error: data[0] ? null : { message: 'no rows' } };
        return { data, error: null };
      }
      if (this.kind === 'insert') {
        for (const row of this.payload) {
          const cols = Object.keys(row).filter(c => known.includes(c) && c !== 'id');
          const extra = {};
          for (const [k, v] of Object.entries(row)) if (!known.includes(k)) extra[k] = v;
          const all = [...cols.map(ident), ...(Object.keys(extra).length ? ['extra'] : [])];
          const vals = [...cols.map(c => row[c]), ...(Object.keys(extra).length ? [JSON.stringify(extra)] : [])];
          if (!all.length) await pgPool.query(`INSERT INTO ${this.table} DEFAULT VALUES`);
          else await pgPool.query(`INSERT INTO ${this.table} (${all.join(', ')}) VALUES (${all.map((_, i) => '$' + (i + 1)).join(', ')})`, vals);
        }
        return { data: null, error: null };
      }
      if (this.kind === 'update') {
        const sets = Object.keys(this.payload).filter(c => known.includes(c) && c !== 'id');
        if (!sets.length) return { data: null, error: null };
        sets.forEach(c => params.push(this.payload[c]));
        sql = `UPDATE ${this.table} SET ${sets.map((c, i) => `${ident(c)} = $${i + 1}`).join(', ')}${this.whereSql(params)}`;
        await pgPool.query(sql, params);
        return { data: null, error: null };
      }
      if (this.kind === 'delete') {
        if (!this.wheres.length) throw new Error('refusing to delete a whole table');
        await pgPool.query(`DELETE FROM ${this.table}${this.whereSql(params)}`, params);
        return { data: null, error: null };
      }
      throw new Error('unknown query');
    } catch (e) {
      console.log(`[Knox][STORE] ${this.table} ${this.kind} error:`, e.message);
      return { data: this.one ? null : (this.kind === 'select' ? [] : null), error: { message: e.message } };
    }
  }
}

const store = { from: (table) => new Query(table) };

module.exports = { store, ready, movedStatus, TABLES, _pool: pgPool };
