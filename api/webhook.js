export default async function handler(req, res) {
  const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || "";
  const GAMES_URL = process.env.GAMES_URL || "https://coderion31.github.io/xindex-music/";
  const MUSIC_URL = process.env.MUSIC_URL || "https://coderion31.github.io/xindex-music/";

  if (!TELEGRAM_TOKEN) {
    res.status(500).json({ ok: false, error: "TELEGRAM_TOKEN not set" });
    return;
  }

  if (req.method === "GET") {
    const setupKey = typeof req.query === "object" && req.query ? (req.query.setup || "") : "";
    const expected = process.env.BOT_WEBHOOK_SECRET || "";
    if (setupKey && expected && setupKey === expected) {
      try {
        const base = "https://api.telegram.org/bot" + TELEGRAM_TOKEN;
        const u = new URL(base + "/setWebhook");
        u.searchParams.set("url", "https://" + (req.headers && req.headers.host || "") + "/api/webhook");
        const r = await fetch(u.toString(), { method: "POST" });
        const j = await r.json();
        const info = await (await fetch(base + "/getWebhookInfo")).json();
        res.status(200).json({ set: j, info: info && info.result ? { url: info.result.url, pending: info.result.pending_update_count } : null });
        return;
      } catch (e) {
        res.status(502).json({ ok: false, error: String(e && e.message || e) });
        return;
      }
    }
    res.status(200).send("XINDEX Bot webhook is running.");
    return;
  }

  let update;
  try {
    update = req.body;
  } catch (e) {
    res.status(400).json({ ok: false, error: "bad json" });
    return;
  }

  const chatId =
    (update.message && update.message.chat && update.message.chat.id) ||
    (update.callback_query && update.callback_query.message && update.callback_query.message.chat && update.callback_query.message.chat.id);

  const inlineKeyboard = {
    inline_keyboard: [
      [
        { text: "\uD83C\uDFAE Наш сервис игр", url: GAMES_URL },
        { text: "\uD83C\uDFB5 Наш сервис музыки", url: MUSIC_URL }
      ],
      [{ text: "ℹ️ О сервисах", callback_data: "about" }]
    ]
  };

  const sendOpts = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      parse_mode: "HTML",
      reply_markup: inlineKeyboard
    })
  };

  let text = "";
  if (update.message && update.message.text === "/start") {
    text =
      "👋 <b>Добро пожаловать в XINDEX Bot!</b>\n\n" +
      "Я собрал для тебя наши проекты в одном месте:\n\n" +
      "🎮 <b>Сервис игр</b> — качай и играй без границ.\n" +
      "🎵 <b>Сервис музыки</b> — XINDEX MUSIC: волна, подборки и твой саундтрек.\n\n" +
      "👇 Жми на кнопки ниже и погнали!";
  } else if (update.callback_query && update.callback_query.data === "about") {
    text =
      "ℹ️ <b>О сервисах</b>\n\n" +
      "🎮 Сервис игр — это наше игровое пространство.\n" +
      "🎵 Сервис музыки — XINDEX MUSIC, демо музыкального стриминга.\n\n" +
      "Кнопки выше ведут на наши сайты. Приятного пользования!";
  } else if (update.message && update.message.text) {
    text =
      "Привет! Я бот XINDEX.\n\n" +
      "Я умею показывать наши сервисы — жми кнопки ниже, а лучше начни с /start 🙂";
  } else {
    res.status(200).json({ ok: true });
    return;
  }

  try {
    sendOpts.body = JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      reply_markup: inlineKeyboard
    });
    const r = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/sendMessage", sendOpts);
    const j = await r.json();
    res.status(200).json({ ok: true, sent: j.ok });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e && e.message || e) });
  }
}