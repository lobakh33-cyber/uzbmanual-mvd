# WORKUZBMANUAL — восстановление проекта (обновлено 31 окт 2026)

Проект: uzbmanual-app (Vercel, аккаунт onlinewww / team onlinewwws-projects, план Pro)
Рабочие домены (алиасы одного проекта):
- ОСНОВНОЙ: https://mygov31.vercel.app  ← webhook бота висит здесь
- Прежний: https://uzbmanual-lab.vercel.app
- Самый старый: https://uzbmanual-app.vercel.app (308-редирект)

Режим: РУЧНОЙ — реквизиты через TG-бот /setreq, чеки от клиентов в TG, без платёжных API.

## Что нового в этой версии (31 окт 2026)

- **ФИКС subid на .html-страницах**: Vercel отдавал статику из public/ edge-кэшем
  ДО вызова сервера — middleware не выполнялся, cookie lead_subid не ставился на
  policy.html/pay*.html?subid=..., заявки получали "organic".
  Фикс — vercel.json routes: все .html и / идут в server.mjs, остальная статика
  (css/js/картинки) остаётся на edge:
  ```json
  "routes": [
    { "src": "/(.+\\.html)", "dest": "/server.mjs" },
    { "src": "/", "dest": "/server.mjs" },
    { "handle": "filesystem" }
  ]
  ```
  Бонус: .html теперь no-store — без 18-часового edge-кэша.
- Проверено живьём: /policy.html?subid=test1 и /pay2.html?subid=kolea555 печатают
  set-cookie: lead_subid=...; заявка создаётся с subid; чек в TG несёт subid.

## Всё, что было на 30 окт (включено)

- **Кнопка 🚫 Отказ** (вместо ⛔ Игнорировать): Rejected → красный оверлей ❌ у клиента:
  «ILTIMOS, KO'RSATILGAN REKVIZITLAR BO'YICHA PUL O'TKAZISH CHEKINI YUBORING»
  + «Chekni qayta yuborish». Повторный чек: сервер сам ставит Rejected→Pending.
- **Полный цикл**: чек → 🚫 → красный ❌ → повторный чек → ✅ Пропустить → редирект.
  Отказ показывается только при живом переходе (sawPendingForInvoice +
  markAwaitingDecision при отправке чека), не при перезагрузке страницы.
- **Reply без /reply и ID**: 💬 → режим ответа (TTL 30 мин, /cancelreply), следующий
  свободный текст админа уходит клиенту. Старый /reply <id> <текст> тоже работает.
- **subid в TG**: в подписи чека 🧾 и в /req <id>. ?subid=XXX → httpOnly cookie
  (30 дней) → в заявку → в чек + sourceUrl.
- Версии статики: payment-check.js?v=26, payment-preview.js?v=6 (все 11 pay-страниц).

## Состав архива

```
uzbMANUAL_MVD/
├── server.mjs            # заявки, чеки→TG с subid, reject/reply-режим, баны, бот
├── maintenance.mjs
├── blob-record-cache.mjs # кэш чтения Blob с TTL
├── package.json / package-lock.json
├── vercel.json           # express + routes (ВСЕ .html через функцию — важно!)
├── public-files.json     # whitelist статики
├── public/               # policy, pay2–pay11, anketa, index, tj/ и пр.
│   ├── payment-check.js?v=26    # polling, оверлей отказа, markAwaitingDecision
│   ├── payment-preview.js?v=6   # диалог чека, автоотправка
│   └── manual-widget.js, images/, *.css
├── test/                 # node --test — 22/22
└── _backup/
    ├── env.production.json  # 7 секретов — залить на новый Vercel (production)
    └── RESTORE.md
```

## Логика (что важно знать)

- «To'lov qildim» → заявка в Blob (Pending) → диалог чека → автоотправка → 🧾 админам
- Кнопки TG: ✅ Пропустить (Success→редирект) / 🚫 Отказ (Rejected→красный ❌) /
  💬 Ответить (без ID) / 💳 Сменить реквизиты
- Лимит 3 чека на заявку; NIGHT MODE /night (авто-апрув) / /day (ручной)
- Реквизиты: /setreq <карта> <система> <имя> — глобальные
- Суммы: policy 103 500, pay2 646 200 … pay11 1 379 200 (±1500, шаг 100)
- Webhook: https://mygov31.vercel.app/api/bot-command — ПЕРЕВЕШИВАТЬ при переезде!

## Восстановление на новом Vercel (10 минут)

1. Распаковать, зайти:
   ```
   unzip 31octUZ.zip && cd uzbMANUAL_MVD && npm install
   ```
2. Создать проект:
   ```
   vercel login
   vercel project add НОВОЕ_ИМЯ
   vercel link --project НОВОЕ_ИМЯ --yes
   ```
3. Залить env из `_backup/env.production.json` (production):
   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, PAYMENT_ALERT_BOT_TOKEN,
   PAYMENT_ALERT_CHAT_ID, TG_WEBHOOK_SECRET, INTERNAL_COMMAND_SECRET, BLOB_STORE_ID
   ⚠️ BLOB_READ_WRITE_TOKEN не заливать — Blob через OIDC
4. Blob:
   ```
   vercel storage connect uzbpay --project НОВОЕ_ИМЯ --yes
   ```
   Если хранилище в старой команде недоступно:
   ```
   vercel storage create blob НОВОЕ_blob
   vercel storage connect НОВОЕ_blob --project НОВОЕ_ИМЯ --yes
   ```
   (новое хранилище = /setreq заново, история заявок с нуля)
5. Деплой:
   ```
   vercel deploy --prod --yes
   ```
   ⚠️ vercel.json уже содержит routes для .html — НЕ удалять, иначе subid
   на pay*.html снова сломается (edge-кэш съест query).
6. ПЕРЕВЕСИТЬ webhook (критично! Telegram НЕ следует редиректам):
   ```
   curl "https://api.telegram.org/bot8910739055:AAGhNNrRj7Vc9XuQploA-qqaO89JqSMlmfE/setWebhook" \
     -d "url=https://НОВЫЙ_ДОМЕН/api/bot-command" \
     -d 'allowed_updates=["message","callback_query"]' \
     -d "secret_token=005a2c9b09c4dd00b827e523383f06bc4a6d04520cabe1e0"
   ```

## Проверка после восстановления

1. `GET /api/maintenance-status` → `{"maintenance":false}`
2. Бот /status → «Сайт: 🟢 вкл»
3. `curl -sI https://ДОМЕН/policy.html?subid=test1` → в заголовках
   `set-cookie: lead_subid=test1` (если НЕТ — vercel.json routes потерян!)
4. /setreq <карта> <система> <имя> → на сайте карта+имя
5. Полный цикл: «To'lov qildim» → чек → 🧾 с subid в подписи → 🚫 → красный ❌ →
   «Chekni qayta yuborish» → новый чек → ✅ → редирект
6. 💬 Ответить → просто текст → виджет у клиента

## Доступы

- Vercel: onlinewww (team onlinewwws-projects, Pro)
- Blob: uzbpay (store_bpaSRvVLFRINxwor) — при переезде пересоздать
- TG-бот: 8910739055
- Деплой-токены: временные, от 29 и 31 окт (удалить после работ)
