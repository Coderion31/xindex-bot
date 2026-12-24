const { createHash, createHmac, timingSafeEqual } = require("node:crypto");

const API = "https://api.clipie.ai/v1";
const ID = /^(img|vid)_[A-Za-z0-9]{20}$/;
const DOLLARS = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/;
const MAX_INPUT_IMAGE = 10 * 1024 * 1024;

class ClipieError extends Error {
  constructor(status, code) {
    super("Clipie HTTP " + status);
    this.status = status;
    this.code = code;
  }
}

function explainError(error) {
  const code = error?.code || "";
  if (error?.status === 401) return "Clipie отклонил API-ключ. Проверь настройку в боте.";
  if (error?.status === 402 || /insufficient_balance/i.test(code)) return "На кошельке Clipie недостаточно средств.";
  if (error?.status === 403) return "Для этого ключа или модели генерация недоступна.";
  if (error?.status === 429) return "Clipie сейчас занят или достиг лимита запросов. Попробуй позже.";
  if (/content_blocked/i.test(code)) return "Clipie отклонил содержимое запроса.";
  if (error?.status === 409) return "Такой запрос уже был отправлен в Clipie.";
  if ([400, 422].includes(error?.status)) return "Clipie отклонил параметры. Проверь описание или приложенное фото.";
  return "Запрос к Clipie не завершился. Проверь статус в консоли Clipie.";
}

function imageType(bytes) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ["image/jpeg", "reference.jpg"];
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return ["image/png", "reference.png"];
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
    return ["image/webp", "reference.webp"];
  }
  return null;
}

function safeHttps(raw) {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function clipieConfigured(env = process.env) {
  return /^clp_live_[A-Za-z0-9_-]+$/.test(env.CLIPIE_API_KEY?.trim() || "");
}

function createClipie({ env = process.env, telegramToken, chatId, updateId, say, cache, defer,
  fetcher = globalThis.fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const apiKey = env.CLIPIE_API_KEY?.trim() || "";

  async function clipie(path, { body, key, timeout = 10000, method } = {}) {
    const response = await fetcher(API + path, {
      method: method || (body ? "POST" : "GET"),
      headers: {
        Authorization: "Bearer " + apiKey,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(key ? { "Idempotency-Key": key } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error", signal: AbortSignal.timeout(timeout)
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      throw new ClipieError(response.status, data?.code || data?.detail?.code || data?.error?.code);
    }
    return { data, replayed: response.headers.get("Idempotent-Replayed") === "true" };
  }

  async function telegram(method, params, timeout = 12000) {
    const response = await fetcher("https://api.telegram.org/bot" + telegramToken + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params), redirect: "error", signal: AbortSignal.timeout(timeout)
    });
    return response.json().catch(() => ({ ok: false }));
  }

  function sign(jobId, thread) {
    return createHmac("sha256", telegramToken).update(JSON.stringify([chatId, thread ?? 0, jobId]))
      .digest("base64url").slice(0, 20);
  }

  function jobButton(jobId, thread) {
    return { inline_keyboard: [[{
      text: "Проверить Clipie",
      callback_data: "clp:" + jobId + ":" + sign(jobId, thread)
    }]] };
  }

  function send(text, thread, markup) {
    return say({ text, message_thread_id: thread, reply_markup: markup });
  }

  async function uploadReference(photo, key) {
    if (photo.file_size > MAX_INPUT_IMAGE) throw new ClipieError(400, "reference_too_large");
    const file = await telegram("getFile", { file_id: photo.file_id });
    const path = file?.result?.file_path;
    if (!file?.ok || typeof path !== "string" ||
        !path.split("/").every(part => /^[a-zA-Z0-9_.-]+$/.test(part) && ![".", ".."].includes(part))) {
      throw new ClipieError(400, "missing_reference");
    }
    const source = await fetcher("https://api.telegram.org/file/bot" + telegramToken + "/" + path, {
      redirect: "error", signal: AbortSignal.timeout(15000)
    });
    if (!source.ok || Number(source.headers.get("content-length")) > MAX_INPUT_IMAGE) {
      throw new ClipieError(400, "reference_too_large");
    }
    const bytes = Buffer.from(await source.arrayBuffer());
    const type = imageType(bytes);
    if (!type || bytes.length > MAX_INPUT_IMAGE) throw new ClipieError(400, "invalid_reference");

    const [contentType, filename] = type;
    const { data: upload } = await clipie("/uploads", {
      key: key + "-ref",
      body: { kind: "image", content_type: contentType, bytes: bytes.length, filename }
    });
    if (!/^upl_[A-Za-z0-9]{15,40}$/.test(upload.id || "")) throw new Error("Missing Clipie upload ID");
    if (upload.status === "ready") return upload.id;
    const destination = safeHttps(upload.upload_url);
    if (!destination || !/(^|\.)storage\.googleapis\.com$/.test(destination.hostname)) {
      throw new Error("Unexpected Clipie upload host");
    }
    const stored = await fetcher(destination, {
      method: "PUT", redirect: "error", signal: AbortSignal.timeout(25000),
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.length),
        "x-goog-if-generation-match": "0"
      },
      body: bytes
    });
    if (!stored.ok && stored.status !== 412) throw new Error("Clipie reference upload failed");
    const { data: completed } = await clipie("/uploads/" + upload.id + "/complete", { method: "POST" });
    if (completed.status !== "ready") throw new ClipieError(400, "invalid_reference");
    return upload.id;
  }

  async function readJob(jobId) {
    const resource = jobId.startsWith("vid_") ? "/videos/" : "/images/";
    return (await clipie(resource + jobId)).data;
  }

  async function deliver(job, thread) {
    if (job.status === "failed" || job.status === "canceled") {
      const text = job.error?.code?.toLowerCase() === "content_blocked"
        ? "Clipie отклонил содержимое запроса." : "Clipie не завершил генерацию.";
      await send(text, thread);
      return true;
    }
    if (job.status !== "succeeded") return false;
    const video = job.id.startsWith("vid_");
    if (video && job.output?.has_audio !== false) {
      await send("Clipie вернул видео со звуком. Запрос был на ролик без звука.", thread);
      return true;
    }
    const url = safeHttps(job.output?.url);
    if (!url) {
      await send("Clipie завершил задачу, но не вернул готовый файл.", thread, jobButton(job.id, thread));
      return true;
    }

    const deliveryKey = "delivered:" + String(chatId) + ":" + job.id;
    if (await cache.get(deliveryKey).catch(() => false)) return true;
    const params = { chat_id: chatId, message_thread_id: thread, caption: "Готово · Clipie" };
    const result = await telegram(video ? "sendVideo" : "sendPhoto", {
      ...params, [video ? "video" : "photo"]: url.href
    }, 20000).catch(() => null);
    if (result?.ok) {
      await cache.set(deliveryKey, true, { ttl: 86400 }).catch(() => {});
    } else {
      await send("Файл готов, но Telegram не принял его. Нажми «Проверить Clipie», чтобы повторить отправку.", thread, jobButton(job.id, thread));
    }
    return true;
  }

  async function run({ type, prompt, photo, thread }) {
    const pollingDeadline = Date.now() + 240000;
    const key = "xindex-" + createHash("sha256").update(String(chatId) + ":" + updateId + ":" + type).digest("hex");
    const video = type === "video";
    const resource = video ? "/videos" : "/images";
    const settings = video
      ? { model: env.CLIPIE_VIDEO_MODEL?.trim() || "seedance-2.5", duration: 5, resolution: "720p", aspect_ratio: "16:9", generate_audio: false }
      : { model: env.CLIPIE_IMAGE_MODEL?.trim() || "seedream-5", resolution: "2K", aspect_ratio: "1:1" };
    try {
      const { data: quote } = await clipie(resource + "/estimate", {
        body: { ...settings, ...(photo ? { reference_image_count: 1 } : {}) }
      });
      if (typeof quote.hold_usd !== "string" || !DOLLARS.test(quote.hold_usd)) {
        throw new Error("Clipie did not return a valid USD estimate");
      }
      const limit = env.CLIPIE_MAX_USD?.trim();
      if (limit && (!DOLLARS.test(limit) || Number(quote.hold_usd) > Number(limit))) {
        await send("Стоимость генерации выше лимита XINDEX.", thread);
        return;
      }

      const reference = photo ? [await uploadReference(photo, key)] : undefined;
      const request = {
        key,
        timeout: video ? 20000 : 120000,
        body: { ...settings, prompt, max_usd: quote.hold_usd, reference_images: reference }
      };
      let response;
      let recoveredSubmission = false;
      try {
        response = await clipie(resource, request);
      } catch (error) {
        if (error instanceof ClipieError && error.status < 500) throw error;
        response = await clipie(resource, { ...request, timeout: 18000 });
        recoveredSubmission = true;
      }
      let job = response.data;
      if (!ID.test(job.id || "") || (video !== job.id.startsWith("vid_"))) {
        throw new Error("Unexpected Clipie job ID");
      }
      if (response.replayed && !recoveredSubmission) {
        if (!await cache.get("delivered:" + String(chatId) + ":" + job.id).catch(() => false)) {
          await send("Эта задача уже есть в Clipie.", thread, jobButton(job.id, thread));
        }
        return;
      }
      if (await deliver(job, thread)) return;

      await send("Clipie принял задачу. Как только файл будет готов, отправлю его сюда.", thread, jobButton(job.id, thread));
      const maxPolls = video ? 28 : 12;
      for (let attempt = 0; attempt < maxPolls && Date.now() < pollingDeadline; attempt++) {
        await pause(5000);
        job = await readJob(job.id);
        if (await deliver(job, thread)) return;
      }
    } catch (error) {
      await send(explainError(error), thread).catch(() => {});
    }
  }

  async function queue(type, prompt, message, photo) {
    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    if (prompt.length > 4000) {
      await send("Сократи описание до 4000 символов.", thread);
      return { ok: true };
    }
    if (photo?.file_size > MAX_INPUT_IMAGE) {
      await send("Для редактирования прикрепи фото размером до 10 МБ.", thread);
      return { ok: true };
    }

    await send(type === "video" ? "🎬 Запускаю видео в Clipie…" :
      photo ? "✏️ Отправляю фото на редактирование в Clipie…" : "🎨 Запускаю генерацию в Clipie…", thread).catch(() => {});
    defer(run({ type, prompt, photo, thread }));
    return { ok: true };
  }

  async function callback(event) {
    const match = /^clp:((?:img|vid)_[A-Za-z0-9]{20}):([A-Za-z0-9_-]{20})$/.exec(event.data || "");
    const thread = event.message?.is_topic_message ? event.message.message_thread_id : undefined;
    const valid = match && timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1], thread)));
    if (!valid || !clipieConfigured(env)) {
      await telegram("answerCallbackQuery", { callback_query_id: event.id, text: "Этот запрос недоступен." }).catch(() => {});
      return;
    }
    try {
      const job = await readJob(match[1]);
      const done = ["succeeded", "failed", "canceled"].includes(job.status);
      await telegram("answerCallbackQuery", {
        callback_query_id: event.id, text: done ? "Результат готов к проверке." : "Clipie ещё обрабатывает запрос."
      });
      if (done) await deliver(job, thread);
    } catch (error) {
      await telegram("answerCallbackQuery", { callback_query_id: event.id, text: explainError(error) }).catch(() => {});
    }
  }

  return { queue, callback };
}

exports.clipieConfigured = clipieConfigured;
exports.createClipie = createClipie;
