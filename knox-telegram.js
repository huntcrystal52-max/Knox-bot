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

async function api(method, body) {
  const res = await fetch(`${API()}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.description || `Telegram ${method} failed`);
  return data.result;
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
  if (!text) return; // photos, voice notes and stickers aren't read over Telegram yet

  try {
    const res = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/internal/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-secret': process.env.INTERNAL_API_SECRET || '' },
      body: JSON.stringify({ message: text }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.text) {
      for (const part of chunks(data.text)) await api('sendMessage', { chat_id: chatId, text: part });
    } else if (data.mode === 'sleep') {
      // He's asleep — stay quiet, the same as he does on Discord.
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
