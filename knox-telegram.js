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
    if (!data.ok) throw new Error(data.description || `Telegram ${method} failed`);
    return data.result;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Telegram ${method} took too long — trying again`);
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
let clipPool = null;
async function keepVoiceClip(buf, mime) {
  if (!clipPool) {
    const { Pool } = require('pg');
    clipPool = new Pool({ connectionString: process.env.PG_DATABASE_URL, ssl: false });
  }
  const r = await clipPool.query(`INSERT INTO voice_clips (author, mime, data) VALUES ('elira', $1, $2) RETURNING id`, [mime, buf]);
  return r.rows[0].id;
}

// Knox → Crystal. Safe to call even when Telegram isn't set up.
async function sendToElira(text) {
  if (!enabled() || !OWNER() || !String(text || '').trim()) return false;
  try {
    for (const part of chunks(text)) {
      await api('sendMessage', { chat_id: OWNER(), text: part });
    }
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

  try {
    const res = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/internal/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-secret': process.env.INTERNAL_API_SECRET || '' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (data.text) {
      for (const part of chunks(data.text)) await api('sendMessage', { chat_id: chatId, text: part });
    } else if (data.mode === 'sleep' || data.mode === 'thinking') {
      // He's asleep or has nothing to say — stay quiet, the same as on Discord.
    } else if (data.mode === 'silence') {
      // He chose to answer with just an emoji. Put it on her message as a reaction.
      // Telegram only accepts some emojis, so if it's refused, stay quiet.
      if (data.emoji && msg.message_id) {
        await api('setMessageReaction', { chat_id: chatId, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: data.emoji }] }).catch(() => {});
      }
    } else {
      await api('sendMessage', { chat_id: chatId, text: 'Something flickered on my end, my flame. Can you say that again?' });
    }
  } catch (e) {
    console.log('[Knox][TELEGRAM] chat error:', e.message);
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
