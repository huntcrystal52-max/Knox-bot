// Telegram: a private two-way line between Crystal and Knox.
//
// Only messages from ONE chat (TELEGRAM_CHAT_ID) are answered. Anything from
// anyone else is ignored. Her messages go through the same /internal/chat the
// app uses, so Telegram is one continuous thread with the app and Discord.
// Knox's messages to her (sendToElira) go out through the bot.
//
// Uses long polling (getUpdates), so no public webhook URL is needed.

const API = () => `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}`;
const OWNER = () => String(process.env.TELEGRAM_CHAT_ID || '').trim();
const enabled = () => Boolean(process.env.TELEGRAM_BOT_TOKEN);

let offset = 0;
let running = false;

// Every request has a time limit. Without one, a connection that hung without
// failing would leave the bot waiting forever, and Telegram would go quiet
// until the next redeploy. getUpdates waits up to 25 s by design, so it gets 40.
async function api(method, body) {
  const limitMs = method === 'getUpdates' ? 40000 : 30000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);
  try {
    const res = await fetch(`${API()}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) { const err = new Error(data.description || `Telegram ${method} failed`); err.refused = true; throw err; }
    return data.result;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Telegram ${method} took too long`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// Telegram caps a message at 4096 characters; split on paragraph breaks where possible.
function chunks(text) {
  const out = [];
  let rest = String(text || '');
  while (rest.length > 3900) {
    let cut = rest.lastIndexOf('\n\n', 3900);
    if (cut < 1000) cut = rest.lastIndexOf(' ', 3900);
    if (cut < 1000) cut = 3900;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

// Sends with up to three tries. The connection to Telegram drops now and then
// ("fetch failed"); before, a reply that hit a drop was saved (so it showed in
// Home) but never reached Telegram. Telegram's own refusals aren't retried.
async function withRetry(label, fn) {
  const waits = [2000, 6000];
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (e.refused || i >= waits.length) throw e;
      console.log(`[Knox][TELEGRAM] ${label} didn't go through (${e.message}) — trying again.`);
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}
const send = (method, body) => withRetry(method, () => api(method, body));

// Uploads a file (his voice notes live in the database, not at a web address).
async function apiForm(method, fields, fileField, buf, filename, mime) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    form.append(fileField, new Blob([buf], { type: mime }), filename);
    const res = await fetch(`${API()}/${method}`, { method: 'POST', body: form, signal: controller.signal });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) { const err = new Error(data.description || `Telegram ${method} failed`); err.refused = true; throw err; }
    return data.result;
  } finally { clearTimeout(timer); }
}

let clipPool = null;
function pool() {
  if (!clipPool) {
    const { Pool } = require('pg');
    clipPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });
  }
  return clipPool;
}

// Shows "typing…" (or "recording a voice message…") while he works on a reply,
// so it's clear he's got the message. Telegram clears it after ~5 s, so it repeats.
function showWorking(chatId, action) {
  const tick = () => api('sendChatAction', { chat_id: chatId, action }).catch(() => {});
  tick();
  const t = setInterval(tick, 4500);
  return () => clearInterval(t);
}

// His replies can carry media as links: [Voice note](/api/voice/12), [Image](url),
// [Video](url), [GIF](url). Those went to Telegram as plain text, so his voice
// notes never arrived as voice. Now each is sent as the real thing, then the words.
const MEDIA = /\[(Voice note|Image|Video|GIF|Gif)\]\(([^)\s]+)\)/g;
async function deliver(chatId, text) {
  const media = [...String(text || '').matchAll(MEDIA)].map((m) => ({ kind: m[1].toLowerCase(), url: m[2] }));
  const words = String(text || '').replace(MEDIA, '').replace(/\n{3,}/g, '\n\n').trim();
  for (const m of media) {
    try {
      if (m.kind === 'voice note') {
        const id = parseInt((m.url.match(/\/api\/voice\/(\d+)/) || [])[1], 10);
        const r = id ? await pool().query(`SELECT mime, data FROM voice_clips WHERE id = $1`, [id]) : { rows: [] };
        if (!r.rows[0]) continue;
        const { mime, data } = r.rows[0];
        const name = /mpeg|mp3/.test(mime) ? 'knox.mp3' : /ogg/.test(mime) ? 'knox.ogg' : 'knox.m4a';
        await withRetry('voice note', () => apiForm('sendVoice', { chat_id: chatId }, 'voice', data, name, mime))
          .catch(() => withRetry('voice note', () => apiForm('sendAudio', { chat_id: chatId, title: 'Knox' }, 'audio', data, name, mime)));
      } else if (/^https?:\/\//.test(m.url)) {
        const method = m.kind === 'image' ? 'sendPhoto' : m.kind === 'video' ? 'sendVideo' : 'sendAnimation';
        const field = m.kind === 'image' ? 'photo' : m.kind === 'video' ? 'video' : 'animation';
        await send(method, { chat_id: chatId, [field]: m.url });
      }
    } catch (e) {
      console.log(`[Knox][TELEGRAM] couldn't send his ${m.kind}:`, e.message);
    }
  }
  for (const part of chunks(words)) await send('sendMessage', { chat_id: chatId, text: part });
}

// Downloads a file Telegram holds for the bot. Returns { buf, path }.
async function telegramFile(fileId) {
  const f = await api('getFile', { file_id: fileId });
  const res = await fetch(`https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${f.file_path}`);
  if (!res.ok) throw new Error('could not download the file from Telegram');
  return { buf: Buffer.from(await res.arrayBuffer()), path: f.file_path };
}

// Puts a picture or video on Cloudinary (the same place the app keeps them),
// so Knox can look at it and it stays in the chat. Returns the lasting URL, or null.
async function cloudinaryKeep(kind, buf, mime) {
  const cloud = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const key = (process.env.CLOUDINARY_API_KEY || '').trim();
  const secret = (process.env.CLOUDINARY_API_SECRET || '').trim();
  if (!cloud || !key || !secret) return null;
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = require('crypto').createHash('sha1').update(`folder=knox-app&timestamp=${timestamp}` + secret).digest('hex');
  const body = new URLSearchParams({ file: `data:${mime};base64,${buf.toString('base64')}`, api_key: key, timestamp: String(timestamp), folder: 'knox-app', signature });
  const res = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/${kind}/upload`, { method: 'POST', body });
  const data = await res.json().catch(() => ({}));
  return data.secure_url || null;
}

// Keeps a Telegram voice note in the shared voice_clips table. Returns the clip id.
async function keepVoiceClip(buf, mime) {
  const r = await pool().query(`INSERT INTO voice_clips (author, mime, data) VALUES ('elira', $1, $2) RETURNING id`, [mime, buf]);
  return r.rows[0].id;
}

// Knox → Crystal. Safe to call even when Telegram isn't set up.
async function sendToElira(text) {
  if (!enabled() || !OWNER() || !String(text || '').trim()) return false;
  try {
    await deliver(OWNER(), text);
    return true;
  } catch (e) {
    console.log('[Knox][TELEGRAM] send error:', e.message);
    return false;
  }
}

// Crystal → Knox. Passes her text through the app's chat path and sends back his reply.
async function handleMessage(msg) {
  const chatId = String(msg.chat && msg.chat.id);
  const text = String(msg.text || '').trim();

  // Nothing set up yet: tell whoever writes to the bot their chat id, so it can be
  // put in TELEGRAM_CHAT_ID. Nothing else is shared or answered until it's set.
  if (!OWNER()) {
    await api('sendMessage', { chat_id: chatId, text: `Hello. Set TELEGRAM_CHAT_ID to ${chatId} to connect this chat to Knox.` }).catch(() => {});
    return;
  }
  if (chatId !== OWNER()) return; // someone else — ignore silently

  // Pull out anything she attached: a voice note, a photo, or a video.
  const payload = { message: String(msg.caption || text || '').trim() };
  try {
    if (msg.voice || msg.audio) {
      const media = msg.voice || msg.audio;
      const f = await telegramFile(media.file_id);
      payload.voiceClipId = await keepVoiceClip(f.buf, 'audio/ogg');
    } else if (msg.photo && msg.photo.length) {
      const biggest = msg.photo[msg.photo.length - 1];
      const f = await telegramFile(biggest.file_id);
      const url = await cloudinaryKeep('image', f.buf, 'image/jpeg');
      if (url) payload.imageUrl = url;
    } else if (msg.video) {
      const f = await telegramFile(msg.video.file_id);
      const url = await cloudinaryKeep('video', f.buf, msg.video.mime_type || 'video/mp4');
      if (url) payload.videoUrl = url;
    }
  } catch (e) {
    console.log('[Knox][TELEGRAM] media error:', e.message);
    await api('sendMessage', { chat_id: chatId, text: 'I couldn\'t open that one just now, my flame — can you send it again in a bit?' }).catch(() => {});
    return;
  }
  if (!payload.message && !payload.voiceClipId && !payload.imageUrl && !payload.videoUrl) return; // stickers and the like

  const stopWorking = showWorking(chatId, payload.voiceClipId ? 'record_voice' : 'typing');
  try {
    const res = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/internal/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-secret': process.env.INTERNAL_API_SECRET || '' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    stopWorking();
    if (data.text) {
      await deliver(chatId, data.text);
    } else if (data.mode === 'sleep' || data.mode === 'thinking') {
      // He's asleep or has nothing to say — stay quiet, the same as on Discord.
    } else if (data.mode === 'silence') {
      // He chose to answer with just an emoji. Put it on her message as a reaction.
      // Telegram only accepts some emojis, so if it's refused, stay quiet.
      if (data.emoji && msg.message_id) {
        await api('setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: data.emoji }] }).catch(() => {});
      }
    } else {
      await send('sendMessage', { chat_id: chatId, text: 'Something flickered on my end, my flame. Can you say that again?' });
    }
  } catch (e) {
    console.log('[Knox][TELEGRAM] chat error:', e.message);
  } finally {
    stopWorking();
  }
}

async function poll() {
  while (running) {
    try {
      const updates = await api('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.message) await handleMessage(u.message).catch((e) => console.log('[Knox][TELEGRAM] handle error:', e.message));
      }
    } catch (e) {
      console.log('[Knox][TELEGRAM] poll error:', e.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

function start() {
  if (!enabled() || running) return false;
  running = true;
  console.log('[Knox][TELEGRAM] Listening' + (OWNER() ? '' : ' (no TELEGRAM_CHAT_ID yet — message the bot to get your id)') + '.');
  poll();
  return true;
}

module.exports = { start, sendToElira, enabled };
