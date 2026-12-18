# XINDEX Bot

Telegram-бот с приветствием по `/start` и кнопками-ссылками на сервисы игр и музыки. Деплой на Vercel (Serverless Function `api/webhook.js`), без внешних зависимостей.

## Команды

- `/start` — приветствие + кнопки с ссылками
- Кнопка «ℹ️ О сервисах» — информация
- `/NovaAI Calculator <пример>` — решает арифметический пример и объясняет решение по шагам (например: `/NovaAI Calculator 2+2*2`)
- `/NovaAI Music [название]` — присылает аудиофайл по названию
- `/NovaAI <вопрос>` — находит ответ в Википедии
- Любой текст — короткий ответ

### NovaAI Calculator

Безопасный калькулятор на собственном парсере (без `eval`), с пошаговым решением.

Поддерживается:

- операции: `+`, `-`, `*` (или `×`), `/`, `%` (остаток), `^` (или `**`), `!` (факториал), `√` (корень)
- скобки `()`, десятичные запятые и точки (`2,5`)
- константы: `pi`, `e`
- функции: `sqrt` (или `√`), `sin`, `cos`, `tan`/`tg` (в градусах), `ln`, `log`/`lg`, `abs`, `round`, `floor`, `ceil`

Примеры:

```
/NovaAI Calculator 2+2*2        → 6
/NovaAI Calculator (8-3)*4^2    → 80
/NovaAI Calculator sqrt(144)+3! → 18
```

Бот пришлёт выражение, нумерованные шаги решения и ответ.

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