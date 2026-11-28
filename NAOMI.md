# Наоми в Telegram

`@naomichatgpt_bot` подключается к группе «Помощницы» через `tg-bridge-naomi`. Воркер использует отдельный `ChatSession`, общий `SharedTranscript` Хелен и очередь Cloudflare для вызовов OpenAI. При обращении передаются текущая пачка сообщений, недавняя история, цитата и доступные изображения/PDF. Наоми отвечает текстом или прикрепляет найденный документ. В конфиге выбрана `gpt-4.1-mini`.

## API-кредиты ChatGPT Pro

1. В **ChatGPT → Settings → Billing** активировать API credits и привязать свою API-организацию. Проверить, что начисление видно в [Billing платформы OpenAI](https://platform.openai.com/settings/organization/billing/overview).
2. Создать ключ проекта в той же организации. В защищённом хранилище бокса Grok Bot он называется `OPENAI_API_KEY_NAOMI`, на воркере — `OPENAI_API_KEY`. Если ключ уже есть, проверить его принадлежность к привязанной организации и заменить при необходимости.
3. Для работы только на включённых кредитах использовать организацию без купленного остатка и оставить автопополнение выключенным. При исчерпании кредитов Наоми сообщает об этом в Telegram. Источник списания определяет API-организация, к которой относится ключ.

[Условия и порядок активации кредитов](https://developers.openai.com/api/docs/guides/chatgpt-api-credits)

## Подготовка

- Добавить Наоми в группу. В BotFather отключить Group Privacy для Наоми, чтобы Telegram доставлял обычные групповые сообщения, включая обращения по имени и пересылки. Если настройка не применилась, удалить бота из группы и добавить снова.
- Для воркера задать секреты `TELEGRAM_BOT_TOKEN`, `OPENAI_API_KEY`, `TELEGRAM_WEBHOOK_SECRET`, `REPLY_TOKEN_SECRET`, `PUBLIC_BASE_URL`, `ALLOWLIST_CHAT_IDS` и `WAKE_ON_ANY_FROM`. Последние два значения берутся из рабочей конфигурации группы. ID Наоми извлекается из токена.
- В Cloudflare Dashboard секреты вводятся в **Workers & Pages → tg-bridge-naomi → Settings → Variables and Secrets → Add → Secret**. После создания воркера можно использовать скрытый запрос в терминале с авторизацией Wrangler:

  ```bash
  npx wrangler secret put TELEGRAM_BOT_TOKEN --config wrangler.naomi.toml
  npx wrangler secret put OPENAI_API_KEY --config wrangler.naomi.toml
  ```

## Поиск и отправка готовых документов

Наоми по запросу владельца в разрешённой группе ищет по именам и папкам в `work/Оперативка`, `it-vault` и среди вложений, доступных в текущем событии Telegram. Поддерживаются PPT, PPTX, PDF, DOCX и XLSX. Для доступа к GitHub нужен fine-grained токен с **Contents: Read-only** только для `a9ser9sereg/work` и `a9ser9sereg/it-vault`. Сохранить его как Cloudflare secret `GITHUB_DOCUMENT_TOKEN` на воркере Наоми. Необходимо сохранить `WAKE_ON_ANY_FROM` и `ALLOWLIST_CHAT_IDS` рабочей группы: только их пересечение разрешает поиск и отправку.

Модель получает результаты поиска с именами файлов. Скачивание выбранного файла и отправка вложения происходят в мосте. Если доступ к репозиторию не настроен, Наоми может использовать вложения из текущего события Telegram. Поиск по всей истории Telegram недоступен.

## Выкладка

1. Провести отдельное read-only ревью и получить согласие Алексея на выкладку.
2. Из окружения с авторизацией в Cloudflare (например, бокс Grok Bot) выполнить `npx wrangler whoami`. В аккаунте, где работает `tg-bridge-helen`, создать очередь `tg-bridge-naomi` командой `npx wrangler queues create tg-bridge-naomi`, затем выложить воркер командой `WRANGLER_SEND_METRICS=false npx wrangler deploy --config wrangler.naomi.toml`.
3. Заполнить секреты. Проверить `ready: true` на `/healthz`. Зарегистрировать webhook через `npm run set-webhook` с локальным gitignored `.env`, содержащим токен Наоми, публичный URL её воркера и тот же webhook secret.
4. Добавить `Наоми,Naomi`, `naomichatgpt_bot` и ID `9088559701` в существующие списки `PEER_WAKE_NAMES`, `PEER_BOT_USERNAMES` и `PEER_BOT_IDS` у Хелен, Эмбер и Лианы. Сохранить остальные значения конфигов.
5. В группе проверить обращение к каждой помощнице, разговор с Наоми после ответа Хелен, фокус, пересылку, общее обращение и `/new`. Проверить первый вызов в [OpenAI Usage](https://platform.openai.com/usage), выбрав привязанную организацию и проект Наоми.
