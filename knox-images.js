// ─── KNOX'S PICTURES (Gemini) ────────────────────────────────────────────────
// Knox's pictures are made with Google's Gemini image model, on the same
// GEMINI_API_KEY that already covers his vision. (fal.ai was used before.)
//
// Reference photos: Elira uploads a few photos of the two of them in the
// Flame app's Images room. When a picture has them in it, those photos go
// along with the request, so it looks like them — not two strangers.
//
// Daily limit: at most IMAGE_DAILY_LIMIT pictures a day (default 5; change it
// with the Discord command `images limit 8`). Once it's reached, no more
// pictures until tomorrow — he's told, so he doesn't promise one.
//
// Settings (all optional):
//   IMAGE_MODEL           default gemini-3.1-flash-lite-image (takes up to 3 reference photos)
//   IMAGE_DAILY_LIMIT     default 5

const nodeFetch = require('node-fetch');
const fetch = (...a) => (nodeFetch.default || nodeFetch)(...a);
const crypto = require('crypto');
const { Pool } = require('pg');

const pgPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });
const TZ = () => process.env.TIMEZONE || 'Europe/London';
const MODEL = () => process.env.IMAGE_MODEL || 'gemini-3.1-flash-lite-image';
const FALLBACK_MODELS = ['gemini-3.1-flash-image', 'gemini-2.5-flash-image'];
const MAX_REFS = 3;

// Words that mean the picture has the two of them in it.
const US_WORDS = /\b(elira|knox|knox'tarien|us|we|our|ourselves|couple|together|husband|wife|her|him|his|she|he|woman|man|lovers|embrac\w*|hold(?:ing)? hands|in his arms|in her arms)\b/i;

let tablesReady = false;
async function ensureTables() {
  if (tablesReady) return;
  await pgPool.query(`CREATE TABLE IF NOT EXISTS reference_photos (id SERIAL PRIMARY KEY, url TEXT NOT NULL, label TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS image_gen_log (id SERIAL PRIMARY KEY, prompt TEXT, model TEXT, with_refs INT DEFAULT 0, ok BOOLEAN, created_at TIMESTAMPTZ DEFAULT now())`);
  await pgPool.query(`CREATE TABLE IF NOT EXISTS image_settings (key TEXT PRIMARY KEY, value TEXT)`);
  tablesReady = true;
}

// ─── THE DAILY LIMIT ─────────────────────────────────────────────────────────

let cachedLimit = null;
async function dailyLimit() {
  await ensureTables();
  const r = await pgPool.query(`SELECT value FROM image_settings WHERE key = 'daily_limit'`);
  const v = r.rows.length ? Number(r.rows[0].value) : Number(process.env.IMAGE_DAILY_LIMIT || 5);
  cachedLimit = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 5;
  return cachedLimit;
}
async function setDailyLimit(n) {
  await ensureTables();
  const v = Math.max(0, Math.min(100, Math.floor(Number(n))));
  await pgPool.query(`INSERT INTO image_settings (key, value) VALUES ('daily_limit', $1) ON CONFLICT (key) DO UPDATE SET value = $1`, [String(v)]);
  cachedLimit = v;
  return v;
}
async function madeToday() {
  await ensureTables();
  const r = await pgPool.query(
    `SELECT count(*)::int AS n FROM image_gen_log WHERE ok AND (created_at AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date`, [TZ()]);
  return r.rows[0].n;
}
let cachedLeft = 1;
async function leftToday() {
  const left = Math.max(0, (await dailyLimit()) - (await madeToday()));
  cachedLeft = left;
  return left;
}
// For places that can only check quickly (e.g. which choices he's offered).
const probablyCanMake = () => !!process.env.GEMINI_API_KEY && cachedLeft > 0;

// ─── REFERENCE PHOTOS ────────────────────────────────────────────────────────

async function listRefs() {
  await ensureTables();
  const r = await pgPool.query(`SELECT id, url, label, created_at FROM reference_photos ORDER BY id`);
  return r.rows;
}
async function addRef(url, label) {
  await ensureTables();
  if (!/^https:\/\/res\.cloudinary\.com\//.test(String(url || ''))) throw new Error('Reference photos need to be uploaded through the app.');
  const r = await pgPool.query(`INSERT INTO reference_photos (url, label) VALUES ($1, $2) RETURNING id, url, label, created_at`, [url, label ? String(label).slice(0, 80) : null]);
  return r.rows[0];
}
async function removeRef(id) {
  await ensureTables();
  await pgPool.query(`DELETE FROM reference_photos WHERE id = $1`, [Number(id)]);
}

async function refParts(max) {
  const refs = (await listRefs()).slice(-max); // the newest ones
  const parts = [];
  for (const ref of refs) {
    try {
      // A smaller copy is plenty for a likeness, and cheaper to send.
      const url = ref.url.replace('/image/upload/', '/image/upload/w_1024,c_limit/');
      const res = await fetch(url);
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      parts.push({ inline_data: { mime_type: res.headers.get('content-type') || 'image/jpeg', data: buf.toString('base64') } });
    } catch (e) { console.log('[Knox][IMAGE-GEN] Could not fetch a reference photo:', e.message); }
  }
  return parts;
}

// ─── KEEPING THE PICTURE (Cloudinary) ────────────────────────────────────────

async function keepDataUri(dataUri) {
  const cloud = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const key = (process.env.CLOUDINARY_API_KEY || '').trim();
  const secret = (process.env.CLOUDINARY_API_SECRET || '').trim();
  if (!cloud || !key || !secret) { console.log('[Knox][IMAGE-GEN] Cloudinary isn\'t set up, so the picture can\'t be kept.'); return null; }
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto.createHash('sha1').update(`folder=knox-app&timestamp=${timestamp}` + secret).digest('hex');
  const body = new URLSearchParams({ file: dataUri, api_key: key, timestamp: String(timestamp), folder: 'knox-app', signature });
  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/upload`, { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  if (data && data.secure_url) return data.secure_url;
  console.log('[Knox][IMAGE-GEN] Cloudinary didn\'t keep it:', JSON.stringify(data).slice(0, 300));
  return null;
}

// ─── MAKING A PICTURE ────────────────────────────────────────────────────────

async function callGemini(model, parts) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['IMAGE', 'TEXT'] } }),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function imageFrom(data) {
  for (const c of (data && data.candidates) || []) {
    for (const p of (c.content && c.content.parts) || []) {
      const d = p.inlineData || p.inline_data;
      if (d && d.data) return `data:${d.mimeType || d.mime_type || 'image/png'};base64,${d.data}`;
    }
  }
  return null;
}

// Returns a lasting URL for the picture, or null (and says why in the logs).
// opts.withUs: true/false to force; otherwise decided from the description.
async function generate(prompt, opts) {
  prompt = String(prompt || '').trim();
  if (!prompt) return null;
  if (!process.env.GEMINI_API_KEY) { console.log('[Knox][IMAGE-GEN] GEMINI_API_KEY isn\'t set.'); return null; }
  try {
    await ensureTables();
    if ((await leftToday()) <= 0) {
      console.log(`[Knox][IMAGE-GEN] Daily limit reached (${cachedLimit}) — no more pictures today.`);
      return null;
    }
    const withUs = opts && typeof opts.withUs === 'boolean' ? opts.withUs : US_WORDS.test(prompt);
    const refs = withUs ? await refParts(MAX_REFS) : [];
    const text = refs.length
      ? `${prompt}\n\nThe reference photo${refs.length > 1 ? 's show' : ' shows'} Elira and Knox. Whoever in this picture is Elira or Knox should look like them — their faces, hair and build recognisably theirs. Only include the people the description asks for; everything else (pose, clothes, setting, light, style) follows the description above.`
      : prompt;
    console.log(`[Knox][IMAGE-GEN] Making a picture with Gemini${refs.length ? ` (with ${refs.length} reference photo${refs.length > 1 ? 's' : ''})` : ''}: ${prompt.slice(0, 300)}`);

    let model = MODEL();
    let { status, data } = await callGemini(model, [{ text }, ...refs]);
    // If that model isn't available on this key, try the next one.
    for (const next of FALLBACK_MODELS) {
      if (status !== 404 && !(status === 400 && /model/i.test(JSON.stringify(data)))) break;
      if (next === model) continue;
      console.log(`[Knox][IMAGE-GEN] ${model} isn't available (${status}) — trying ${next}.`);
      model = next;
      ({ status, data } = await callGemini(model, [{ text }, ...refs]));
    }
    const img = imageFrom(data);
    if (!img) {
      const why = (data && data.error && data.error.message) || (data && data.promptFeedback && JSON.stringify(data.promptFeedback)) || JSON.stringify(data).slice(0, 300);
      console.log(`[Knox][IMAGE-GEN] No picture came back (status ${status}): ${why}`);
      await pgPool.query(`INSERT INTO image_gen_log (prompt, model, with_refs, ok) VALUES ($1, $2, $3, false)`, [prompt.slice(0, 2000), model, refs.length]);
      return null;
    }
    const url = await keepDataUri(img);
    await pgPool.query(`INSERT INTO image_gen_log (prompt, model, with_refs, ok) VALUES ($1, $2, $3, $4)`, [prompt.slice(0, 2000), model, refs.length, !!url]);
    if (url) { cachedLeft = Math.max(0, cachedLeft - 1); console.log('[Knox][IMAGE-GEN] Success!'); }
    return url;
  } catch (e) {
    console.log('[Knox][IMAGE-GEN] Error:', e.message);
    return null;
  }
}

// One line for his prompt when he can't make any more today, so he doesn't
// say he's made one.
async function promptNote() {
  try {
    if (!process.env.GEMINI_API_KEY) return '';
    if ((await leftToday()) > 0) return '';
    return `\n\nPICTURES: you've made all ${cachedLimit} of today's pictures, so you can't make another until tomorrow. If one comes to mind, describe it in words instead — don't say you've made it.`;
  } catch (e) { return ''; }
}

async function status() {
  return { limit: await dailyLimit(), made: await madeToday(), refs: (await listRefs()).length, model: MODEL() };
}

module.exports = { generate, listRefs, addRef, removeRef, leftToday, dailyLimit, setDailyLimit, madeToday, probablyCanMake, promptNote, status, ensureTables, _test: { imageFrom, US_WORDS } };
