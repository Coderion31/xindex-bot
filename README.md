# XINDEX Bot

Telegram-бот с приветствием по `/start` и кнопками-ссылками на сервисы игр и музыки. Деплой на Vercel (Serverless Function `api/webhook.js`), без внешних зависимостей.

## Команды

- `/start` — приветствие + кнопки с ссылками
- Кнопка «ℹ️ О сервисах» — информация
- Любой текст — короткий ответ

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