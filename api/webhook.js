import { getCache, waitUntil } from "@vercel/functions";
import { clipieConfigured, createClipie } from "../lib/clipie.cjs";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

// ============================================================
// /NovaAI Calculator: безопасный калькулятор с пошаговым решением
// Собственный парсер без eval — ничего не выполняется кроме арифметики.
// ============================================================
var CALC_SUPERSCRIPTS = { "\u2070": "0", "\u00B9": "1", "\u00B2": "2", "\u00B3": "3", "\u2074": "4", "\u2075": "5", "\u2076": "6", "\u2077": "7", "\u2078": "8", "\u2079": "9" };
  var CALC_ROOT_GLYPHS = { "\u221A": 2, "\u221B": 3, "\u221C": 4 };
  var CALC_OP_GLYPHS = { "\u00D7": "*", "\u00F7": "/", "\u2212": "-" };

  function calcTokenize(src) {
    const tokens = [];
    const s = String(src);
    let i = 0;

    function pushSuperscripts() {
      // Надстрочная степень сразу после числа/скобки: 5², (2+3)², 10⁻²
      while (i < s.length && (CALC_SUPERSCRIPTS[s[i]] !== undefined || s[i] === "\u207B")) {
        tokens.push({ type: "op", value: "^" });
        if (s[i] === "\u207B") { tokens.push({ type: "op", value: "-" }); i++; }
        let p = "";
        while (i < s.length && CALC_SUPERSCRIPTS[s[i]] !== undefined) { p += CALC_SUPERSCRIPTS[s[i]]; i++; }
        if (!p) throw new Error("Неправильная надстрочная степень");
        tokens.push({ type: "num", value: parseFloat(p), raw: p });
      }
    }

    while (i < s.length) {
      const c = s[i];
      if (/\s/.test(c)) { i++; continue; }
      if (/[0-9.]/.test(c)) {
        if (c === "." && !/[0-9]/.test(s[i + 1] || "")) throw new Error("Точка должна быть частью числа");
        let raw = "";
        let hasDot = false;
        while (i < s.length) {
          const ch = s[i];
          if (/[0-9]/.test(ch)) { raw += ch; i++; }
          else if ((ch === "." || ch === ",") && !hasDot && /[0-9]/.test(s[i + 1] || "")) { raw += "."; hasDot = true; i++; }
          else break;
        }
        // Число сразу перед знаком корня (или перед надстрочной степенью + корнем) — степень корня: 3√27, ³√27
        let j = i;
        let sup = "";
        while (j < s.length && CALC_SUPERSCRIPTS[s[j]] !== undefined) { sup += CALC_SUPERSCRIPTS[s[j]]; j++; }
        const nextR = s[j];
        if (nextR && CALC_ROOT_GLYPHS[nextR] !== undefined) {
          const deg = sup ? parseFloat(sup) : parseFloat(raw);
          tokens.push({ type: "root", degree: deg, glyph: nextR });
          i = j + 1;
          continue;
        }
        // Обычное число; надстрочные после — степень
        tokens.push({ type: "num", value: parseFloat(raw), raw: raw });
        if (sup) i = j - sup.length; // откат, чтобы pushSuperscripts прочитал их как степень
        else i = j;
        pushSuperscripts();
        continue;
      }
      // Надстрочная цифра в начале выражения — степень корня: ³√27
      if (CALC_SUPERSCRIPTS[c] !== undefined) {
        let sup = "";
        let k = i;
        while (k < s.length && CALC_SUPERSCRIPTS[s[k]] !== undefined) { sup += CALC_SUPERSCRIPTS[s[k]]; k++; }
        const nextR = s[k];
        if (nextR && CALC_ROOT_GLYPHS[nextR] !== undefined) {
          tokens.push({ type: "root", degree: parseFloat(sup), glyph: nextR });
          i = k + 1;
          continue;
        }
        throw new Error("Надстрочная цифра без числа — используй обычное число: 2² или ³√27");
      }
      if (CALC_ROOT_GLYPHS[c] !== undefined) {
        const degree = CALC_ROOT_GLYPHS[c];
        tokens.push({ type: "id", value: degree === 2 ? "sqrt" : degree === 3 ? "cbrt" : "root4" });
        i++;
        continue;
      }
      if (c === "π" || c === "П") { tokens.push({ type: "id", value: "pi" }); i++; continue; }
      if (/[a-zA-Zа-яА-Я_]/.test(c)) {
        let j = i;
        while (j < s.length && /[a-zA-Zа-яА-Я_0-9]/.test(s[j])) j++;
        tokens.push({ type: "id", value: s.slice(i, j) });
        i = j;
        continue;
      }
      if ("+-*/^%!(),=?".indexOf(c) !== -1 || CALC_OP_GLYPHS[c] !== undefined) {
        if (c === "*" && s[i + 1] === "*") { tokens.push({ type: "op", value: "^" }); i += 2; continue; }
        const op = CALC_OP_GLYPHS[c] || c;
        if (op === "+" || op === "-" || op === "*" || op === "/" || op === "^" || op === "%" || op === "!") tokens.push({ type: "op", value: op });
        else if (op === "(") tokens.push({ type: "lparen", value: op });
        else if (op === ")") { tokens.push({ type: "rparen", value: op }); i++; pushSuperscripts(); continue; }
        else if (op === "=" || op === "?") { tokens.push({ type: "eof", value: "" }); i = s.length; continue; }
        else throw new Error("Запятая допустима только внутри числа (например 2,5)");
        i++;
        continue;
      }
      throw new Error("Непонятный символ: «" + c + "»");
    }
    tokens.push({ type: "eof", value: "" });
    return tokens;
  }

function calcParse(src) {
  const tokens = calcTokenize(src);
  let pos = 0;
  function peek() { return tokens[pos]; }
  function next() { return tokens[pos++]; }
  function eat(t) {
    const tok = next();
    if (tok.type !== t) throw new Error("Ожидалось «" + (t === "rparen" ? ")" : t === "lparen" ? "(" : t) + "»");
    return tok;
  }

  function parseExpr() {
    let left = parseTerm();
    while (peek().type === "op" && (peek().value === "+" || peek().value === "-")) {
      const op = next().value;
      const right = parseTerm();
      left = { type: "binary", op: op, left: left, right: right };
    }
    return left;
  }
  function parseTerm() {
    let left = parsePower();
    while (peek().type === "op" && (peek().value === "*" || peek().value === "/" || peek().value === "%")) {
      const op = next().value;
      const right = parsePower();
      left = { type: "binary", op: op, left: left, right: right };
    }
    return left;
  }
  function parsePower() {
    const left = parseUnary();
    if (peek().type === "op" && peek().value === "^") {
      next();
      const right = parsePower();
      return { type: "binary", op: "^", left: left, right: right };
    }
    return left;
  }
  function parseUnary() {
    if (peek().type === "op" && peek().value === "-") {
      next();
      return { type: "neg", operand: parseUnary() };
    }
    if (peek().type === "op" && peek().value === "+") {
      next();
      return parseUnary();
    }
    return parsePostfix();
  }
  function parsePostfix() {
    let node = parseAtom();
    while (peek().type === "op" && peek().value === "!") {
      next();
      node = { type: "fact", operand: node };
    }
    // Случай «n √…» через пробел — это умножение: 3 √27 = 3 × √27.
    // (Слитное «3√27» токенизатор уже понял как кубический корень.)
    if (node.type === "num" && !(node.steps && node.steps.length)) {
      const nx = peek();
      if (nx.type === "id" && (nx.value.toLowerCase() === "sqrt" || nx.value.toLowerCase() === "cbrt" || nx.value.toLowerCase() === "root4")) {
        const deg = nx.value.toLowerCase() === "sqrt" ? 2 : nx.value.toLowerCase() === "cbrt" ? 3 : 4;
        next();
        const operand = parseRootOperand();
        const right = { type: "fn", name: deg === 2 ? "sqrt" : deg === 3 ? "cbrt" : "rootn", arg: operand, degree: deg, glyph: true };
        return { type: "binary", op: "*", left: node, right: right };
      }
    }
    return node;
  }
  // Разбор операнда корня: n√ — применяем к следующему атому (число/скобка/id-константа),
  // с поддержкой знака минус: √-4, ∛-8, √(-4)
  function parseRootOperand() {
    const t = peek();
    if (t.type === "lparen") {
      next();
      const inner = parseExpr();
      eat("rparen");
      return { type: "group", inner: inner };
    }
    if (t.type === "op" && t.value === "-") {
      next();
      const operand = parseRootOperand();
      return { type: "neg", operand: operand };
    }
    if (t.type === "num") {
      next();
      return { type: "num", value: t.value, raw: t.raw };
    }
    if (t.type === "id" && (t.value.toLowerCase() === "pi" || t.value.toLowerCase() === "e")) {
      next();
      return { type: "num", value: t.value.toLowerCase() === "pi" ? Math.PI : Math.E, raw: t.value.toLowerCase() === "pi" ? "π" : "e" };
    }
    throw new Error("После знака корня нужно число, скобку или константу (например √144 или √(2+2))");
  }
  function parseAtom() {
    const t = next();
    if (t.type === "num") return { type: "num", value: t.value, raw: t.raw };
    if (t.type === "root") {
      const operand = parseRootOperand();
      const deg = t.degree;
      return { type: "fn", name: deg === 2 ? "sqrt" : deg === 3 ? "cbrt" : "rootn", arg: operand, degree: deg, glyph: true };
    }
    if (t.type === "id") {
      const name = t.value.toLowerCase();
      if (name === "pi") return { type: "num", value: Math.PI, raw: "π" };
      if (name === "e") return { type: "num", value: Math.E, raw: "e" };
      const fns = { sqrt: "sqrt", cbrt: "cbrt", root4: "rootn", sin: "sin", cos: "cos", tan: "tan", tg: "tan", ln: "ln", log: "log", lg: "log", abs: "abs", round: "round", floor: "floor", ceil: "ceil" };
      if (fns[name]) {
        if (peek().type === "lparen") {
          eat("lparen");
          const arg = parseExpr();
          eat("rparen");
          const deg = name === "root4" ? 4 : undefined;
          return { type: "fn", name: fns[name], arg: arg, degree: deg, glyph: name === "sqrt" || name === "cbrt" || name === "root4" };
        }
        // √ без скобок — применяем к следующему атому
        if (name === "sqrt" || name === "cbrt" || name === "root4" || name === "rootn") {
          const operand = parseRootOperand();
          return { type: "fn", name: fns[name], arg: operand, degree: name === "rootn" || name === "root4" ? 4 : undefined, glyph: true };
        }
        throw new Error("Функция " + t.value + " требует скобки: " + t.value + "(…)");
      }
      throw new Error("Неизвестное имя: «" + t.value + "» (доступны: pi, e, sqrt, cbrt, sin, cos, tan, ln, log, abs, round, floor, ceil)");
    }
    if (t.type === "lparen") {
      const inner = parseExpr();
      eat("rparen");
      return { type: "group", inner: inner };
    }
    if (t.type === "eof") throw new Error("Выражение не закончено (ожидалось число или скобка)");
    throw new Error("Ожидалось число или скобка");
  }

  const root = parseExpr();
  if (peek().type !== "eof") throw new Error("Лишний символ: «" + peek().value + "»");
  return root;
}

function calcFmtNum(x) {
  if (!isFinite(x)) throw new Error("Результат не является конечным числом");
  if (Object.is(x, -0)) x = 0;
  return String(Number(x.toPrecision(12)));
}

function calcOperandStr(n) {
  return n.steps && n.steps.length ? calcFmtNum(n.v) : n.expr;
}

function calcEval(node) {
  if (node.type === "num") return { v: node.value, expr: calcFmtNum(node.value), steps: [] };
  if (node.type === "group") return calcEval(node.inner);
  if (node.type === "neg") {
    const inner = calcEval(node.operand);
    return { v: -inner.v, expr: "-" + (inner.steps.length ? "(" + inner.expr + ")" : inner.expr), steps: inner.steps };
  }
  if (node.type === "fact") {
    const inner = calcEval(node.operand);
    const n = inner.v;
    if (!Number.isInteger(n) || n < 0) throw new Error("Факториал определён только для целых неотрицательных чисел");
    if (n > 170) throw new Error("Слишком большое число для факториала");
    let r = 1;
    for (let k = 2; k <= n; k++) r *= k;
    const sub = calcOperandStr(inner);
    return { v: r, expr: sub + "!", steps: inner.steps.concat(sub + "! = " + calcFmtNum(r)) };
  }
  if (node.type === "fn") {
    const arg = calcEval(node.arg);
    const x = arg.v;
    let v;
    const name = node.name;
    if (name === "sqrt") {
      if (x < 0) throw new Error("Квадратный корень из отрицательного числа не существует");
      v = Math.sqrt(x);
    } else if (name === "cbrt") {
      v = Math.cbrt(x);
    } else if (name === "rootn") {
      const deg = node.degree || 4;
      if (!Number.isInteger(deg) || deg < 2) throw new Error("Степень корня должна быть целым числом ≥ 2");
      if (x < 0 && deg % 2 === 0) throw new Error("Корень чётной степени из отрицательного числа не существует");
      v = x < 0 ? -Math.pow(-x, 1 / deg) : Math.pow(x, 1 / deg);
    } else if (name === "sin") v = Math.sin(x * Math.PI / 180);
    else if (name === "cos") v = Math.cos(x * Math.PI / 180);
    else if (name === "tan") v = Math.tan(x * Math.PI / 180);
    else if (name === "ln") { if (x <= 0) throw new Error("Логарифм определён только для положительных чисел"); v = Math.log(x); }
    else if (name === "log") { if (x <= 0) throw new Error("Логарифм определён только для положительных чисел"); v = Math.log10(x); }
    else if (name === "abs") v = Math.abs(x);
    else if (name === "round") v = Math.round(x);
    else if (name === "floor") v = Math.floor(x);
    else if (name === "ceil") v = Math.ceil(x);
    const sub = calcOperandStr(arg);
    const displayName = node.glyph
      ? (name === "sqrt" ? "√" : name === "cbrt" ? "∛" : name === "rootn" ? ((node.degree || 4) + "√") : name)
      : name;
    const display = displayName + "(" + sub + ")";
    return { v: v, expr: display, steps: arg.steps.concat(display + " = " + calcFmtNum(v)) };
  }
  if (node.type === "binary") {
    const l = calcEval(node.left);
    const r = calcEval(node.right);
    const steps = l.steps.concat(r.steps);
    const opDisplay = { "+": " + ", "-": " - ", "*": " × ", "/": " ÷ ", "^": " ^ ", "%": " % " }[node.op] || " " + node.op + " ";
    let v;
    if (node.op === "+") v = l.v + r.v;
    else if (node.op === "-") v = l.v - r.v;
    else if (node.op === "*") v = l.v * r.v;
    else if (node.op === "/") {
      if (r.v === 0) throw new Error("Деление на ноль невозможно");
      v = l.v / r.v;
    } else if (node.op === "^") v = Math.pow(l.v, r.v);
    else if (node.op === "%") {
      if (r.v === 0) throw new Error("Деление на ноль невозможно (остаток)");
      v = l.v % r.v;
    }
    const sub = calcOperandStr(l) + opDisplay + calcOperandStr(r);
    steps.push(sub + " = " + calcFmtNum(v));
    return { v: v, expr: sub, steps: steps };
  }
  throw new Error("Внутренняя ошибка калькулятора");
}

function calcSolve(input) {
  try {
    const root = calcParse(input);
    const res = calcEval(root);
    return { ok: true, steps: res.steps, answer: calcFmtNum(res.v) };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// Короткий кеш результатов поиска в открытых каналах в пределах одного экземпляра бота.
const musicSearchCache = new Map();

export default async function handler(req, res) {
  const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || "";
  const GAMES_URL = process.env.GAMES_URL;
  const MUSIC_URL = process.env.MUSIC_URL || "https://coderion31.github.io/xindex-music/";

  if (!TELEGRAM_TOKEN) {
    res.status(500).json({ ok: false, error: "TELEGRAM_TOKEN not set" });
    return;
  }

  if (req.method === "GET") {
    res.status(200).send("NovaAI Bot webhook is running.");
    return;
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ ok: false });
  }
  // Только короткоживущие данные соединения. Пользовательская сессия хранится на ПК.
  const deviceHash = process.env.MUSIC_DEVICE_HASH;
  const relayCache = deviceHash && getCache({ namespace: "xindex-music-" + deviceHash.slice(0, 20) });
  const deviceHeader = req.headers?.["x-xindex-device"];
  if (deviceHeader !== undefined) {
    if (!deviceHash || typeof deviceHeader !== "string" ||
        createHash("sha256").update(deviceHeader).digest("hex") !== deviceHash) {
      return res.status(403).json({ ok: false });
    }
    const id = req.body?.id;
    if (!Number.isSafeInteger(id) || id < 1 || typeof req.body.online !== "boolean") {
      return res.status(400).json({ ok: false });
    }
    if (req.body.online) {
      await relayCache.set("online", id, { ttl: 100 });
      if (await relayCache.get("online") !== id) return res.status(503).json({ ok: false });
    } else if (await relayCache.get("online") === id) {
      await relayCache.delete("online");
    }
    return res.status(200).json({ ok: true });
  }
  const secret = process.env.BOT_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ ok: false });
  if (req.headers?.["x-telegram-bot-api-secret-token"] !== secret) {
    return res.status(403).json({ ok: false });
  }

  let update;
  try {
    update = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    if (!update || !Number.isSafeInteger(update.update_id)) {
      return res.status(400).json({ ok: false, error: "invalid update" });
    }
  } catch (e) {
    res.status(400).json({ ok: false, error: "bad json" });
    return;
  }

  const chatId =
    (update.message && update.message.chat && update.message.chat.id) ||
    update.edited_message?.chat?.id ||
    (update.callback_query && update.callback_query.message && update.callback_query.message.chat && update.callback_query.message.chat.id);

  if (!chatId) {
    res.status(200).json({ ok: true });
    return;
  }

  async function tgSend(extra) {
    const r = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ chat_id: chatId, parse_mode: "HTML" }, extra))
    });
    return r.json();
  }

  // ---------- /NovaAI Calculator <пример> : калькулятор с пошаговым решением ----------
  async function handleCalc(message) {
    const text = message && message.text ? String(message.text) : "";
    const m = text.match(/^\/novaai\s+calculator(?:\s+([\s\S]+))?$/i);
    if (!m) return null;

    const helpText =
      "🧮 <b>NovaAI Calculator</b>\n\n" +
      "Напиши пример как обычный человек — я решу и объясню шаги:\n" +
      "• <code>/NovaAI Calculator 2+2*2</code>\n" +
      "• <code>/NovaAI Calculator 5²+√144</code>\n" +
      "• <code>/NovaAI Calculator ∛27+√16</code>\n\n" +
      "<b>Просто и по-человечески:</b>\n" +
      "• Степень — надстрочно: <code>5²</code>, <code>10³</code>, <code>(2+3)²</code> (или через ^: <code>5^2</code>)\n" +
      "• Квадратный корень — <code>√144</code>\n" +
      "• Кубический — <code>∛27</code> или слитно <code>3√27</code>, четвёртый — <code>∜16</code> или <code>4√16</code>\n" +
      "• Можно и надстрочно перед знаком: <code>³√27</code>, <code>⁴√16</code>\n" +
      "• Умножение/деление — <code>×</code> <code>÷</code> или <code>*</code> <code>/</code>, минус <code>−</code> или <code>-</code>\n" +
      "• Ещё: <code>%</code>, <code>!</code> (факториал), скобки, запятые (<code>2,5</code>), функции <code>sin cos tan ln log abs</code>\n\n" +
      "Объясню решение по шагам — просто напиши пример.";

    const expr = m[1] ? m[1].trim() : "";
    if (!expr) {
      await tgSend({ text: helpText });
      return { ok: true };
    }

    const result = calcSolve(expr);
    if (!result.ok) {
      const err = String(result.error || "");
      let hint = "";
      if (err.indexOf("Непонятный символ") !== -1) {
        const ch = (err.match(/«(.)»/) || [])[1] || "?";
        hint = "Похоже, символ «" + ch + "» я не знаю. Напиши проще: степени через ^ (5^2), корень через √ (√144) или звёздочку * для умножения.";
      } else if (err.indexOf("Квадратный корень из отрицательного") !== -1) {
        hint = "Квадратный корень из отрицательного числа не считается. Если нужен кубический — напиши ∛ или 3 перед √: ∛-8 = -2.";
      } else if (err.indexOf("Деление на ноль") !== -1) {
        hint = "На ноль делить нельзя. Проверь пример.";
      } else if (err.indexOf("После знака корня") !== -1) {
        hint = "После √ напиши число или возьми в скобки: √144 или √(2+2).";
      } else if (err.indexOf("Ожидалось") !== -1 || err.indexOf("не закончено") !== -1) {
        hint = "Похоже, в примере не хватает скобки или числа.";
      } else if (err.indexOf("Неизвестное имя") !== -1) {
        hint = "Я понимаю числа и знаки + - * / ( ) ^ √; буквенные функции — только sin cos tan ln log abs. Пример: /NovaAI Calculator 2+2*2";
      }
      await tgSend({
        text: "⚠️ Не смог решить: <code>" + escapeHtml(expr) + "</code>\n\n" +
          "<b>Почему:</b> " + escapeHtml(err) +
          (hint ? "\n\n💡 " + hint : "") +
          "\n\nНапиши /NovaAI Calculator — покажу, как писать примеры."
      });
      return { ok: true };
    }

    const lines = ["🧮 <b>Решение:</b> <code>" + escapeHtml(expr) + "</code>"];
    if (result.steps && result.steps.length) {
      lines.push("");
      lines.push("📝 <b>По шагам:</b>");
      result.steps.forEach(function (s, i) {
        lines.push((i + 1) + ". <code>" + escapeHtml(s) + "</code>");
      });
    }
    lines.push("");
    lines.push("✅ <b>Ответ:</b> <code>" + escapeHtml(result.answer) + "</code>");
    await tgSend({ text: lines.join("\n") });
    return { ok: true };
  }

  // ---------- /NovaAI Pictures / Video / Edit : мультимедиа-генерация через Pollinations ----------
  // Картинки работают и без ключа (бесплатный режим, с водяным знаком).
  // Видео и редактирование требуют API-ключ (env POLLINATIONS_KEY), иначе бот честно объяснит.
  async function translateRuToEn(text) {
    try {
      const r = await fetch(
        "https://translate.googleapis.com/translate_a/single?client=gtx&sl=ru&tl=en&dt=t&q=" + encodeURIComponent(text),
        { headers: { "User-Agent": "Mozilla/5.0 NovaAIBot" } }
      );
      if (!r.ok) return null;
      const j = await r.json();
      if (j && j[0] && j[0][0] && j[0][0][0]) {
        const tr = String(j[0][0][0]).trim();
        return tr || null;
      }
      return null;
    } catch (e) { return null; }
  }

  function hasPollinationsKey() {
    return !!(process.env.POLLINATIONS_KEY && String(process.env.POLLINATIONS_KEY).trim());
  }

  async function sendMediaFile(kind, blob, filename, caption) {
    const fd = new FormData();
    fd.append("chat_id", String(chatId));
    if (caption) fd.append("caption", caption);
    fd.append(kind === "video" ? "video" : "photo", blob, filename);
    const sendR = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/send" + (kind === "video" ? "Video" : "Photo"), {
      method: "POST",
      body: fd
    }).catch(function () { return null; });
    const sj = sendR ? await sendR.json().catch(function () { return null; }) : null;
    return sj;
  }

  function clipieMedia() {
    return createClipie({
      telegramToken: TELEGRAM_TOKEN, chatId, updateId: update.update_id,
      say: tgSend, defer: waitUntil,
      cache: getCache({ namespace: "xindex-clipie-" + TELEGRAM_TOKEN.split(":")[0] })
    });
  }

  async function handlePictures(message) {
    const msgText = message && message.text ? String(message.text) : "";
    const m = msgText.match(/^\/novaai\s+pictures?(?:\s+([\s\S]+))?$/i);
    if (!m) return null;

    const prompt = m[1] ? m[1].trim() : "";
    if (!prompt) {
      await tgSend({
        text: "🎨 <b>NovaAI Pictures</b>\n\n" +
          "Напиши, что сгенерировать, после команды:\n" +
          "• <code>/NovaAI Pictures лес зимой</code>\n" +
          "• <code>/NovaAI Pictures кот в шляпе</code>\n" +
          "• <code>/NovaAI Pictures космический корабль</code>\n\n" +
          "Могу сгенерировать почти всё — просто опиши словами."
      });
      return { ok: true };
    }

    if (clipieConfigured()) return clipieMedia().queue("image", prompt, message);
    await tgSend({ text: "🎨 Генерирую картинку…" }).catch(function () { return null; });

    // Русский запрос переводим на английский — так генератор понимает точнее
    let genPrompt = prompt;
    const en = await translateRuToEn(prompt);
    if (en) genPrompt = en;

    try {
      const MAX_TRY = 3;
      let lastErr = "";
      let blob = null;
      for (let attempt = 1; attempt <= MAX_TRY; attempt++) {
        // С ключом — качественные модели и без водяного знака; без ключа — бесплатный режим (сознательно оставляем nologo=true)
        let url;
        if (hasPollinationsKey()) {
          url = "https://gen.pollinations.ai/image/" + encodeURIComponent(genPrompt) +
            "?model=black-forest-labs/flux.1-schnell&width=1024&height=1024&seed=" + Math.floor(Math.random() * 100000) +
            "&key=" + encodeURIComponent(String(process.env.POLLINATIONS_KEY).trim());
        } else {
          url = "https://image.pollinations.ai/prompt/" + encodeURIComponent(genPrompt) +
            "?nologo=true&width=512&height=512&seed=" + Math.floor(Math.random() * 100000);
        }
        try {
          const imgResp = await fetch(url, { headers: { "User-Agent": "NovaAIBot/1.0 (Telegram)" }, redirect: "follow" });
          if (!imgResp || !imgResp.ok) {
            lastErr = "HTTP " + (imgResp && imgResp.status || "нет ответа");
            if (attempt < MAX_TRY) { await new Promise(r => setTimeout(r, 2500)); }
            continue;
          }
          const b = await imgResp.blob();
          if (!b || b.size < 1000) {
            lastErr = "пустая картинка";
            if (attempt < MAX_TRY) { await new Promise(r => setTimeout(r, 2500)); }
            continue;
          }
          blob = b;
          break;
        } catch (e2) {
          lastErr = String(e2 && e2.message || e2);
          if (attempt < MAX_TRY) { await new Promise(r => setTimeout(r, 2500)); }
        }
      }

      if (!blob) {
        let extra = "";
        if (!hasPollinationsKey()) {
          extra = "\n\n💡 Без ключа генерация ограничена (водяной знак, очередь). Чтобы получать картинки без знака и быстрее — нужен ключ Pollinations (env POLLINATIONS_KEY).";
        }
        await tgSend({
          text: "⚠️ Не получилось сгенерировать картинку (" + lastErr + ").\n" +
            "Сервис генерации иногда занят — попробуй через минуту или напиши запрос проще." + extra
        }).catch(function () { return null; });
        return { ok: true };
      }

      const sj = await sendMediaFile("photo", blob, "image.jpg", "🎨 " + prompt);
      if (sj && sj.ok) {
        return { ok: true };
      }
      const sendErr = (sj && sj.description) || "unknown";
      await tgSend({
        text: "Картинка готова, но Telegram не смог её отправить (" + sendErr + ").\nВот ссылка: " + (hasPollinationsKey() ? "https://gen.pollinations.ai/image/" + encodeURIComponent(genPrompt) + "?model=black-forest-labs/flux.1-schnell" : "https://image.pollinations.ai/prompt/" + encodeURIComponent(genPrompt) + "?nologo=true&width=512&height=512")
      }).catch(function () { return null; });
      return { ok: true };
    } catch (e) {
      await tgSend({ text: "Ошибка генерации: " + String(e && e.message || e) }).catch(function () { return null; });
      return { ok: true };
    }
  }

  // ---------- /NovaAI Video <описание> : текст → видео ----------
  async function handleVideo(message) {
    const msgText = message && message.text ? String(message.text) : "";
    const m = msgText.match(/^\/novaai\s+video(?:\s+([\s\S]+))?$/i);
    if (!m) return null;

    const prompt = m[1] ? m[1].trim() : "";
    if (!prompt) {
      await tgSend({
        text: "🎬 <b>NovaAI Video</b>\n\n" +
          "Напиши, что снять, после команды:\n" +
          "• <code>/NovaAI Video кот идёт по снегу</code>\n" +
          "• <code>/NovaAI Video закат на море</code>\n" +
          "• <code>/NovaAI Video робот танцует</code>\n\n" +
          "Сгенерирую короткое видео по описанию."
      });
      return { ok: true };
    }

    if (clipieConfigured()) return clipieMedia().queue("video", prompt, message);
    if (!hasPollinationsKey()) {
      await tgSend({
        text: "🎬 <b>NovaAI Video</b>\n\n" +
          "Видео-генерация требует API-ключ (бесплатно без ключа Pollinations видео не генерирует).\n\n" +
          "Получи ключ на enter.pollinations.ai и добавь его в переменную <code>POLLINATIONS_KEY</code> — после этого /NovaAI Video заработает."
      });
      return { ok: true };
    }

    await tgSend({ text: "🎬 Генерирую видео (это может занять до минуты)…" }).catch(function () { return null; });

    let genPrompt = prompt;
    const en = await translateRuToEn(prompt);
    if (en) genPrompt = en;
    const key = String(process.env.POLLINATIONS_KEY).trim();

    try {
      const url = "https://gen.pollinations.ai/video/" + encodeURIComponent(genPrompt) +
        "?model=google/veo-3.1-fast&duration=4&key=" + encodeURIComponent(key);
      const vidResp = await fetch(url, { headers: { "User-Agent": "NovaAIBot/1.0 (Telegram)" }, redirect: "follow" });
      if (!vidResp || !vidResp.ok) {
        let errText = "HTTP " + (vidResp && vidResp.status || "нет ответа");
        try { const ej = await vidResp.json(); if (ej && ej.error && ej.error.message) errText = String(ej.error.message); } catch (e) {}
        await tgSend({ text: "⚠️ Не получилось сгенерировать видео (" + errText + ").\nПроверь ключ POLLINATIONS_KEY или попробуй позже." }).catch(function () { return null; });
        return { ok: true };
      }
      const blob = await vidResp.blob();
      if (!blob || blob.size < 1000) {
        await tgSend({ text: "Видео пустое — попробуй ещё раз." }).catch(function () { return null; });
        return { ok: true };
      }

      const sj = await sendMediaFile("video", blob, "video.mp4", "🎬 " + prompt);
      if (sj && sj.ok) {
        return { ok: true };
      }
      const sendErr = (sj && sj.description) || "unknown";
      await tgSend({ text: "Видео готово, но Telegram не смог его отправить (" + sendErr + ").\nВот ссылка: " + url }).catch(function () { return null; });
      return { ok: true };
    } catch (e) {
      await tgSend({ text: "Ошибка видео: " + String(e && e.message || e) }).catch(function () { return null; });
      return { ok: true };
    }
  }

  // ---------- /NovaAI Edit <что изменить> : редактирование приложенной картинки ----------
  async function handleEdit(message) {
    const msgText = message.caption || message.text || "";
    const m = msgText.match(/^\/novaai\s+edit(?:\s+([\s\S]+))?$/i);
    if (!m) return null;

    const prompt = m[1] ? m[1].trim() : "";
    if (!prompt) {
      await tgSend({
        text: "✏️ <b>NovaAI Edit</b>\n\n" +
          "Отправь <b>картинку</b> с подписью:\n" +
          "<code>/NovaAI Edit добавь луну</code>\n" +
          "или\n" +
          "<code>/NovaAI Edit убери предмет с фона</code>\n\n" +
          "Прикрепи фото к сообщению — я отредактирую его по твоей инструкции."
      });
      return { ok: true };
    }

    // Нужна приложенная картинка от пользователя
    const photo = message.photo?.at(-1) || (clipieConfigured() ? message.reply_to_message?.photo?.at(-1) : null);
    if (!photo) {
      await tgSend({
        text: "✏️ Чтобы отредактировать картинку, <b>прикрепи её к сообщению</b> вместе с командой:\n" +
          "<code>/NovaAI Edit добавь луну</code>\n\n(сейчас я вижу только текст, без фото)"
      });
      return { ok: true };
    }

    if (clipieConfigured()) return clipieMedia().queue("image", prompt, message, photo);
    if (!hasPollinationsKey()) {
      await tgSend({
        text: "✏️ Редактирование картинок требует API-ключ (бесплатно без ключа Pollinations редактирование не работает).\n\n" +
          "Получи ключ на enter.pollinations.ai и добавь его в переменную <code>POLLINATIONS_KEY</code>."
      });
      return { ok: true };
    }

    await tgSend({ text: "✏️ Редактирую картинку…" }).catch(function () { return null; });
    const key = String(process.env.POLLINATIONS_KEY).trim();

    try {
      // Скачиваем присланное фото из Telegram
      const fileR = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/getFile?file_id=" + photo.file_id)
        .catch(function () { return null; });
      const fj = fileR ? await fileR.json().catch(function () { return null; }) : null;
      if (!fj || !fj.ok || !fj.result || !fj.result.file_path) {
        await tgSend({ text: "Не смог получить приложенное фото." }).catch(function () { return null; });
        return { ok: true };
      }
      const fileUrl = "https://api.telegram.org/file/bot" + TELEGRAM_TOKEN + "/" + fj.result.file_path;
      const imgResp = await fetch(fileUrl).catch(function () { return null; });
      if (!imgResp || !imgResp.ok) {
        await tgSend({ text: "Не смог скачать фото из Telegram." }).catch(function () { return null; });
        return { ok: true };
      }
      const imgBlob = await imgResp.blob();

      // Отправляем на редактирование (image + prompt)
      const fd = new FormData();
      fd.append("image", imgBlob, "source.jpg");
      fd.append("prompt", prompt);
      const editResp = await fetch("https://gen.pollinations.ai/v1/images/edits?model=black-forest-labs/flux-3-image&key=" + encodeURIComponent(key), {
        method: "POST",
        headers: { "User-Agent": "NovaAIBot/1.0 (Telegram)" },
        body: fd
      }).catch(function () { return null; });
      if (!editResp || !editResp.ok) {
        let errText = "HTTP " + (editResp && editResp.status || "нет ответа");
        try { const ej = await editResp.json(); if (ej && ej.error && ej.error.message) errText = String(ej.error.message); } catch (e) {}
        await tgSend({ text: "⚠️ Не получилось отредактировать (" + errText + ").\nПроверь ключ POLLINATIONS_KEY или попробуй позже." }).catch(function () { return null; });
        return { ok: true };
      }

      let resultBlob;
      // OpenAI-совместимый эндпоинт может вернуть JSON с b64_json
      if ((editResp.headers.get("content-type") || "").indexOf("application/json") !== -1) {
        const jr = await editResp.json().catch(function () { return null; });
        let b64 = "";
        if (jr && jr.data && jr.data[0]) b64 = jr.data[0].b64_json || "";
        if (b64) {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let bi = 0; bi < bin.length; bi++) bytes[bi] = bin.charCodeAt(bi);
          resultBlob = new Blob([bytes], { type: "image/jpeg" });
        }
      } else {
        resultBlob = await editResp.blob();
      }
      if (!resultBlob || resultBlob.size < 1000) {
        await tgSend({ text: "Результат редактирования пустой — попробуй ещё раз." }).catch(function () { return null; });
        return { ok: true };
      }

      const sj = await sendMediaFile("photo", resultBlob, "edit.jpg", "✏️ " + prompt);
      if (sj && sj.ok) {
        return { ok: true };
      }
      const sendErr = (sj && sj.description) || "unknown";
      await tgSend({ text: "Готово, но Telegram не смог отправить результат (" + sendErr + ")." }).catch(function () { return null; });
      return { ok: true };
    } catch (e) {
      await tgSend({ text: "Ошибка редактирования: " + String(e && e.message || e) }).catch(function () { return null; });
      return { ok: true };
    }
  }

  // ---------- /NovaAI <запрос> : поиск по Википедии ----------
  // Текст приветствия / перечня всех функций
  function welcomeKeyboard() {
    const buttons = [];
    if (GAMES_URL) buttons.push({ text: "🎮 Игры", url: GAMES_URL });
    buttons.push({ text: "🎵 Музыка", url: MUSIC_URL });
    return { inline_keyboard: [buttons, [{ text: "ℹ️ О сервисах", callback_data: "about" }]] };
  }

  function novaWelcomeText() {
    return (
      "👋 <b>Привет! Я NovaAI Bot</b> — твой универсальный помощник в Telegram!\n\n" +
      "Что я умею:\n" +
      "🎵 <code>/NovaAI Music</code> — поиск треков в Telegram по названию или исполнителю\n" +
      "🧮 <code>/NovaAI Calculator</code> <i>пример</i> — решу пример с объяснением по шагам (например: /NovaAI Calculator 2+2*2)\n" +
      "🎨 <code>/NovaAI Pictures</code> <i>опиши</i> — сгенерирую картинку (например: /NovaAI Pictures лес зимой)\n" +
      "🎬 <code>/NovaAI Video</code> <i>опиши</i> — сгенерирую видео (например: /NovaAI Video закат на море)\n" +
      "✏️ <code>/NovaAI Edit</code> <i>что изменить</i> — отредактирую приложенное фото (нужно фото + команда)\n" +
      "📚 <code>/NovaAI</code> <i>вопрос</i> — найду ответ (например: /NovaAI холодная война)\n" +
      "🛡️ <code>/NovaAI admin</code> — админ-модерация группы (для админов)\n" +
      "📨 Любое сообщение в личку — перешлю в настроенный чат\n\n" +
      "Нажми /start или напиши /NovaAI start — и я снова всё расскажу."
    );
  }

  async function handleNova(text) {
    const m = text.match(/^\/novaai(?:\s+([\s\S]+))?$/i);
    if (!m) return null;
    const query = m[1] ? m[1].trim() : "";
    // /NovaAI start (или help/помощь) — поздороваться и рассказать о функциях
    if (/^(start|старт|help|помощь|справка|команды|menu|меню)$/i.test(query)) {
      await tgSend({ text: novaWelcomeText(), reply_markup: welcomeKeyboard() });
      return { ok: true };
    }
    if (!query) {
      await tgSend({ text: "Напиши вопрос после команды.\nПример: /NovaAI холодная война\nА /NovaAI start — приветствие и список функций." });
      return { ok: true };
    }

    try {
      // Поиск по Википедии
      const enc = encodeURIComponent(query);
      const searchRes = await fetch(
        "https://ru.wikipedia.org/w/api.php?action=query&list=search&srsearch=" + enc +
        "&srlimit=3&format=json&origin=*&utf8=1",
        { headers: { "User-Agent": "NovaAIBot/1.0 (Telegram)" } }
      );
      const searchJson = await searchRes.json();
      const hits = searchJson && searchJson.query && searchJson.query.search ? searchJson.query.search : [];
      if (!hits.length) {
        await tgSend({ text: "Ничего не нашёл по запросу: " + escapeHtml(query) + ".\nПопробуй другую формулировку." });
        return { ok: true };
      }

      const topTitle = hits[0].title;
      const extractRes = await fetch(
        "https://ru.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&titles=" +
        encodeURIComponent(topTitle) + "&format=json&origin=*&utf8=1&exintro=1&exlimit=1",
        { headers: { "User-Agent": "NovaAIBot/1.0 (Telegram)" } }
      );
      const extractJson = await extractRes.json();
      const pages = extractJson && extractJson.query && extractJson.query.pages ? extractJson.query.pages : {};
      let extract = "";
      for (const k in pages) { if (pages[k] && pages[k].extract) { extract = pages[k].extract; break; } }

      // Короткий ответ, но не обрываем на полуслове — по предложениям
      const wikiLink = "https://ru.wikipedia.org/wiki/" + encodeURIComponent(topTitle.replace(/ /g, "_"));
      let answer = "<b>" + escapeHtml(topTitle) + "</b>\n";
      if (extract) {
        const clean = extract.trim().replace(/\s+/g, " ");
        // Разбиваем на предложения (сохраняя знаки препинания)
        const sentences = clean.match(/[^.!?]+[.!?]+/g) || [clean];
        let picked = "";
        for (const s of sentences) {
          const candidate = (picked ? picked + " " : "") + s.trim();
          if (candidate.length <= 320) {
            picked = candidate;
          } else {
            break;
          }
        }
        if (!picked) {
          // Очень длинное первое предложение — режем в его пределах по слову
          picked = clean.slice(0, 300).replace(/\s+\S*$/, "");
        }
        answer += escapeHtml(picked);
      } else {
        answer += escapeHtml(wikiLink);
      }

      await tgSend({ text: answer });
      return { ok: true };
    } catch (e) {
      const fallback = "Ошибка при поиске: " + String(e && e.message || e);
      await tgSend({ text: fallback }).catch(function () { return null; });
      return { ok: true };
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // ---------- Администрирование чатов: авто-модерация мата, предупреждения, мут/бан ----------
  // Бот сам знает типовые маты/грубости (встроенный словарь) и включает модерацию автоматически.
  // Админы могут добавлять свои слова через /NovaAI admin add и отключать через /NovaAI admin off.
  // Эскалация: 1–2 предупреждения → мут 3 часа → бан 1 день → бан 7 дней → бан 30 дней → вечный.
  const MOD_PENALTIES = [
    { warn: 3, type: "mute", hours: 3, label: "мут на 3 часа" },
    { warn: 4, type: "ban", days: 1, label: "бан на 1 день" },
    { warn: 5, type: "ban", days: 7, label: "бан на 7 дней" },
    { warn: 6, type: "ban", days: 30, label: "бан на 30 дней" },
    { warn: 7, type: "ban", days: 0, label: "вечный бан" }
  ];

  const CYRILLIC_LOOKALIKES = { a: "а", b: "в", c: "с", e: "е", h: "н", k: "к", m: "м",
    o: "о", p: "р", t: "т", x: "х", y: "у" };
  const OBSCENE_WORD = /^(?:(?:на|по|не|ни|о|до)?ху(?:й|я|е|и|ю)(?:[а-я]{0,12})|(?:о|а)ху[еия][а-я]{0,12}|(?:за|на|вы|про|от|подъ|объ|у|пере|разъ|по|до|съ|расп)?(?:пизд|долбоеб|долбаеб)[а-я]{0,13}|бля(?:д[а-я]{0,12}|ть)?|(?:за|на|вы|про|отъ?|подъ|объ|у|пере|разъ|по|до|съ)?еб(?:[а-я]{0,1}|а[а-я]{0,11}|ну[а-я]{0,11}|л[а-я]{0,9}|уч[а-я]{0,9})|пздц|муд(?:ак|ач|ил)[а-я]{0,10}|г[ао]ндо[нш][а-я]{0,10}|пид[ао]р[а-я]{0,10}|шлюх[а-я]{0,10}|проститутк[а-я]{0,9}|сук(?:а|и|у|ой|ам|ами|е)?|падл(?:а|ы|у|ой)?|твар(?:ь|и|ью|ям)|сволоч(?:ь|и|ью)|гад(?:а|у|ом|ы)?|козел|осел|петух(?:а|у|и|ом|ов)?|дебил[а-я]{0,9}|идиот[а-я]{0,9}|кретин[а-я]{0,9}|имбецил[а-я]{0,9}|охрен[а-я]{0,9}|офиге[а-я]{0,9}|афуе[а-я]{0,9}|нахер|нафиг|пофиг|похер|хер(?:ня|ню|ом|а|у|ов[а-я]*)?|хрен(?:а|у|ом)?|жоп(?:а|у|е|ы|ой)|фигн(?:я|ю|е|и))$/u;
  const CENSORED_WORD = /^(?:(?:на|по)?х\*+(?:й|я|е|и|ю)(?:ня)?|х[уе]\*+(?:й|я|и)?|бл\*+д[ьия]?|п[и*]\*+зд[ауы]?|еб\*+н[а-я]*|муд\*+к|сук\*+|нах\*+р)$/u;

  function normalizeModerationText(text) {
    return text.normalize("NFKC").toLowerCase().replace(/ё/g, "е").replace(/\p{Cf}/gu, "");
  }

  function normalizeMixedWord(word) {
    return /[а-я]/u.test(word) ? word.replace(/[abcehkmoptxy]/g, letter => CYRILLIC_LOOKALIKES[letter]) : word;
  }

  function visibleWords(message) {
    const raw = message.text || message.caption || "";
    const entities = message.text ? message.entities : message.caption_entities;
    const excluded = (entities || []).filter(entity => ["url", "mention", "email", "phone_number", "code", "pre", "blockquote", "expandable_blockquote"].includes(entity.type));
    // Смещения Telegram относятся к UTF-16. Маскируем их до нормализации текста.
    let text = raw.split("");
    for (const entity of excluded) {
      text.fill(" ", entity.offset, entity.offset + entity.length);
    }
    return text.join("")
      .replace(/(?:https?:\/\/|tg:\/\/|www\.|(?:t\.me|telegram\.me|wa\.me|vk\.com)\/)\S+/gi, " ")
      .replace(/(?:@[\w]{3,}|[\w.+-]+@[\w.-]+\.[a-z]{2,})/gi, " ");
  }

  function modChatState(st, chatId) {
    st.mod = st.mod || {};
    if (!st.mod[chatId]) st.mod[chatId] = { enabled: true, words: [], users: {} };
    return st.mod[chatId];
  }

  function modUserState(cs, userId) {
    cs.users = cs.users || {};
    if (!cs.users[userId]) cs.users[userId] = { warn: 0 };
    return cs.users[userId];
  }

  async function isChatAdmin(chatId, userId) {
    try {
      // Сначала проверяем по списку админов чата (Telegram)
      const r = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/getChatAdministrators", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId })
      }).catch(function () { return null; });
      if (!r) return null;
      const j = await r.json().catch(function () { return null; });
      if (j && j.ok && j.result) {
        return j.result.some(function (a) { return a && a.user && String(a.user.id) === String(userId); });
      }
      return null;
    } catch (e) { return null; }
  }

  async function tgRestrict(chatId, userId, untilUnix) {
    return fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/restrictChatMember", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        user_id: userId,
        until_date: untilUnix,
        permissions: {
          can_send_messages: false,
          can_send_audios: false,
          can_send_documents: false,
          can_send_photos: false,
          can_send_videos: false,
          can_send_video_notes: false,
          can_send_voice_notes: false,
          can_send_polls: false,
          can_send_other_messages: false,
          can_add_web_page_previews: false
        }
      })
    }).catch(function () { return null; });
  }

  async function tgBan(chatId, userId, untilUnix) {
    return fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/banChatMember", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, user_id: userId, until_date: untilUnix })
    }).catch(function () { return null; });
  }

  // Снять мут: вернуть пользователю все права
  async function tgUnmute(chatId, userId) {
    return fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/restrictChatMember", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        user_id: userId,
        permissions: { can_send_messages: true, can_send_media_messages: true, can_send_other_messages: true, can_add_web_page_previews: true }
      })
    }).catch(function () { return null; });
  }

  // Разбанить: снять бан (Telegram требует вызов unban даже после временного бана)
  async function tgUnban(chatId, userId) {
    return fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/unbanChatMember", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, user_id: userId, only_if_banned: true })
    }).catch(function () { return null; });
  }

  function modFindBadWord(text, words) {
    const normalized = normalizeModerationText(text);
    for (const token of normalized.matchAll(/[\p{L}\p{N}*]+/gu)) {
      // Сопоставляем каждое слово отдельно, сохраняя гласные и границы слов.
      const word = normalizeMixedWord(token[0]).replace(/([а-я])\1+/g, "$1");
      if (CENSORED_WORD.test(word) || OBSCENE_WORD.test(word.replace(/^\*+|\*+$/g, ""))) {
        return token[0];
      }
    }
    for (const item of words || []) {
      const word = normalizeModerationText(String(item || "").trim());
      if (word && normalized.includes(word)) return word;
    }
    return null;
  }

  async function handleAdminCommand(message) {
    const msgText = message && message.text ? String(message.text) : "";
    const m = msgText.match(/^\/novaai\s+admin(?:\s+([\s\S]+))?$/i);
    if (!m) return null;
    const rest = (m[1] || "").trim();
    const chat = message.chat || {};
    const from = message.from || {};
    // Только группы и админы
    if (chat.type === "private") {
      await tgSend({ text: "Команда /NovaAI admin работает только в группах, где я админ." }).catch(function () { return null; });
      return { ok: true };
    }
    const chatId = String(chat.id);
    if (!(await isChatAdmin(chatId, from.id))) {
      await tgSend({ text: "⛔ Эта команда только для админов группы." }).catch(function () { return null; });
      return { ok: true };
    }

    const st = await stateRead();
    const cs = modChatState(st, chatId);
    const parts = rest.split(/\s+/);
    const sub = (parts[0] || "").toLowerCase();

    if (sub === "on") {
      cs.enabled = true;
      await stateWrite(st);
      await tgSend({ text: "🛡️ Модерация включена. Проверь настройки командой /NovaAI admin list." }).catch(function () { return null; });
      return { ok: true };
    }
    if (sub === "off") {
      cs.enabled = false;
      await stateWrite(st);
      await tgSend({ text: "🛡️ Модерация выключена." }).catch(function () { return null; });
      return { ok: true };
    }
    if (sub === "ads") {
      const setting = parts[1]?.toLowerCase();
      if (setting === "on" || setting === "off") {
        cs.adsEnabled = setting === "on";
        await stateWrite(st);
      }
      const status = cs.adsEnabled === false ? "выключено" : "включено";
      await tgSend({
        text: "Распознавание рекламы " + status + (cs.enabled ? "." : ". Общая модерация чата выключена.") +
          "\nКоманды: <code>/NovaAI admin ads on</code> и <code>/NovaAI admin ads off</code>."
      }).catch(() => null);
      return { ok: true };
    }
    if (sub === "add") {
      const word = parts.slice(1).join(" ").trim().toLowerCase();
      if (!word) {
        await tgSend({ text: "Напиши слово после add: <code>/NovaAI admin add дурак</code>" }).catch(function () { return null; });
        return { ok: true };
      }
      if (cs.words.indexOf(word) === -1) cs.words.push(word);
      await stateWrite(st);
      await tgSend({ text: "➕ Добавил слово: <code>" + escapeHtml(word) + "</code>. Сейчас в списке: " + cs.words.length }).catch(function () { return null; });
      return { ok: true };
    }
    if (sub === "remove") {
      const word = parts.slice(1).join(" ").trim().toLowerCase();
      const idx = cs.words.indexOf(word);
      if (idx === -1) {
        await tgSend({ text: "Такого слова нет в списке." }).catch(function () { return null; });
        return { ok: true };
      }
      cs.words.splice(idx, 1);
      await stateWrite(st);
      await tgSend({ text: "➖ Убрал слово: <code>" + escapeHtml(word) + "</code>. Осталось: " + cs.words.length }).catch(function () { return null; });
      return { ok: true };
    }
    if (sub === "list") {
      const words = cs.words.length ? cs.words.map(function (w) { return "<code>" + escapeHtml(w) + "</code>"; }).join(", ") : "— нет своих —";
      await tgSend({
        text: "🛡️ <b>Модерация " + (cs.enabled ? "включена" : "выключена") + "</b>\n\n" +
          "Бот автоматически следит за матом и грубостью (встроенный словарь).\n" +
          "Распознавание рекламы " + (cs.adsEnabled === false ? "выключено" : "включено") + ".\n" +
          "Свои слова (" + cs.words.length + "):\n" + words +
          "\n\nРеклама: предупреждение → мут 3 часа → бессрочный бан." +
          "\nЗапрещённые слова: 2 предупреждения → мут 3 ч → бан 1 д → бан 7 д → бан 30 д → вечный."
      }).catch(function () { return null; });
      return { ok: true };
    }
    if (sub === "reset") {
      cs.words = [];
      cs.users = {};
      await stateWrite(st);
      await tgSend({ text: "🔄 Сбросил список слов и счётчики предупреждений." }).catch(function () { return null; });
      return { ok: true };
    }
    if (sub === "warn" && parts[1]) {
      const userId = parts[1].replace(/[^0-9-]/g, "");
      if (userId) {
        const us = modUserState(cs, userId);
        us.warn = 0;
        us.ads = 0;
        await stateWrite(st);
        await tgSend({ text: "🔄 Обнулил предупреждения пользователю " + userId + "." }).catch(function () { return null; });
        return { ok: true };
      }
    }
    if (sub === "unmute") {
      const userId = (parts[1] || "").replace(/[^0-9-]/g, "");
      if (!userId) {
        await tgSend({ text: "Укажи ID: <code>/NovaAI admin unmute ID</code>" }).catch(function () { return null; });
        return { ok: true };
      }
      const r = await tgUnmute(chatId, userId);
      const ok = r && r.ok ? await r.json().catch(function () { return null; }) : null;
      if (ok && ok.ok) {
        await tgSend({ text: "🔊 Снял мут с пользователя " + userId + "." }).catch(function () { return null; });
      } else {
        await tgSend({ text: "⚠️ Не удалось снять мут (" + ((ok && ok.description) || "ошибка") + ").\nПроверь, что я админ группы." }).catch(function () { return null; });
      }
      return { ok: true };
    }
    if (sub === "unban") {
      const userId = (parts[1] || "").replace(/[^0-9-]/g, "");
      if (!userId) {
        await tgSend({ text: "Укажи ID: <code>/NovaAI admin unban ID</code>" }).catch(function () { return null; });
        return { ok: true };
      }
      const r = await tgUnban(chatId, userId);
      const ok = r && r.ok ? await r.json().catch(function () { return null; }) : null;
      if (ok && ok.ok) {
        const us = modUserState(cs, userId);
        us.warn = 0;
        us.ads = 0;
        await stateWrite(st);
        await tgSend({ text: "🔓 Разбанил пользователя " + userId + " и обнулил его предупреждения." }).catch(function () { return null; });
      } else {
        await tgSend({ text: "⚠️ Не удалось разбанить (" + ((ok && ok.description) || "ошибка") + ").\nВозможно, пользователь не забанен или я не админ." }).catch(function () { return null; });
      }
      return { ok: true };
    }
    if (sub === "pardon") {
      const userId = (parts[1] || "").replace(/[^0-9-]/g, "");
      if (!userId) {
        await tgSend({ text: "Укажи ID: <code>/NovaAI admin pardon ID</code>" }).catch(function () { return null; });
        return { ok: true };
      }
      // Снимаем и мут, и бан (оба вызова безопасны — несуществующие игнорируются), плюс обнуляем счётчик
      await tgUnmute(chatId, userId);
      await tgUnban(chatId, userId);
      const us = modUserState(cs, userId);
      us.warn = 0;
      us.ads = 0;
      await stateWrite(st);
      await tgSend({ text: "🕊️ Помиловал " + userId + ": снял мут/бан и обнулил предупреждения." }).catch(function () { return null; });
      return { ok: true };
    }
    if (sub === "punishments" || sub === "punish") {
      const list = [];
      for (const uid in (cs.users || {})) {
        const u = cs.users[uid];
        if (u && (u.warn || u.ads)) list.push("• <code>" + escapeHtml(uid) + "</code> — реклама: " +
          (u.ads || 0) + ", запрещённые слова: " + (u.warn || 0));
      }
      await tgSend({
        text: "🛡️ <b>Наказания в этом чате</b>\n\n" +
          (list.length ? list.join("\n") : "Пока никого не наказывали.")
      }).catch(function () { return null; });
      return { ok: true };
    }

    // Подсказка
    await tgSend({
      text: "🛡️ <b>Админ-модерация</b>\n\n" +
        "Модерация автоматически распознаёт рекламу, мат и грубость.\n\n" +
        "• <code>/NovaAI admin ads on</code> — включить проверку рекламы\n" +
        "• <code>/NovaAI admin ads off</code> — выключить проверку рекламы\n" +
        "• <code>/NovaAI admin off</code> — выключить авто-модерацию\n" +
        "• <code>/NovaAI admin on</code> — включить снова\n" +
        "• <code>/NovaAI admin add слово</code> — добавить своё слово\n" +
        "• <code>/NovaAI admin remove слово</code> — убрать слово\n" +
        "• <code>/NovaAI admin list</code> — статус и список\n" +
        "• <code>/NovaAI admin punishments</code> — кто и сколько нарушал\n\n" +
        "Работа с наказаниями (по ID пользователя):\n" +
        "• <code>/NovaAI admin unmute ID</code> — снять мут\n" +
        "• <code>/NovaAI admin unban ID</code> — разбанить\n" +
        "• <code>/NovaAI admin pardon ID</code> — полное помилование (мут+бан+предупреждения)\n" +
        "• <code>/NovaAI admin warn ID</code> — обнулить предупреждения\n" +
        "• <code>/NovaAI admin reset</code> — сбросить свои слова и счётчики\n\n" +
        "Реклама: 1-й раз — предупреждение, 2-й — мут 3 часа, 3-й — бессрочный бан.\n" +
        "Запрещённые слова: 1–2 — предупреждения, 3-й — мут 3 часа, дальше баны на 1, 7 и 30 дней и бессрочный."
    }).catch(function () { return null; });
    return { ok: true };
  }

  function findAdvertisement(message) {
    const raw = message.text || message.caption || "";
    const entities = message.text ? message.entities : message.caption_entities;
    const quotes = (entities || []).filter(entity => entity.type === "blockquote" || entity.type === "expandable_blockquote");
    const visible = raw.split("");
    for (const quote of quotes) visible.fill(" ", quote.offset, quote.offset + quote.length);
    const text = normalizeModerationText(visible.join(""));
    const words = " " + text.replace(/[\p{L}\p{N}]+/gu, normalizeMixedWord)
      .replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
    const adEntities = (entities || []).filter(entity => !quotes.some(quote =>
      entity.offset >= quote.offset && entity.offset < quote.offset + quote.length));
    const entityLinks = adEntities.flatMap(entity => entity.type === "text_link" && entity.url ? [entity.url] : []);
    const linkText = [text, ...entityLinks].join(" ");
    const link = adEntities.some(entity => entity.type === "url" || entity.type === "text_link") ||
      /https?:\/\/|tg:\/\/|(?:^|[\s(])(?:www\.|(?:t\.me|telegram\.me|wa\.me|vk\.com|avito\.ru)\/)/iu.test(linkText);
    const telegramLink = /(?:t\.me|telegram\.me)\/(?:\+|joinchat\/|[a-z][a-z\d_]{3,})|tg:\/\/(?:join|resolve)\?/i.test(linkText);
    const directContact = adEntities.some(entity => ["mention", "email", "phone_number", "text_mention"].includes(entity.type)) ||
      /(?:^|[\s(])@[a-z\d_]{4,}|(?:\+7|8)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}/iu.test(text) ||
      / (?:в лс|в л с|в личку|в личные сообщения|в директ|в приват|по телефону|dm me|direct message) /.test(words);
    const contact = link || directContact;
    const price = /\d[\d., \u00a0]{0,14}\s*(?:[₽$€₸]|руб(?:\.|л[а-я]*)?(?!\p{L})|р(?!\p{L})|usd\b|eur\b)|[$€₽]\s*\d/iu.test(text) ||
      / (?:цена|стоимость|оплата|зарплата) (?:от |до )?\d+ /.test(words);

    const offer = / (?:продаю|продаем|продам|продажа|куплю|скупаю|скупаем|выкупим|сдам|сдаю|сдаем|сниму|отдам|сделаю|изготовлю|доставлю|работаю на заказ|на заказ|принима(?:ю|ем) заказы|предлага(?:ю|ем) услуги|оказыва(?:ю|ем) услуги|помогу с|поможем с|услуги по|помощь с|ищем клиентов|частный мастер|доставка|аренда|распродажа|в наличии|прайс|скидк[аиу]|акция|готов(?:ый|ые) аккаунт[ыа]?|sale|for sale|buy now|price list) /.test(words);
    const directOffer = / (?:продам|продаю|продаем|скупаю|скупаем|сдам|сдаю|сдаем|сделаю|доставлю|принима(?:ю|ем) заказы|предлага(?:ю|ем) услуги|оказыва(?:ю|ем) услуги|изготовлю|бесплатная доставка) /.test(words);
    const order = / (?:за подробностями|за деталями|пишите|пиши|звоните|звони|обращайтесь|свяжитесь|оформляйте|успейте|записывайтесь|подробности|детали|связь|отклик|запись открыта|напиши(?:те)?|заказ(?:ать|ы)?|закажи(?:те)?|купи(?:ть|те)?|купить прямо сейчас|забрать|сделать заказ|в наличии|бронь|за интересом|dm me|contact us|order now|book now) /.test(words);
    const invite = / (?:подписывай(?:ся|тесь)|подпиши(?:сь|тесь)|подписка на|вступай(?:те)?|вступить|присоединяй(?:ся|тесь)|присоединиться|переходи(?:те)?|заходи(?:те)?|загляни(?:те)?|регистрируй(?:ся|тесь)|регистрироваться|приглаша(?:ю|ем)|поддержите подпиской|join|subscribe|sign up) /.test(words);
    const target = / (?:мой канал|мои каналы|наш канал|наш новый канал|мой новый канал|моя группа|наша группа|наш чат|мой чат|мой бот|наш бот|наш магазин|мой магазин|наш сайт|на канал|в канал|в группу|в наш чат|ссылка в профиле|ссылка на канал|ссылка на чат|my channel|our channel|my group|our group|our shop|the channel|the group) /.test(words);
    const launch = / (?:создал(?:а)?|открыли?|запустил(?:а|и)?|стартовал(?:а)?|новый|новая|наш новый|мой новый) (?:тг |телеграм |telegram )?(?:канал|чат|группу|группа|магазин|проект|бота|бот|сервер) /.test(words);
    const promo = / (?:промо ?код|промик|реферальная ссылка|реферальный код|партнерская ссылка|скидка по коду|promo code|referral link|discount code) /.test(words);
    const incentive = / (?:бонус(?:ы|ом)?|скидк[аиу]|получи(?:те)?|дарим|действует|активируй(?:те)?|используй(?:те)?|введи(?:те)?|применяй(?:те)?|по моему коду|по нашему коду|подарок|розыгрыш|призы|гаранти[яией]|free bonus|use code|get a bonus|claim your) /.test(words);
    const recruiting = / (?:приглашаем на работу|набираем в команду|нужны сотрудники|требуются сотрудники|набираем сотрудников|подработк[аиу]|заработ[а-я]+|пассивный доход|дополнительный доход|заработок|удаленная работа|работа удаленно|на удаленку|оплата за день|ищем курьеров|ищем менеджеров|вакансии?|инвестиции) /.test(words);
    const marketing = /(?:^|[\s[])[#[]?(?:реклама|на правах рекламы|sponsored)(?=[\]\s.:!]|$)/iu.test(text);

    // Обсуждение рекламы и запросы на рекомендацию могут содержать похожие слова.
    const discussion = /^ (?:где|у кого|как|можно ли|кто знает где|подскажите где|кто продает) (?:можно |лучше )?(?:купить|заказать|продает|найти|обменять) /.test(words) ||
      /^ (?:не |никогда не )?(?:ведитесь|переходите по подозрительным|покупайте у мошенников)|^ (?:это мошенники|внимание мошенники|осторожно мошенники|жалоба на рекламу|пример рекламы|запрещена реклама|реклама запрещена|почему это реклама) /.test(words);
    if (discussion && !directOffer && !promo) return null;

    if (promo && (incentive || invite || order || price || (contact && offer))) return "промокод или реферальное предложение";
    const promote = / (?:подписывай(?:ся|тесь)|подпиши(?:сь|тесь)|вступай(?:те)?|вступить|присоединяй(?:ся|тесь)|регистрируй(?:ся|тесь)|регистрироваться|subscribe|join|sign up) /.test(words);
    if ((promote && (telegramLink || (target && contact))) ||
        (invite && target && (contact || / (?:мой|наш|моя|наша|my|our) /u.test(words))) ||
        (invite && incentive && contact && / (?:розыгрыш|призы|подарок|бонус(?:ы)?) /.test(words)) ||
        (launch && contact && (telegramLink || incentive || order))) return "продвижение канала, группы или магазина";
    const standaloneOffer = /^ (?:продам|продаю|продаем|сдам|сдаю|сдаем|сделаю на заказ|принимаю заказы) \p{L}/u.test(words) &&
      !/ (?:когда накоплю|если куплю|если решу|может быть|пока думаю|когда нибудь) /.test(words);
    if ((offer && (price || (order && (contact || directOffer)))) || standaloneOffer ||
        (directOffer && directContact) || (marketing && (offer || (contact && (invite || incentive || order))))) return "коммерческое предложение";
    if (recruiting && (contact || price) && (order || invite || incentive || price)) return "реклама вакансии или заработка";
    if (message.forward_origin?.type === "channel" && contact && (order || invite) && (incentive || launch)) {
      return "пересланное рекламное объявление";
    }
    return null;
  }

  async function recordAdStrike(st, chatId, userId, message) {
    const reference = message.media_group_id ? "album:" + message.media_group_id : "msg:" + message.message_id;
    for (let attempt = 0; attempt < 4; attempt++) {
      const cs = modChatState(st, chatId);
      if (!cs.enabled || cs.adsEnabled === false) return null;
      const user = modUserState(cs, userId);
      const recent = user.recentAds || [];
      if (recent.includes(reference)) return { duplicate: true };
      user.ads = Math.min((user.ads || 0) + 1, 3);
      user.recentAds = [...recent.slice(-29), reference];
      try {
        await stateWrite(st);
        return { count: user.ads };
      } catch (error) {
        if (error.status !== 409 || attempt === 3) throw error;
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
        st = await stateRead();
      }
    }
  }

  async function moderateAdvertisement(st, message, reason) {
    const chatId = String(message.chat.id);
    const user = message.from;
    const result = await recordAdStrike(st, chatId, user.id, message);
    if (!result) return false;
    await deleteModeratedMessage(chatId, message.message_id);
    if (result.duplicate) return true;

    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    const notify = text => tgSend({ text, message_thread_id: thread }).catch(() => null);
    const mention = '<a href="tg://user?id=' + user.id + '">' + escapeHtml(user.first_name || String(user.id)) + '</a>';
    if (result.count === 1) {
      await notify("⚠️ " + mention + ", предупреждение за рекламу (" + reason + "). За повтор — мут на 3 часа.");
      return true;
    }

    const mute = result.count === 2;
    if (mute && message.chat.type !== "supergroup") {
      await notify("⚠️ " + mention + ", второе нарушение за рекламу. Telegram позволяет выдать трёхчасовой мут в супергруппе.");
      return true;
    }

    const action = mute
      ? await tgRestrict(chatId, user.id, Math.floor(Date.now() / 1000) + 3 * 60 * 60)
      : await tgBan(chatId, user.id, 0);
    if (!action?.ok || !(await action.json().catch(() => null))?.ok) {
      await notify("⚠️ Не удалось применить наказание за рекламу к " + mention + ". Проверь права бота на ограничение участников.");
      return true;
    }

    await notify(mute
      ? "🔇 " + mention + ", повторная реклама. Мут на 3 часа. Следующее нарушение — бессрочный бан."
      : "🚫 " + mention + ", третье нарушение за рекламу. Бан бессрочный.");
    return true;
  }

  async function deleteModeratedMessage(chatId, messageId) {
    if (!messageId) return;
    await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/deleteMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId })
    }).catch(() => null);
  }

  async function runModeration(message) {
    const chat = message.chat;
    const from = message.from;
    if ((chat?.type !== "group" && chat?.type !== "supergroup") || !Number.isSafeInteger(from?.id) ||
        from.is_bot || message.sender_chat || message.is_automatic_forward || !(message.text || message.caption)) return false;

    const chatId = String(chat.id);
    const st = await stateRead();
    const cs = modChatState(st, chatId);
    if (!cs.enabled) return false;

    // Если объявление также содержит грубость, засчитываем рекламу один раз.
    const reason = cs.adsEnabled === false ? null : findAdvertisement(message);
    const bad = reason ? null : modFindBadWord(visibleWords(message), cs.words);
    if (!reason && !bad) return false;
    if ((await isChatAdmin(chatId, from.id)) !== false) return false;
    if (reason) return moderateAdvertisement(st, message, reason);

    const us = modUserState(cs, from.id);
    const reference = message.media_group_id ? "album:" + message.media_group_id : "msg:" + message.message_id;
    const recent = us.recentWords || [];
    if (recent.includes(reference)) {
      await deleteModeratedMessage(chatId, message.message_id);
      return true;
    }
    us.recentWords = [...recent.slice(-29), reference];
    us.warn = (us.warn || 0) + 1;
    const warnCount = us.warn;

    // Наказание по эскалации: warn 1–2 — предупреждение, 3 — мут, 4 — бан 1д, 5 — 7д, 6 — 30д, ≥7 — вечный
    let penalty = null;
    for (let i = 0; i < MOD_PENALTIES.length; i++) {
      if (warnCount >= MOD_PENALTIES[i].warn) penalty = MOD_PENALTIES[i];
    }
    const isWarningOnly = warnCount < 3; // 1–2 — только предупреждение, без мута/бана

    const firstName = from.first_name || ("Пользователь " + from.id);

    if (penalty?.type === "ban" && penalty.days === 0) us.warn = 0;
    await stateWrite(st);

    if (isWarningOnly) {
      const nextLabel = MOD_PENALTIES[0].label;
      await tgSend({
        text: "⚠️ <b>" + escapeHtml(firstName) + "</b>, это предупреждение <b>" + warnCount + "</b> за слово «" + escapeHtml(bad) + "».\n" +
          (warnCount === 1 ? "Будь внимательнее." : "Следующее нарушение — " + nextLabel + ".")
      }).catch(function () { return null; });
    } else if (penalty && penalty.type === "mute") {
      const until = Math.floor(Date.now() / 1000) + penalty.hours * 3600;
      const action = await tgRestrict(chatId, from.id, until);
      if (!action?.ok || !(await action.json()).ok) {
        await tgSend({ text: "Не удалось применить наказание. Проверь права бота в группе." });
        return true;
      }
      await tgSend({
        text: "🔇 <b>" + escapeHtml(firstName) + "</b>, ты получил " + penalty.label + " за слово «" + escapeHtml(bad) + "» (нарушение №" + warnCount + ")."
      }).catch(function () { return null; });
    } else if (penalty && penalty.type === "ban") {
      const until = penalty.days > 0 ? Math.floor(Date.now() / 1000) + penalty.days * 86400 : 0; // 0 = навсегда
      const action = await tgBan(chatId, from.id, until);
      if (!action?.ok || !(await action.json()).ok) {
        await tgSend({ text: "Не удалось применить наказание. Проверь права бота в группе." });
        return true;
      }
      await tgSend({
        text: "🚫 <b>" + escapeHtml(firstName) + "</b> получает " + penalty.label + " за слово «" + escapeHtml(bad) + "» (нарушение №" + warnCount + ")."
      }).catch(function () { return null; });
    }

    await deleteModeratedMessage(chatId, message.message_id);

    return true;
  }

  // ---------- Состояние через GitHub Contents API ----------
  function b64enc(s) {
    const bytes = new TextEncoder().encode(s);
    let bin = "";
    bytes.forEach(function (b) { bin += String.fromCharCode(b); });
    return btoa(bin);
  }
  function b64dec(s) {
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  const stateUrl = "https://api.github.com/repos/" +
    (process.env.STATE_REPO || "Coderion31/xindex-bot-state") + "/contents/state.json";
  const stateHeaders = { "User-Agent": "NovaAIBot" };
  if (process.env.GITHUB_STATE_TOKEN) stateHeaders.Authorization = "Bearer " + process.env.GITHUB_STATE_TOKEN;
  let stateSha;

  async function stateRead() {
    const response = await fetch(stateUrl, { headers: stateHeaders });
    if (response.status === 404) {
      stateSha = undefined;
      return {};
    }
    if (!response.ok) throw new Error("Cannot read bot state: HTTP " + response.status);
    const file = await response.json();
    if (!file.sha) throw new Error("Missing bot state revision");
    stateSha = file.sha;
    return JSON.parse(b64dec(file.content));
  }

  async function stateWrite(obj) {
    const response = await fetch(stateUrl, {
      method: "PUT",
      headers: { ...stateHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Update bot state",
        content: b64enc(JSON.stringify(obj)),
        sha: stateSha
      })
    });
    if (!response.ok) {
      const error = new Error("Cannot save bot state: HTTP " + response.status);
      error.status = response.status;
      throw error;
    }
  }

  // ---------- /NovaAI Music ----------
  const MUSIC_PROMPT = "Какой трек найти? Напиши «Исполнитель — название» или только название.";
  const MUSIC_LIMIT = 25 * 1024 * 1024;
  const AUDIO_EXTENSION = /\.(mp3|m4a|ogg|oga|opus|wav|flac|aac)$/i;
  const PLAYER_EXTENSION = /\.(mp3|m4a)$/i;
  const MUSIC_HEADERS = { "User-Agent": "XINDEXBot/1.0 (https://github.com/Coderion31/xindex-bot)" };

  async function handleMusic(message) {
    const command = message.text.trim().match(/^\/novaai\s+music(?:\s+([\s\S]+))?$/i);
    const reply = message.reply_to_message;
    const addressed = String(reply?.from?.id) === TELEGRAM_TOKEN.split(":")[0] &&
      (reply.text === MUSIC_PROMPT || reply.text === "Название музыки?");

    if (!command && (!addressed || message.text.startsWith("/"))) return false;

    const name = (command ? (command[1] || "") : message.text).trim();
    if (!name) {
      await tgSend({
        text: MUSIC_PROMPT,
        reply_markup: { force_reply: true, selective: true, input_field_placeholder: "Исполнитель и название трека" },
        reply_parameters: { message_id: message.message_id },
        message_thread_id: message.is_topic_message ? message.message_thread_id : undefined
      });
    } else {
      await sendAudioByName(message, name);
    }
    return true;
  }

  function musicKey(text) {
    return text.normalize("NFKC").toLowerCase().replace(/ё/g, "е")
      .replace(/['’]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }

  function trackMatch(query, track) {
    const title = musicKey(track.title);
    const artist = musicKey(track.artist);
    const combined = artist ? [artist + " " + title, title + " " + artist] : [];
    if (query.artist) {
      if (query.title === title && query.artist === artist) return 3;
      if (combined.includes(query.full) || title === query.full || title === query.reversed) return 2;
      return 0;
    }
    if (combined.includes(query.full)) return 3;
    return query.full === title ? 2 : 0;
  }

  // Публичный поиск Telegram возвращает также видео, текст и ссылки.
  // Используем только карточки аудио с номером сообщения в исходном канале.
  const MUSIC_CHANNELS = [
    "Yenglish", "linguahost", "English_Eskandari", "english_songs_7",
    "ingliztilitv", "miandandy", "miyagi_and", "Ripsime_Ripsigal_Dance_Raqslar"
  ];

  function trackText(value) {
    const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
    return value.replace(/<[^>]*>/g, "").replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, code) => {
      if (!code.startsWith("#")) return entities[code.toLowerCase()];
      const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return point <= 0x10ffff ? String.fromCodePoint(point) : "";
    }).replace(/(?:https?:\/\/t\.me\/|@)\w+/gi, " ")
      .replace(/^[\s|•-]+|[\s|•-]+$/g, "").replace(/\s+/g, " ");
  }

  function telegramTracks(html, channel, query) {
    const results = [];
    for (const card of html.split('class="tgme_widget_message_document_wrap"').slice(1)) {
      const end = card.indexOf("</a>");
      if (end < 0 || end > 6000) continue;
      const document = card.slice(0, end);
      const post = document.match(/^\s+href="https:\/\/t\.me\/(\w{4,32})\/([1-9]\d{0,9})(?:\?single)?"/);
      if (!post || post[1].toLowerCase() !== channel.toLowerCase()) continue;
      if (!/class="tgme_widget_message_document_icon [^"]*\baudio\b[^"]*"/.test(document)) continue;
      const titleField = document.match(/class="tgme_widget_message_document_title[^"]*"[^>]*>([\s\S]*?)<\/div>/);
      const artistField = document.match(/class="tgme_widget_message_document_extra[^"]*"[^>]*>([\s\S]*?)<\/div>/);
      let title = trackText(titleField?.[1] || "").replace(AUDIO_EXTENSION, "").trim();
      let artist = trackText(artistField?.[1] || "");
      if (/^(?:<unknown>|unknown artist|неизвестный исполнитель)$/i.test(artist)) artist = "";
      if (!title || /^(audio|аудио)$/i.test(title)) continue;
      // В некоторых каналах исполнитель и название записаны в одном поле.
      const [left, right] = title.split(/\s+[-–—]\s+(.+)/s);
      if (right && (!artist || musicKey(left) === musicKey(artist) || musicKey(right) === musicKey(artist))) {
        const reversed = query.title === musicKey(left) || (artist && musicKey(right) === musicKey(artist));
        artist = reversed ? right : left;
        title = reversed ? left : right;
      }
      const messageId = Number(post[2]);
      results.push({ title, artist, channel, messageId, page: "https://t.me/" + channel + "/" + messageId });
    }
    return results;
  }

  async function searchTelegramChannel(channel, term, query) {
    const url = "https://t.me/s/" + channel + "?q=" + encodeURIComponent(term);
    const key = url + "\n" + query.full;
    const cached = musicSearchCache.get(key);
    if (cached?.expires > Date.now()) return cached.tracks;

    const response = await fetch(url, {
      redirect: "error", headers: MUSIC_HEADERS, signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("Telegram search HTTP " + response.status);
    const html = await response.text();
    if (!html.includes("tgme_channel_info")) throw new Error("Channel preview unavailable");
    const tracks = telegramTracks(html, channel, query);
    if (musicSearchCache.size >= 128) musicSearchCache.delete(musicSearchCache.keys().next().value);
    musicSearchCache.set(key, { tracks, expires: Date.now() + 60000 });
    return tracks;
  }

  function telegramScore(query, track) {
    const exact = trackMatch(query, track);
    if (exact) return exact;
    // Неполные совпадения доступны только для явного выбора.
    const title = musicKey(track.title);
    const artist = musicKey(track.artist);
    if (!title) return 0;
    const words = new Set((artist + " " + title).split(" "));
    if (query.artist && !query.artist.split(" ").every(word => artist.split(" ").includes(word))) return 0;
    return query.full.split(" ").every(word => words.has(word)) ? 1 : 0;
  }

  async function telegramMusicRequest(method, params) {
    const response = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(7000)
    });
    return response.json();
  }

  async function acceptMusicReply(message) {
    const reply = message.reply_to_message;
    const job = reply?.text?.match(/^\/xfind ([a-f0-9]{32})\n/);
    if (!job || !relayCache || message.chat.type !== "private" ||
        String(reply.from?.id) !== TELEGRAM_TOKEN.split(":")[0]) return;
    const key = "task-" + job[1];
    const expected = await relayCache.get(key);
    if (!expected || expected !== message.from?.id || message.chat.id !== expected) return;

    let result = { status: "miss" };
    if (message.audio?.file_id) {
      result = { status: "audio", file: message.audio.file_id };
    } else if (message.text?.startsWith("/xmusic ")) {
      let tracks;
      try {
        tracks = JSON.parse(message.text.slice(8));
      } catch {
        return;
      }
      if (!Array.isArray(tracks)) return;
      const valid = tracks.filter(item => item && typeof item.channel === "string" &&
        /^[a-zA-Z]\w{3,31}$/.test(item.channel) && Number.isSafeInteger(item.id) && item.id > 0 &&
        typeof item.label === "string" && item.label.trim()).slice(0, 5);
      if (valid.length) result = { status: "choices", tracks: valid };
    }
    await relayCache.set("answer-" + job[1], result, { ttl: 30 });
    await relayCache.delete(key);
  }

  async function requestAccountTrack(task, thread) {
    if (!relayCache) return false;
    const relayId = await relayCache.get("online");
    if (!Number.isSafeInteger(relayId) || relayId <= 0) return false;
    // Только поисковый запрос и одноразовый номер, без данных чата заказчика.
    const nonce = randomBytes(16).toString("hex");
    await relayCache.set("task-" + nonce, relayId, { ttl: 30 });
    const queued = await telegramMusicRequest("sendMessage", {
      chat_id: relayId, disable_notification: true,
      text: "/xfind " + nonce + "\n" + JSON.stringify(task),
      link_preview_options: { is_disabled: true }
    });
    if (!queued?.ok) return false;
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 750));
      const answer = await relayCache.get("answer-" + nonce);
      if (!answer) continue;
      if (answer.status === "audio") {
        const sent = await telegramMusicRequest("sendAudio", {
          chat_id: chatId, message_thread_id: thread, audio: answer.file
        });
        return Boolean(sent?.ok);
      }
      if (answer.status === "choices") {
        const rows = answer.tracks.map(item => [{
          text: item.label.slice(0, 80),
          callback_data: "track:" + item.channel + ":" + item.id
        }]);
        const sent = await tgSend({
          text: "Нашёл несколько записей. Выбери трек.",
          message_thread_id: thread,
          reply_markup: { inline_keyboard: rows }
        });
        return Boolean(sent?.ok);
      }
      return false;
    }
    return false;
  }

  async function copyTelegramTrack(tracks, thread) {
    for (const track of tracks.slice(0, 3)) {
      const result = await telegramMusicRequest("copyMessage", {
        chat_id: chatId, message_thread_id: thread, from_chat_id: "@" + track.channel,
        message_id: track.messageId, caption: "🎵 @" + track.channel
      }).catch(() => null);
      if (result?.ok) return true;
      if (![400, 403].includes(result?.error_code)) break;
    }
    return false;
  }

  async function sendTrackLink(track, thread) {
    const label = [track.artist, track.title].filter(Boolean).join(" — ");
    await tgSend({
      text: "Нашёл «" + escapeHtml(label.slice(0, 200)) + "». Не удалось прислать файл. Можно открыть аудио в канале.",
      message_thread_id: thread,
      reply_markup: { inline_keyboard: [[{ text: "▶️ Открыть трек в Telegram", url: track.page }]] }
    });
  }

  async function handleTrackChoice(callback) {
    const message = callback.message;
    const rows = message?.reply_markup?.inline_keyboard || [];
    const button = rows.flat().find(item => item.callback_data === callback.data);
    const match = callback.data.match(/^track:(\w{4,32}):([1-9]\d{0,9})$/);
    // Telegram допускает произвольные callback_data от клиента. Доверяем только кнопкам бота.
    const valid = match && button && String(message?.from?.id) === TELEGRAM_TOKEN.split(":")[0];
    await telegramMusicRequest("answerCallbackQuery", {
      callback_query_id: callback.id, text: valid ? undefined : "Повтори поиск трека."
    }).catch(() => null);
    if (!valid) return;
    const [, channel, id] = match;
    const track = {
      channel, messageId: Number(id), title: button.text, page: "https://t.me/" + channel + "/" + id
    };
    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    if (await requestAccountTrack({ channel, id: track.messageId }, thread).catch(() => false)) return;
    if (!await copyTelegramTrack([track], thread)) await sendTrackLink(track, thread);
  }

  async function searchTelegramMusic(query, term, channel, thread) {
    const configured = (process.env.MUSIC_TELEGRAM_CHANNELS || "").split(/[\s,]+/)
      .map(value => value.replace(/^@/, "")).filter(value => /^[a-zA-Z][\w]{3,31}$/.test(value));
    const channels = channel ? [channel] : [...new Set([...configured, ...MUSIC_CHANNELS])].slice(0, 16);
    const pages = await Promise.allSettled(channels.map(source => searchTelegramChannel(source, term, query)));
    const tracks = pages.flatMap(page => page.status === "fulfilled" ? page.value : [])
      .map(track => ({ ...track, score: telegramScore(query, track) }))
      .filter(track => track.score > 0)
      .sort((a, b) => b.score - a.score || Number(!!b.artist) - Number(!!a.artist));

    if (!tracks.length) {
      if (!channel) return { unavailable: pages.every(page => page.status === "rejected") };
      const error = pages[0].status === "rejected";
      await tgSend({
        message_thread_id: thread,
        text: error ? "Не удалось открыть публичную ленту @" + channel + "." :
          "В открытой ленте @" + channel + " такого аудио не нашёл. Попробуй другое название."
      });
      return { handled: true };
    }

    const exact = tracks.filter(track => track.score >= 2);
    const knownArtists = new Set(exact.filter(track => track.artist).map(track => musicKey(track.artist)));
    if (exact.length && knownArtists.size <= 1) {
      const first = exact[0];
      if (await requestAccountTrack({ channel: first.channel, id: first.messageId }, thread).catch(() => false)) {
        return { handled: true };
      }
      if (await copyTelegramTrack(exact, thread)) return { handled: true };
      if (!channel) return { original: exact[0] };
      await sendTrackLink(exact[0], thread);
      return { handled: true };
    }
    if (!exact.length && !channel) return { similar: tracks };
    await sendTelegramChoices(exact.length ? exact : tracks, thread, exact.length > 0);
    return { handled: true };
  }

  async function sendTelegramChoices(tracks, thread, exact) {
    const choices = new Map();
    for (const track of tracks) {
      const label = [track.artist, track.title].filter(Boolean).join(" — ");
      const key = musicKey(label);
      if (!choices.has(key)) {
        choices.set(key, [{ text: label.slice(0, 80), callback_data: "track:" + track.channel + ":" + track.messageId }]);
      }
      if (choices.size === 5) break;
    }
    await tgSend({
      text: exact ? "Уточни, какой трек прислать." : "Нашёл похожие записи в Telegram. Выбери нужную.",
      message_thread_id: thread,
      reply_markup: { inline_keyboard: [...choices.values()] }
    });
  }

  async function musicFetch(url) {
    const response = await fetch(url, { headers: MUSIC_HEADERS, signal: AbortSignal.timeout(7000) });
    if (!response.ok) throw new Error("Music source HTTP " + response.status);
    return response.json();
  }

  async function searchMusicReleases(name, query) {
    const params = new URLSearchParams({ term: name, country: "US", media: "music", entity: "song", limit: "25" });
    const url = "https://itunes.apple.com/search?" + params;
    const cacheKey = "releases:" + query.full + "|" + query.artist;
    const cached = musicSearchCache.get(cacheKey);
    if (cached?.expires > Date.now()) return cached.tracks;

    const response = await fetch(url, { headers: MUSIC_HEADERS, signal: AbortSignal.timeout(4500) });
    if (!response.ok) throw new Error("Music release search HTTP " + response.status);
    const data = await response.json();
    if (!Array.isArray(data.results)) throw new Error("Unexpected music release response");

    const matches = data.results.flatMap(item => {
      if (item.kind !== "song" || typeof item.artistName !== "string" ||
          typeof item.trackName !== "string" || !Number.isSafeInteger(item.trackId) ||
          typeof item.trackViewUrl !== "string") return [];
      let page;
      try {
        page = new URL(item.trackViewUrl);
      } catch {
        return [];
      }
      if (page.origin !== "https://music.apple.com" || page.searchParams.get("i") !== String(item.trackId)) return [];

      const track = { artist: item.artistName, title: item.trackName, page: page.origin + page.pathname + "?i=" + item.trackId };
      const score = trackMatch(query, track);
      return score ? [{ ...track, score }] : [];
    }).sort((a, b) => b.score - a.score);
    const distinct = new Map();
    for (const track of matches) {
      const key = musicKey(track.artist) + "|" + musicKey(track.title);
      if (track.score === matches[0].score && !distinct.has(key)) distinct.set(key, track);
      if (distinct.size === 5) break;
    }
    const tracks = [...distinct.values()];
    if (musicSearchCache.size >= 128) musicSearchCache.delete(musicSearchCache.keys().next().value);
    musicSearchCache.set(cacheKey, { tracks, expires: Date.now() + 5 * 60 * 1000 });
    return tracks;
  }

  async function sendReleaseMatches(tracks, thread, uploadFailed) {
    const heading = uploadFailed ? "Нашёл трек, но отправить аудиофайл не удалось." :
      "Нашёл в Apple Music. Полного аудиофайла для отправки в доступных источниках нет.";
    const rows = tracks.map(track => [{
      text: ([track.artist, track.title].join(" — ")).slice(0, 64),
      url: track.page
    }]);
    const track = tracks[0];
    const label = tracks.length === 1 ? "\n\n<b>" + escapeHtml(track.artist + " — " + track.title) + "</b>" : "";
    if (tracks.length === 1) rows[0][0].text = "▶️ Открыть в Apple Music";
    await tgSend({
      text: heading + label, message_thread_id: thread,
      reply_markup: { inline_keyboard: rows }
    });
  }

  function musicLibraryStorage() {
    // Состояние бота может лежать в публичном репозитории. Названия и file_id шифруются.
    const key = createHash("sha256").update("XINDEX music library v1\0").update(TELEGRAM_TOKEN).digest();
    const scope = createHmac("sha256", key).update(String(chatId)).digest("hex");
    return { key, scope, url: new URL("music-" + scope + ".json", stateUrl).href };
  }

  async function readMusicLibrary(storage) {
    const response = await fetch(storage.url, { headers: stateHeaders, signal: AbortSignal.timeout(4500) });
    if (response.status === 404) return { tracks: [], sha: undefined };
    if (!response.ok) throw new Error("Cannot read music library: HTTP " + response.status);
    const file = await response.json();
    if (!file.sha || typeof file.content !== "string") throw new Error("Invalid music library response");

    const encrypted = Buffer.from(JSON.parse(b64dec(file.content)).encrypted, "base64");
    const decipher = createDecipheriv("aes-256-gcm", storage.key, encrypted.subarray(0, 12));
    decipher.setAAD(Buffer.from(storage.scope));
    decipher.setAuthTag(encrypted.subarray(12, 28));
    const tracks = JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]).toString("utf8"));
    if (!Array.isArray(tracks)) throw new Error("Invalid music library");
    return { tracks, sha: file.sha };
  }

  async function writeMusicLibrary(storage, tracks, sha) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", storage.key, iv);
    cipher.setAAD(Buffer.from(storage.scope));
    const encryptedTracks = Buffer.concat([cipher.update(JSON.stringify(tracks), "utf8"), cipher.final()]);
    const encrypted = Buffer.concat([iv, cipher.getAuthTag(), encryptedTracks]).toString("base64");
    return fetch(storage.url, {
      method: "PUT",
      headers: { ...stateHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Update music library", content: b64enc(JSON.stringify({ encrypted })), sha }),
      signal: AbortSignal.timeout(5000)
    });
  }

  async function storeMusicFile(track) {
    const storage = musicLibraryStorage();
    for (let attempt = 0; attempt < 4; attempt++) {
      const library = await readMusicLibrary(storage);
      const index = library.tracks.findIndex(item =>
        musicKey(item.artist) === musicKey(track.artist) && musicKey(item.title) === musicKey(track.title));
      if (index >= 0) {
        library.tracks[index] = track;
      } else {
        if (library.tracks.length >= 200) return "full";
        library.tracks.push(track);
      }
      const response = await writeMusicLibrary(storage, library.tracks, library.sha);
      if (response.ok) return "saved";
      if (response.status !== 409 && !(response.status === 422 && !library.sha)) break;
    }
    return "failed";
  }

  async function handleMusicSave(message) {
    const input = (message.text || message.caption || "").trim();
    const command = input.match(/^\/music_save(?:@\w+)?(?:\s+([\s\S]+))?$/i);
    if (!command) return false;

    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    const say = async text => {
      await tgSend({ text, message_thread_id: thread });
      return true;
    };
    if (message.chat.type !== "private" && !await isChatAdmin(chatId, message.from?.id)) {
      return say("Добавлять музыку в библиотеку группы могут администраторы.");
    }

    const attachment = message.audio || message.document ? message : message.reply_to_message;
    const audio = attachment?.audio;
    const document = attachment?.document;
    const file = audio || (AUDIO_EXTENSION.test(document?.file_name || "") ? document : null);
    if (!file?.file_id) {
      return say("Перешли в этот чат аудиофайл и ответь на него: <code>/music_save Исполнитель — Название</code>.");
    }
    if (attachment.has_protected_content) {
      return say("Для этого файла отключена пересылка.");
    }

    const filename = file.file_name?.replace(AUDIO_EXTENSION, "").trim() || "";
    const metadata = command[1]?.trim() || audio?.title?.trim() || filename;
    const [credit, name] = metadata.split(/(?:\s+-\s+|\s*[–—]\s*)(.+)/s);
    const artist = (name ? credit : (audio?.performer || "")).trim().slice(0, 100);
    const title = (name || metadata).trim().slice(0, 160);
    if (!musicKey(title)) {
      return say("Укажи название после команды <code>/music_save Исполнитель — Название</code>.");
    }

    const result = await storeMusicFile({ artist, title, fileId: file.file_id, kind: audio ? "audio" : "document" })
      .catch(() => "failed");
    if (result === "full") return say("В библиотеке этого чата уже 200 треков.");
    if (result !== "saved") return say("Не удалось сохранить аудио в библиотеке. Попробуй ещё раз.");
    return say("🎵 Сохранил в этом чате <b>" + escapeHtml([artist, title].filter(Boolean).join(" — ")) +
      "</b>. Чтобы получить файл, напиши <code>/NovaAI Music " + escapeHtml([artist, title].filter(Boolean).join(" — ")) + "</code>.");
  }

  async function sendMusicFromLibrary(query, thread) {
    const { tracks } = await readMusicLibrary(musicLibraryStorage());
    const matches = tracks.map(track => ({ track, score: trackMatch(query, track) }))
      .filter(match => match.score > 0).sort((a, b) => b.score - a.score);
    if (!matches.length) return false;

    const best = matches.filter(match => match.score === matches[0].score);
    if (!query.artist && best.length > 1 && best[0].score === 2) {
      const artists = best.slice(0, 5).map(({ track }) => escapeHtml(track.artist || "исполнитель не указан"));
      await tgSend({ text: "В библиотеке есть несколько треков с таким названием. Уточни исполнителя.\n" +
        artists.join(", "), message_thread_id: thread });
      return true;
    }

    const track = best[0].track;
    const fields = { chat_id: chatId, message_thread_id: thread };
    const result = track.kind === "audio"
      ? await telegramMusicRequest("sendAudio", { ...fields, audio: track.fileId, title: track.title.slice(0, 100), performer: track.artist || undefined })
      : await telegramMusicRequest("sendDocument", { ...fields, document: track.fileId });
    return Boolean(result?.ok);
  }

  async function sendAudioByName(message, input) {
    const source = input.match(/^@([a-zA-Z]\w{3,31})(?:\s+|$)/);
    let name = input.slice(source?.[0].length || 0).trim();
    let [artist, title] = name.split(/(?:\s+-\s+|\s*[–—]\s*)(.+)/s);
    let query = {
      title: musicKey(title || name),
      artist: title ? musicKey(artist) : "",
      full: musicKey(name),
      reversed: title ? musicKey(title + " " + artist) : ""
    };
    const thread = message.is_topic_message ? message.message_thread_id : undefined;
    const say = (text) => tgSend({ text, message_thread_id: thread });
    if (!query.title || name.length > 200 || (input.startsWith("@") && !source)) {
      await say("Укажи название трека и, если знаешь, исполнителя. До 200 символов.");
      return;
    }

    if (!source && await sendMusicFromLibrary(query, thread).catch(() => false)) return;
    await say("🔎 Ищу: " + escapeHtml(name)).catch(() => null);
    let releases;
    if (!source && !title) {
      releases = await searchMusicReleases(name, query).catch(() => undefined);
      if (releases?.length === 1 && releases[0].score === 3) {
        ({ artist, title } = releases[0]);
        name = artist + " — " + title;
        query = { ...query, artist: musicKey(artist), title: musicKey(title), reversed: musicKey(title + " " + artist) };
      }
    }
    if (await requestAccountTrack({ name, channel: source?.[1] }, thread).catch(() => false)) return;
    const telegram = await searchTelegramMusic(query, title || name, source?.[1], thread);
    if (telegram.handled) return;

    const results = await Promise.allSettled([
      audiusFind(name, title, query),
      archiveFind(name, title, query),
      commonsFind(name, title)
    ]);
    const matches = results.flatMap(result => result.status === "fulfilled" ? result.value : [])
      .map(track => ({ ...track, score: trackMatch(query, track) }))
      .filter(track => track.score > 0 && (!telegram.original?.artist ||
        musicKey(track.artist) === musicKey(telegram.original.artist)))
      .sort((a, b) => b.score - a.score ||
        Number(PLAYER_EXTENSION.test(b.filename)) - Number(PLAYER_EXTENSION.test(a.filename)));

    if (!matches.length) {
      if (telegram.original) return sendTrackLink(telegram.original, thread);
      releases ??= await searchMusicReleases(name, query).catch(() => []);
      if (releases.length) return sendReleaseMatches(releases, thread, false);
      if (telegram.similar?.length) return sendTelegramChoices(telegram.similar, thread, false);
      const unavailable = telegram.unavailable && results.every(result => result.status === "rejected");
      await say(unavailable ? "Источники поиска сейчас недоступны. Попробуй ещё раз позже." :
        "Проверил доступные источники. Точного совпадения не нашёл. Укажи исполнителя и название трека.");
      return;
    }

    const best = matches.filter(track => track.score === matches[0].score);
    const artists = [...new Map(best.filter(track => track.artist)
      .map(track => [musicKey(track.artist), track.artist])).values()];
    if (!query.artist && best[0].score === 2 && artists.length > 1) {
      await say("Нашёл треки с таким названием у разных исполнителей: " +
        artists.slice(0, 5).map(escapeHtml).join(", ") +
        ".\nУточни запрос: /NovaAI Music Исполнитель — название");
      return;
    }

    const bestArtist = musicKey(best[0].artist);
    const candidates = [...new Map(best.filter(track => !bestArtist || !track.artist || musicKey(track.artist) === bestArtist)
      .map(track => [track.url, track])).values()];
    for (const track of candidates.slice(0, 3)) {
      const sent = await uploadTrack(track, thread).catch(() => false);
      if (sent) return;
    }
    if (telegram.original) return sendTrackLink(telegram.original, thread);
    releases ??= await searchMusicReleases(name, query).catch(() => []);
    if (releases.length) return sendReleaseMatches(releases, thread, true);
    await say("Нашёл точное совпадение, но загрузить файл в Telegram не получилось. " +
      '<a href="' + escapeHtml(best[0].page) + '">Открыть трек в каталоге</a>.');
  }

  async function uploadTrack(track, thread) {
    const response = await fetch(track.url, {
      headers: MUSIC_HEADERS,
      signal: AbortSignal.timeout(12000)
    });
    if (response.status !== 200 || !response.body) return false;
    const size = Number(response.headers.get("content-length"));
    const type = (response.headers.get("content-type") || "").split(";")[0].toLowerCase();
    if (size > MUSIC_LIMIT || !/^(?:audio\/|application\/(?:ogg$|octet-stream$|x-ogg$)|binary\/octet-stream$)/.test(type)) {
      await response.body.cancel();
      return false;
    }

    const chunks = [];
    let total = 0;
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MUSIC_LIMIT) {
          await reader.cancel();
          return false;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (!total) return false;

    const canPlay = PLAYER_EXTENSION.test(track.filename);
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (thread) form.set("message_thread_id", String(thread));
    form.set("parse_mode", "HTML");
    const credit = [track.artist, track.title].filter(Boolean).join(" — ");
    form.set("caption", escapeHtml(credit.slice(0, 160)) + '\n<a href="' +
      escapeHtml(track.page) + '">Источник: ' + track.source + '</a>');
    if (canPlay) {
      form.set("title", track.title.slice(0, 100));
      if (track.artist) form.set("performer", track.artist.slice(0, 100));
    }
    form.set(canPlay ? "audio" : "document", new Blob(chunks, { type }), track.filename);

    const method = canPlay ? "sendAudio" : "sendDocument";
    const sent = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/" + method, {
      method: "POST", body: form, signal: AbortSignal.timeout(20000)
    });
    return sent.ok && (await sent.json()).ok;
  }

  async function audiusFind(name, title, query) {
    const base = "https://api.audius.co/v1/tracks/";
    const search = new URLSearchParams({ query: title || name, limit: "25" });
    const data = await musicFetch(base + "search?" + search);
    return (data.data || []).filter(track => track.is_downloadable === true && !track.download_conditions && !track.is_stream_gated &&
      !track.is_unlisted && typeof track.title === "string" && /^[A-Za-z0-9]+$/.test(track.id))
      .map(track => {
        const [creditedArtist, creditedTitle] = track.title.split(/\s+[-–—]\s+(.+)/s);
        const displayArtist = track.user?.name || "";
        const useCredit = creditedTitle && query.artist && musicKey(creditedArtist) === query.artist;
        const trackTitle = useCredit ? creditedTitle : track.title;
        return {
          title: trackTitle, artist: useCredit ? creditedArtist : displayArtist,
          filename: trackTitle.slice(0, 100).replace(/[\/\\]/g, "_") + ".mp3",
          url: base + track.id + "/stream",
          page: "https://audius.co" + (track.permalink?.startsWith("/") ? track.permalink : "/tracks/" + track.id),
          source: "Audius"
        };
      });
  }

  async function archiveFind(name, title, query) {
    const phrase = (title || name).replace(/["\\]/g, " ");
    const terms = name.match(/[\p{L}\p{N}]+/gu) || [];
    const search = new URLSearchParams({
      q: 'mediatype:audio AND -access-restricted-item:true AND (title:"' + phrase + '" OR (' +
        terms.slice(0, 12).map(term => '"' + term + '"').join(" AND ") + "))",
      rows: "10", output: "json"
    });
    for (const field of ["identifier", "title", "creator"]) search.append("fl[]", field);
    const catalog = await musicFetch("https://archive.org/advancedsearch.php?" + search);
    if (!Array.isArray(catalog.response?.docs)) throw new Error("Unexpected Internet Archive search response");
    const docs = catalog.response.docs.filter(item => /^[A-Za-z0-9_.-]+$/.test(item.identifier));
    docs.sort((a, b) => trackMatch(query, archiveCredit(b)) - trackMatch(query, archiveCredit(a)));
    const items = await Promise.allSettled(docs.slice(0, 8).map(async item => {
      const id = encodeURIComponent(item.identifier);
      const data = await musicFetch("https://archive.org/metadata/" + id);
      const files = (data.files || []).filter(file => typeof file.name === "string" &&
        AUDIO_EXTENSION.test(file.name) && file.private !== "true" && file.private !== true && Number(file.size || 0) <= MUSIC_LIMIT);
      const albumCredit = archiveCredit(item);
      const fileTitles = new Set(files.map(file => musicKey(archiveTrackTitle(file))));
      return files.map(file => {
        const track = {
          title: archiveTrackTitle(file),
          artist: archiveCredit(file).artist || albumCredit.artist,
          filename: file.name.split("/").at(-1),
          url: "https://archive.org/download/" + id + "/" + file.name.split("/").map(encodeURIComponent).join("/"),
          page: "https://archive.org/details/" + id,
          source: "Internet Archive"
        };
        // Заголовок записи применим, если в ней одна дорожка в одном или нескольких форматах.
        if (!trackMatch(query, track) && fileTitles.size === 1 && !file.title && trackMatch(query, albumCredit)) {
          track.title = albumCredit.title;
        }
        return track;
      });
    }));
    if (items.length && items.every(item => item.status === "rejected")) throw new Error("Internet Archive metadata unavailable");
    return items.flatMap(item => item.status === "fulfilled" ? item.value : []);
  }

  function archiveCredit(entry) {
    const creator = entry.artist || entry.creator || entry.performer;
    return {
      title: typeof entry.title === "string" ? entry.title : "",
      artist: typeof creator === "string" ? creator : Array.isArray(creator) ? creator.filter(x => typeof x === "string").join(", ") : ""
    };
  }

  function archiveTrackTitle(file) {
    return archiveCredit(file).title || file.name.split("/").at(-1).replace(AUDIO_EXTENSION, "").replace(/^\d{1,3}[\s_.-]+/, "");
  }

  async function commonsFind(name, title) {
    const term = (title || name).replace(/["\\]/g, " ");
    const params = new URLSearchParams({
      action: "query", generator: "search", gsrsearch: '"' + term + '" filetype:audio',
      gsrnamespace: "6", gsrlimit: "20", prop: "imageinfo", iiprop: "url|mime|size",
      format: "json", formatversion: "2"
    });
    const result = await musicFetch("https://commons.wikimedia.org/w/api.php?" + params);
    if (result.error) throw new Error("Wikimedia Commons search failed");
    return (result.query?.pages || []).flatMap(page => {
      const info = page.imageinfo?.[0];
      if (!info?.url?.startsWith("https://upload.wikimedia.org/") || info.size > MUSIC_LIMIT) return [];
      const filename = page.title.replace(/^File:/, "");
      if (!AUDIO_EXTENSION.test(filename)) return [];
      return [{
        title: filename.replace(AUDIO_EXTENSION, ""), artist: "", filename,
        url: info.url, page: "https://commons.wikimedia.org/wiki/" + encodeURIComponent(page.title),
        source: "Wikimedia Commons"
      }];
    });
  }

  // ---------- Маршрутизация ----------
  let text = "";
  if (update.message?.chat?.type === "private" && update.message.reply_to_message?.text?.startsWith("/xfind ") &&
      (update.message.audio || update.message.text?.startsWith("/xmusic"))) {
    await acceptMusicReply(update.message);
    return res.status(200).json({ ok: true });
  }
  if (update.callback_query?.data?.startsWith("clp:")) {
    await clipieMedia().callback(update.callback_query);
    return res.status(200).json({ ok: true });
  }
  if (update.callback_query?.data?.startsWith("track:")) {
    await handleTrackChoice(update.callback_query);
    return res.status(200).json({ ok: true });
  }
  const incomingMessage = update.edited_message || update.message;
  if (incomingMessage && await runModeration(incomingMessage)) {
    return res.status(200).json({ ok: true });
  }
  if (update.edited_message) return res.status(200).json({ ok: true });
  if (update.message && await handleMusicSave(update.message)) {
    return res.status(200).json({ ok: true });
  }
  if (update.message?.caption && await handleEdit(update.message)) {
    return res.status(200).json({ ok: true });
  }
  if (update.message && update.message.text) {
    // Админ-команды (только для админов группы)
    const adminCmd = await handleAdminCommand(update.message);
    if (adminCmd) {
      res.status(200).json({ ok: true });
      return;
    }

    if (/^\/novaai\s+clipie\s*$/i.test(update.message.text)) {
      await tgSend({
        text: clipieConfigured()
          ? "Clipie подключён. Команды: /NovaAI Pictures, /NovaAI Video и /NovaAI Edit."
          : "Для Clipie ещё нужен действующий ключ в настройках бота."
      });
      return res.status(200).json({ ok: true });
    }

    // Режим музыки — проверяем раньше, чтобы /NovaAI Music не ушёл в Wikipedia
    const music = await handleMusic(update.message);
    if (music) {
      res.status(200).json({ ok: true });
      return;
    }

    const calc = await handleCalc(update.message);
    if (calc) {
      res.status(200).json({ ok: true });
      return;
    }

    const pictures = await handlePictures(update.message);
    if (pictures) {
      res.status(200).json({ ok: true });
      return;
    }

    const video = await handleVideo(update.message);
    if (video) {
      res.status(200).json({ ok: true });
      return;
    }

    const edit = await handleEdit(update.message);
    if (edit) {
      res.status(200).json({ ok: true });
      return;
    }

    const nova = await handleNova(update.message.text);
    if (nova) {
      res.status(200).json({ ok: true });
      return;
    }
    // КОМАНДЫ (кроме /NovaAI) обрабатываются ниже как обычно
  }

  // --- Пересылка личных сообщений в группу/канал ---
  if (
    update.message &&
    update.message.text &&
    update.message.chat &&
    update.message.chat.type === "private"
  ) {
    const msgText = update.message.text;
    const isCommand = msgText.indexOf("/") === 0;
    if (!isCommand) {
      const FORWARD_TO = (process.env.FORWARD_TO_CHAT_ID || "").trim();
      if (!FORWARD_TO) {
        // Цель не задана — подсказываем, как её узнать и поставить
        await tgSend({
          text: "Чтобы я пересылал твои сообщения в группу/канал, задай ID чата.\n\n" +
            "1. Добавь меня администратором в группу/канал.\n" +
            "2. Отправь /forward_info в нужной группе — я покажу её ID.\n" +
            "3. Укажи этот ID в переменной FORWARD_TO_CHAT_ID."
        }).catch(function () { return null; });
        res.status(200).json({ ok: true });
        return;
      }
      // Шлём обычным сообщением в цель
      const r = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/sendMessage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: FORWARD_TO,
          text: msgText
        })
      }).catch(function () { return null; });
      const sent = r && r.ok && await r.json().catch(() => null);
      if (!sent?.ok) {
        await tgSend({ text: "Не удалось переслать сообщение. Проверь настройки чата назначения." });
      }
      res.status(200).json({ ok: true, forwarded: Boolean(sent?.ok) });
      return;
    }
  }

  // --- /forward_info: показать ID чата, откуда последний апдейт (кроме лички) ---
  if (update.message && update.message.text && update.message.text === "/forward_info") {
    // id исходящего чата отправителя (группа/канал), если это не личка
    const srcChat = update.message.chat;
    let infoText = "Отправь эту команду из группы/канала, куда должна идти пересылка.\n\n";
    if (srcChat && srcChat.type !== "private") {
      infoText = "ID этого чата: <code>" + srcChat.id + "</code>\n\n" +
        "Пропиши его в env FORWARD_TO_CHAT_ID (для канала — с минусом, например <code>-1001234567890</code>).";
    } else {
      infoText += "Пока вижу только личку — команду нужно писать прямо в группе/канале.";
    }
    await tgSend({ text: infoText }).catch(function () { return null; });
    res.status(200).json({ ok: true });
    return;
  }

  if (update.message && update.message.text === "/start") {
    await tgSend({ text: novaWelcomeText(), reply_markup: welcomeKeyboard() });
    return res.status(200).json({ ok: true });

  } else if (update.callback_query && update.callback_query.data === "about") {
    await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/answerCallbackQuery", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: update.callback_query.id })
    });
    text =
      "ℹ️ <b>О сервисах</b>\n\n" +
      "🎮 Сервис игр — это наше игровое пространство.\n" +
      "🎵 Сервис музыки — NovaAI MUSIC, демо музыкального стриминга.\n\n" +
      "Кнопки выше ведут на наши сайты. Приятного пользования!";
  } else if (update.message && update.message.text) {
    text =
      "Привет! Я бот NovaAI.\n\n" +
      "Команды:\n" +
      "/start — приветствие и наши сервисы\n" +
      "/NovaAI Music — найти трек в Telegram\n" +
      "/NovaAI Calculator &lt;пример&gt; — решить пример с объяснением (например: /NovaAI Calculator (8-3)*4^2)\n" +
      "/NovaAI Pictures &lt;опиши&gt; — сгенерировать картинку (например: /NovaAI Pictures кот в шляпе)\n" +
      "/NovaAI Video &lt;опиши&gt; — сгенерировать видео (например: /NovaAI Video закат на море)\n" +
      "/NovaAI Edit &lt;что изменить&gt; — отредактировать приложенную картинку\n" +
      "/NovaAI &lt;вопрос&gt; — я найду ответ\n" +
      "/NovaAI admin — админ-модерация группы (для админов)\n" +
      "/forward_info — узнать ID группы/канала для пересылки\n\n" +
      "Напиши что-нибудь в личку — перешлю твоё сообщение в группу/канал.";
  } else {
    res.status(200).json({ ok: true });
    return;
  }

  try {
    const r = await fetch("https://api.telegram.org/bot" + TELEGRAM_TOKEN + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML"
      })
    });
    const j = await r.json();
    res.status(200).json({ ok: true, sent: j.ok });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e && e.message || e) });
  }
}