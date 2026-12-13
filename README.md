# XINDEX Bot

Telegram-бот с приветствием по `/start` и кнопками-ссылками на сервисы игр и музыки. Деплой на Vercel (Serverless Function `api/webhook.js`), без внешних зависимостей.

## Команды

- `/start` — приветствие + кнопки с ссылками
- Кнопка «О сервисах» — информация
- Любой текст — короткий ответ

## Переменные окружения (настраиваются в Vercel)

| Переменная | Описание | Пример |
|---|---|---|
| `TELEGRAM_TOKEN` | Токен бота от @BotFather | `123456:ABC...` |
| `GAMES_URL` | Ссылка на сервис игр | `https://example.com/games` |
| `MUSIC_URL` | Ссылка на сервис музыки | `https://example.com/music` |

## Локальный запуск

```bash
TELEGRAM_TOKEN=... GAMES_URL=... MUSIC_URL=... node api/webhook.js
```

## Деплой на Vercel

```bash
vercel
# или: vercel --prod
```

После деплоя установите webhook (URL вашей функции + `/api/webhook`):

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<project>.vercel.app/api/webhook"
```

Проверить: `getWebhookInfo`.