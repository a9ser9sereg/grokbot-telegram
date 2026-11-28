# Наоми в Telegram

`@naomichatgpt_bot` подключается к группе «Помощницы» через `tg-bridge-naomi`. Воркер использует отдельный `ChatSession`, общий `SharedTranscript` Хелен и очередь Cloudflare для вызовов OpenAI. При обращении передаются текущая пачка сообщений, недавняя история, цитата и доступные изображения/PDF. Модель отвечает текстом. В конфиге выбрана `gpt-4.1-mini`.

## Подготовка

- Добавить Наоми в группу. В BotFather отключить Group Privacy для Наоми, чтобы Telegram доставлял обычные групповые сообщения, включая обращения по имени и пересылки. Если настройка не применилась, удалить бота из группы и добавить снова.
- Для воркера задать секреты `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY`, `TELEGRAM_WEBHOOK_SECRET`, `REPLY_TOKEN_SECRET`, `PUBLIC_BASE_URL`, `ALLOWLIST_CHAT_IDS` и `WAKE_ON_ANY_FROM`. Последние два значения берутся из рабочей конфигурации группы. ID Наоми извлекается из токена.
- В Cloudflare Dashboard секреты вводятся в **Workers & Pages → tg-bridge-naomi → Settings → Variables and Secrets → Add → Secret**. После создания воркера можно использовать скрытый запрос в терминале с авторизацией Wrangler:

  ```bash
  npx wrangler secret put TELEGRAM_BOT_TOKEN --config wrangler.naomi.toml
  npx wrangler secret put OPENAI_API_KEY --config wrangler.naomi.toml
  ```

## Выкладка

1. Провести отдельное read-only ревью и получить согласие Алексея на выкладку.
2. В аккаунте, где работает `tg-bridge-helen`, создать очередь `tg-bridge-naomi` командой `npx wrangler queues create tg-bridge-naomi`, затем выложить воркер командой `WRANGLER_SEND_METRICS=false npx wrangler deploy --config wrangler.naomi.toml`.
3. Заполнить секреты. Проверить `ready: true` на `/healthz`. Зарегистрировать webhook через `npm run set-webhook` с локальным gitignored `.env`, содержащим токен Наоми, публичный URL её воркера и тот же webhook secret.
4. Добавить `Наоми,Naomi`, `naomichatgpt_bot` и числовой ID Наоми в существующие списки `PEER_WAKE_NAMES`, `PEER_BOT_USERNAMES` и `PEER_BOT_IDS` у Хелен, Эмбер и Лианы. Сохранить остальные значения конфигов.
5. В группе проверить обращение к каждой помощнице, разговор с Наоми после ответа Хелен, фокус, пересылку, общее обращение и `/new`.
