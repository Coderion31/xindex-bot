# XINDEX Bot

Telegram-бот с приветствием по `/start` и кнопками-ссылками на сервисы игр и музыки. Деплой на Vercel (Serverless Function `api/webhook.js`), без внешних зависимостей.

## Команды

- `/start` — приветствие + кнопки с ссылками
- Кнопка «ℹ️ О сервисах» — информация
- `/NovaAI Calculator <пример>` — решает арифметический пример и объясняет решение по шагам (например: `/NovaAI Calculator 2+2*2`)
- `/NovaAI Pictures <опиши>` — генерирует картинку по описанию (например: `/NovaAI Pictures лес зимой`)
- `/NovaAI Music [название]` — присылает аудиофайл по названию
- `/NovaAI <вопрос>` — находит ответ в Википедии
- Любой текст — короткий ответ

### NovaAI Pictures

Генерация изображений по текстовому описанию через [Pollinations](https://pollinations.ai) (бесплатно, без ключа). Бот шлёт «Генерирую…», ждёт картинку и присылает её файлом с подписью-описанием.

Примеры:

```
/NovaAI Pictures лес зимой
/NovaAI Pictures кот в шляпе
/NovaAI Pictures космический корабль
```

Если Telegram не примет файл — бот пришлёт ссылку на картинку.

### NovaAI Calculator

Безопасный калькулятор на собственном парсере (без `eval`), с пошаговым решением.

Пиши как в тетради — без сложных обозначений:

- надстрочные степени: `5²`, `10³`, `(2+3)²`, `2⁻²` (или через `^`: `5^2`, `2**3`)
- квадратный корень: `√144`; кубический: `∛27` или слитно `3√27`; четвёртый: `∜16` или `4√16`
- степень корня надстрочно перед знаком: `³√27`, `⁴√16`
- `3 √27` (с пробелом) — это умножение `3 × √27`
- корень из отрицательного: `∛-8 = -2`
- умножение/деление: `×`/`÷` или `*`/`/`, минус `−` или `-`
- операции: `+`, `-`, `*`, `/`, `%` (остаток), `!` (факториал)
- скобки, десятичные запятые и точки (`2,5`), константы `pi`, `e`
- лишний знак `=` или `?` в конце не помешает: `2+2*2=` — тоже решит
- функции: `sqrt`/`√`, `cbrt`/`∛`, `sin`, `cos`, `tan`/`tg` (в градусах), `ln`, `log`/`lg`, `abs`, `round`, `floor`, `ceil`

Примеры:

```
/NovaAI Calculator 2+2*2        → 6
/NovaAI Calculator (8-3)*4^2    → 80
/NovaAI Calculator 5²+√144      → 37
/NovaAI Calculator ∛27+√16      → 7
/NovaAI Calculator ³√27         → 3
```

Бот пришлёт выражение, нумерованные шаги решения и ответ. Если что-то не так — объяснит понятной подсказкой.

## Переменные окружения

| Переменная | Описание | Пример |
|---|---|---|
| `TELEGRAM_TOKEN` | Токен бота от @BotFather | `123456:ABC...` |
| `GAMES_URL` | Ссылка на сервис игр | `https://example.com/games` |
| `MUSIC_URL` | Ссылка на сервис музыки | `https://example.com/music` |

## Деплой на Vercel

### Вариант А — проще (веб-интерфейс Vercel)

1. Открой https://vercel.com/new
2. Нажми **Import** у репозитория `Coderion31/xindex-bot` (сначала подключи GitHub к Vercel).
3. В разделе **Environment Variables** добавь:
   - `TELEGRAM_TOKEN` — токен бота
   - `GAMES_URL` — ссылка на сервис игр
   - `MUSIC_URL` — ссылка на сервис музыки
4. **Deploy**. Платформа сама соберёт `api/webhook.js` (Framework: Other, там есть `vercel.json`).
5. После деплоя задай webhook:
   ```
   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<ваш-проект>.vercel.app/api/webhook
   ```

### Вариант Б — GitHub Actions (после первого деплоя через Vercel)

1. В Vercel: зайди в проект → Settings → General → найди **Project ID** и **Org ID**.
2. В репозитории на GitHub: Settings → Secrets and variables → Actions → New repository secret:
   - `VERCEL_TOKEN` — токен Vercel
   - `VERCEL_ORG_ID` — Org ID
   - `VERCEL_PROJECT_ID` — Project ID
3. Пуш в `main` авто-деплоит. Можно и вручную: Actions → **Deploy to Vercel** → Run workflow.

## Webhook и проверка

```bash
# Установить webhook (после деплоя):
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<ваш-проект>.vercel.app/api/webhook"

# Проверить:
curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```

После этого открой бота в Telegram, нажми **Start** — придёт приветствие с кнопками.

## Локальный запуск

```bash
TELEGRAM_TOKEN=... GAMES_URL=... MUSIC_URL=... node api/webhook.js
```