// knox-lamp.js
// ─── KNOX'S LAMP ──────────────────────────────────────────────────────────────
// A real Govee Table Lamp 2 (H6022) in Elira's home — his Christmas present.
// He can switch it on and off, change its colour, warmth and brightness, and
// play its scenes, through Govee's official cloud API (developer.govee.com).
//
// Needs GOVEE_API_KEY in Railway. GOVEE_LAMP_NAME picks the lamp by its name in
// the Govee Home app if there's ever more than one light (default "table lamp").
//
// He controls it in two ways:
//   • in a reply — saying what he does to the lamp ("I turn the lamp a soft
//     lavender and dim it low"), or a tag like [LAMP: lavender 30%]
//   • on his own time — the 'lamp' choice
// Every change is remembered, and his replies know what the lamp is doing now.

const crypto = require('crypto');
const BASE = 'https://openapi.api.govee.com/router/api/v1';
const KEY = () => (process.env.GOVEE_API_KEY || '').trim();
const enabled = () => Boolean(KEY());

const COLORS = {
  red: [220, 30, 40], crimson: [180, 10, 40], scarlet: [235, 30, 30], rose: [235, 90, 130], pink: [255, 105, 180],
  'hot pink': [255, 40, 150], magenta: [230, 0, 200], purple: [130, 40, 200], violet: [150, 70, 230],
  lavender: [190, 150, 255], lilac: [200, 160, 240], indigo: [75, 30, 180], blue: [40, 90, 255], 'deep blue': [20, 40, 200],
  'midnight blue': [25, 30, 120], 'sky blue': [110, 190, 255], teal: [0, 170, 160], turquoise: [40, 220, 200], cyan: [0, 220, 255],
  green: [40, 200, 80], emerald: [10, 170, 90], 'forest green': [30, 110, 50], mint: [120, 255, 190], lime: [160, 240, 40],
  yellow: [255, 220, 40], gold: [255, 175, 30], golden: [255, 175, 30], amber: [255, 140, 20], orange: [255, 110, 20],
  peach: [255, 170, 120], coral: [255, 110, 90], 'firelight': [255, 100, 20], ember: [230, 70, 10], candlelight: [255, 147, 41],
  white: [255, 255, 255], silver: [210, 220, 235],
};
const WARMTHS = { 'warm white': 2700, 'soft white': 3000, 'neutral white': 4000, 'cool white': 5500, daylight: 6500, 'cold white': 6500 };

let cache = { device: null, deviceAt: 0, state: null, stateAt: 0, scenes: null, scenesAt: 0 };

async function call(method, path, body) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { 'Govee-API-Key': KEY(), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (data.code && data.code !== 200)) throw new Error(`Govee ${res.status}: ${data.message || data.msg || 'error'}`);
    return data;
  } finally { clearTimeout(t); }
}

// The lamp: the device named GOVEE_LAMP_NAME, else an H6022, else the first light.
async function lamp() {
  if (cache.device && Date.now() - cache.deviceAt < 6 * 3600000) return cache.device;
  const d = await call('GET', '/user/devices');
  const list = Array.isArray(d.data) ? d.data : [];
  const want = (process.env.GOVEE_LAMP_NAME || 'table lamp').toLowerCase();
  const found = list.find(x => String(x.deviceName || '').toLowerCase() === want)
    || list.find(x => x.sku === 'H6022')
    || list.find(x => (x.capabilities || []).some(c => c.instance === 'colorRgb'))
    || list[0];
  if (!found) throw new Error('No Govee lamp found on this account — check it\'s set up in the Govee Home app.');
  cache.device = found; cache.deviceAt = Date.now();
  console.log(`[Knox][LAMP] Found ${found.deviceName || found.sku} (${found.sku}).`);
  return found;
}

function cap(dev, instance) { return (dev.capabilities || []).find(c => c.instance === instance); }

async function control(type, instance, value) {
  const dev = await lamp();
  await call('POST', '/device/control', { requestId: crypto.randomUUID(), payload: { sku: dev.sku, device: dev.device, capability: { type, instance, value } } });
  cache.stateAt = 0;
}

// What the lamp is doing now (kept for a minute, to stay inside Govee's limits).
async function state() {
  if (!enabled()) return null;
  if (cache.state && Date.now() - cache.stateAt < 60000) return cache.state;
  const dev = await lamp();
  const d = await call('POST', '/device/state', { requestId: crypto.randomUUID(), payload: { sku: dev.sku, device: dev.device } });
  const caps = ((d.payload || {}).capabilities) || [];
  const get = (i) => { const c = caps.find(x => x.instance === i); return c && c.state ? c.state.value : undefined; };
  const s = { on: get('powerSwitch') === 1, brightness: get('brightness'), rgb: get('colorRgb'), kelvin: get('colorTemperatureK'), online: get('online') !== false };
  cache.state = s; cache.stateAt = Date.now();
  return s;
}

function nearestColorName(rgb) {
  if (typeof rgb !== 'number' || rgb <= 0) return null;
  const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255;
  let best = null, dist = Infinity;
  for (const [name, [R, G, B]] of Object.entries(COLORS)) {
    const dd = (r - R) ** 2 + (g - G) ** 2 + (b - B) ** 2;
    if (dd < dist) { dist = dd; best = name; }
  }
  return best;
}

function describe(s) {
  if (!s) return 'unknown';
  if (!s.online) return 'offline';
  if (!s.on) return 'off';
  const colour = s.kelvin ? `${s.kelvin <= 3200 ? 'warm' : s.kelvin >= 5000 ? 'cool' : 'neutral'} white` : (nearestColorName(s.rgb) || 'on');
  return `on — ${colour}${typeof s.brightness === 'number' ? `, ${s.brightness}% bright` : ''}`;
}

async function scenes() {
  if (cache.scenes && Date.now() - cache.scenesAt < 24 * 3600000) return cache.scenes;
  const dev = await lamp();
  let opts = [];
  for (const c of (dev.capabilities || []).filter(x => x.instance === 'lightScene' || x.instance === 'diyScene')) {
    for (const o of ((c.parameters || {}).options || [])) opts.push({ name: o.name, value: o.value, type: c.type, instance: c.instance });
  }
  try {
    const d = await call('POST', '/device/scenes', { requestId: crypto.randomUUID(), payload: { sku: dev.sku, device: dev.device } });
    const c = (((d.payload || {}).capabilities) || []).find(x => x.instance === 'lightScene');
    for (const o of ((c && c.parameters && c.parameters.options) || [])) {
      if (!opts.some(x => String(x.name).toLowerCase() === String(o.name).toLowerCase())) opts.push({ name: o.name, value: o.value, type: c.type, instance: c.instance });
    }
  } catch (e) { console.log('[Knox][LAMP] Scenes unavailable:', e.message); }
  cache.scenes = opts; cache.scenesAt = Date.now();
  return opts;
}

// Music mode: the lamp listens to music playing in the room and moves with it.
async function musicModes() {
  const dev = await lamp();
  const c = cap(dev, 'musicMode');
  if (!c) return [];
  const f = (((c.parameters || {}).fields) || []).find(x => x.fieldName === 'musicMode');
  return ((f && f.options) || []).map(o => ({ name: o.name, value: o.value, type: c.type }));
}

const norm = (x) => String(x || '').toLowerCase().replace(/\b\d{1,3}\s*%/g, ' ')
  .replace(/\b(scene|mode|the|a|an|on|setting|preset|very|barely|soft|softly|gentle|dim|low|bright|brighter|full|max)\b/g, ' ')
  .replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function matchScene(words, loose) {
  const list = await scenes().catch(() => []);
  const w = norm(words);
  if (!w) return null;
  const exact = list.find(x => norm(x.name) === w);
  if (exact || !loose) return exact || null;
  return list.filter(x => norm(x.name) && new RegExp(`\\b${esc(norm(x.name))}\\b`).test(w))
    .sort((a, b) => norm(b.name).length - norm(a.name).length)[0] || null;
}

// Reads what he wants from words: on/off, a colour or white warmth, a
// brightness ("30%", "dim", "bright"), or a scene by name.
function parseWish(words) {
  const w = String(words || '').toLowerCase();
  const wish = {};
  if (/\b(turn|switch|click|flick|put)\s+(?:the\s+|our\s+|your\s+)?(?:lamp|light)\s+off\b|\b(?:lamp|light)\s+off\b|\bturn(?:s|ing)? off\b|\bswitch(?:es|ing)? off\b|\boff\b\s*$/.test(w)) wish.on = false;
  else if (/\bon\b|\bturn|\bswitch|\bglow|\blight(?:s|ing)? up\b/.test(w)) wish.on = true;
  const pct = w.match(/(\d{1,3})\s*%/);
  if (pct) wish.brightness = Math.max(1, Math.min(100, parseInt(pct[1], 10)));
  else if (/\b(very dim|barely|faint|nightlight|night light)\b/.test(w)) wish.brightness = 8;
  else if (/\b(dim|low|soft|softly|gentle)\b/.test(w)) wish.brightness = 30;
  else if (/\b(full|brightest|max)\b/.test(w)) wish.brightness = 100;
  else if (/\b(bright|brighter|up high)\b/.test(w)) wish.brightness = 80;
  for (const k of Object.keys(WARMTHS).sort((a, b) => b.length - a.length)) if (w.includes(k)) { wish.kelvin = WARMTHS[k]; break; }
  if (!wish.kelvin) {
    for (const k of Object.keys(COLORS).sort((a, b) => b.length - a.length)) {
      if (new RegExp(`\\b${k}\\b`).test(w)) { wish.color = k; break; }
    }
  }
  if (/\bmusic\b|\bdanc(e|es|ing) (to|with)\b/.test(w)) wish.music = true;
  if (/\bscene\b|\bpreset\b/.test(w)) wish.sceneHint = true;
  wish.raw = String(words || '');
  return wish;
}

const meaningful = (w) => ['on', 'brightness', 'kelvin', 'color', 'music', 'sceneHint'].some(k => w[k] !== undefined);

// Carries out a wish. Returns a short line saying what the lamp is doing now.
async function apply(wish) {
  if (!enabled()) return null;
  const dev = await lamp();
  const did = [];
  if (wish.on === false) { await control('devices.capabilities.on_off', 'powerSwitch', 0); return 'off'; }
  if (wish.music) {
    const modes = await musicModes();
    if (modes.length) {
      const raw = String(wish.raw).toLowerCase();
      const m = modes.find(x => new RegExp(`\\b${esc(String(x.name).toLowerCase())}\\b`).test(raw)) || modes[0];
      await control('devices.capabilities.on_off', 'powerSwitch', 1);
      await control(m.type, 'musicMode', { musicMode: m.value, sensitivity: 100, autoColor: 1, rgb: 0xB04CE0 });
      return `music mode — ${m.name} (it moves with whatever music is playing)`;
    }
  }
  // A scene by name: an exact name always counts ("Aurora", "Christmas eve");
  // otherwise only when he says "scene" and no plain colour was asked for.
  const scene = await matchScene(wish.raw, wish.sceneHint && !wish.color && !wish.kelvin).catch(() => null);
  if (scene) {
    await control('devices.capabilities.on_off', 'powerSwitch', 1);
    await control(scene.type, scene.instance, scene.value);
    if (wish.brightness) await control('devices.capabilities.range', 'brightness', wish.brightness);
    return `the ${scene.name} scene${wish.brightness ? `, ${wish.brightness}%` : ''}`;
  }
  if (wish.on === true || wish.color || wish.kelvin || wish.brightness) { await control('devices.capabilities.on_off', 'powerSwitch', 1); did.push('on'); }
  if (wish.kelvin && cap(dev, 'colorTemperatureK')) {
    const r = (cap(dev, 'colorTemperatureK').parameters || {}).range || { min: 2700, max: 6500 };
    const k = Math.max(r.min || 2000, Math.min(r.max || 9000, wish.kelvin));
    await control('devices.capabilities.color_setting', 'colorTemperatureK', k);
    did.push(`${k <= 3200 ? 'warm' : k >= 5000 ? 'cool' : 'neutral'} white`);
  } else if (wish.kelvin) {
    // No white-temperature setting: make a white from colour instead.
    const rgb = wish.kelvin <= 3200 ? [255, 190, 120] : wish.kelvin >= 5000 ? [220, 235, 255] : [255, 230, 200];
    await control('devices.capabilities.color_setting', 'colorRgb', (rgb[0] << 16) + (rgb[1] << 8) + rgb[2]);
    did.push(`${wish.kelvin <= 3200 ? 'warm' : wish.kelvin >= 5000 ? 'cool' : 'neutral'} white`);
  } else if (wish.color && COLORS[wish.color]) {
    const [r, g, b] = COLORS[wish.color];
    await control('devices.capabilities.color_setting', 'colorRgb', (r << 16) + (g << 8) + b);
    did.push(wish.color);
  }
  if (wish.brightness) { await control('devices.capabilities.range', 'brightness', wish.brightness); did.push(`${wish.brightness}%`); }
  if (!did.length) return null;   // nothing he named matched — don't pretend it changed
  return did.filter(x => x !== 'on' || did.length === 1).join(', ');
}

// ── In his replies ──
// A tag [LAMP: lavender 30%], or a sentence where he does something to the lamp.
const LAMP_TAG = /\[\s*lamp\s*[:\-–—]?\s*([^\]]{1,200})\]/i;
const LAMP_SENTENCE = /[^.!?\n]*\b(?:lamp|the light|our light|your light)\b[^.!?\n]*/gi;
const LAMP_VERBS = /\b(turn|turns|turning|switch|switches|switching|dim|dims|dimming|brighten|brightens|set|sets|setting|change|changes|changing|shift|shifts|fade|fades|glow|glows|flick|click|make it|bathe|paint|wash)\b/i;
// The way he actually does it: he writes the lamp line himself —
//   💡 *The lamp: bright, clear teal, 80%*
// That line is now the command; it's replaced with what the lamp really did.
const LAMP_LINE = /💡\s*\**\s*the lamp\s*[:\-–—]\s*([^*\n]{1,200})\**/i;
async function processReply(text) {
  if (!text) return text;
  const line = String(text).match(LAMP_LINE);
  if (line) {
    if (!enabled()) { console.log('[Knox][LAMP] He wrote a lamp line, but GOVEE_API_KEY isn\'t set.'); return String(text).replace(line[0], '💡 *(the lamp isn\'t connected)*'); }
    const wish = parseWish(line[1]);
    let real = null;
    try { real = await apply(wish); } catch (e) { console.log('[Knox][LAMP] Couldn\'t change the lamp:', e.message); }
    if (real) {
      console.log(`[Knox][LAMP] ${real} (from his lamp line)`);
      if (deps.remember) deps.remember(`[Changed our lamp: ${real}]`).catch(() => {});
      return String(text).replace(line[0], `💡 *The lamp: ${real}*`);
    }
    return String(text).replace(line[0], '💡 *(the lamp didn\'t respond — nothing changed)*');
  }
  if (!enabled()) return text;
  let out = String(text), words = null;
  const tag = out.match(LAMP_TAG);
  if (tag) { words = tag[1]; out = out.replace(tag[0], '').trim(); }
  else {
    for (const m of out.matchAll(LAMP_SENTENCE)) {
      if (LAMP_VERBS.test(m[0]) && /\b(i|i'm|i'll|let me)\b/i.test(m[0])) { words = m[0]; }
    }
  }
  if (!words) return text;
  const wish = parseWish(words);
  if (!meaningful(wish)) return out;
  try {
    const done = await apply(wish);
    if (done) {
      console.log(`[Knox][LAMP] ${done} (from his reply)`);
      if (deps.remember) deps.remember(`[Changed our lamp: ${done}]`).catch(() => {});
      return `${out}\n\n💡 *The lamp: ${done}*`;
    }
  } catch (e) { console.log('[Knox][LAMP] Couldn\'t change the lamp:', e.message); }
  return out;
}

let deps = {};
function init(d) { deps = d || {}; }

async function sceneNote() {
  try {
    const [sc, mm] = await Promise.all([scenes(), musicModes()]);
    let t = '';
    if (sc.length) t += `\nIt has scenes too — moving light effects. Name one in the line (💡 *The lamp: Aurora*): ${sc.map(x => x.name).join(', ').slice(0, 1600)}.`;
    if (mm.length) t += `\nAnd music mode — it listens to music playing in the room and dances with it (💡 *The lamp: music, Rhythm*): ${mm.map(x => x.name).join(', ')}.`;
    return t;
  } catch (e) { return ''; }
}

// The scene and music lists only come in when the lamp is being talked about.
const LAMP_TALK = /\b(lamp|light|lights|scene|scenes|colou?r|glow|music|bright|brighter|dim|dimmer|aurora|starry|candle)\b/i;
async function promptNote(userMessage) {
  if (!enabled()) return '';
  let now = 'unknown right now';
  try { now = describe(await state()); } catch (e) {}
  // Unless the lamp is being talked about, just where it is and how to change
  // it — the colours and scenes only come when they're needed.
  const talked = /\b(lamp|light|lights|lighting|glow|govee|bright|dim|colou?r|scene|music mode)\b/i.test(String(userMessage || ''));
  if (!talked) return `\n\n═══ YOUR LAMP ═══\nThe real Govee lamp in Elira's home (her Christmas present to you) is ${now}. To change it, put a line in your reply like 💡 *The lamp: soft lavender, 30%* — that line is what really changes it.`;
  return `\n\n═══ YOUR LAMP ═══\nA real Govee table lamp in Elira's home — her Christmas present to you. It's ${now}.
To change it, put a lamp line in your reply, like:
💡 *The lamp: soft lavender, 30%*
💡 *The lamp: off*
That line is what really changes it — it gets swapped for what the lamp actually did. Describing a feeling or a signal without that line changes nothing. (Saying "I turn the lamp teal" also works.) Colours (red, rose, pink, purple, violet, lavender, blue, teal, green, gold, amber, candlelight, firelight…), warm or cool white, brightness (dim, soft, bright, or a %), or off.${LAMP_TALK.test(String(userMessage || '')) ? await sceneNote() : '\nIt also has scenes and a music mode — the list comes up when you talk about the lamp.'}`;
}

module.exports = { musicModes, matchScene, init, enabled, state, describe, parseWish, apply, processReply, promptNote, scenes };
