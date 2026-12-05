# Джамиля Шакурова — сайт-визитка

Одностраничный сайт AI-креативного продюсера: Creative OS, продукты, избранные работы, процесс, позиционирование и контакты.

## Разработка и проверка

```bash
npm ci
npm run dev
npm run lint
npm run build
npm test
```

Сохранены Next.js 16, React 19, TypeScript, Vinext + Vite и Cloudflare Worker. `npm test` собирает приложение и проверяет реальный HTML через Worker entry point.

## Интерфейс

- `app/page.tsx` собирает секции из `components/`.
- `data/business-card.ts` содержит четыре направления, навигацию, контакты и шаги процесса.
- Один `ServiceOverlay` обслуживает все карточки; переключение не меняет маршрут. Native dialog блокирует фон, поддерживает клавиатуру, возвращает фокус и сохраняет прокрутку.
- Брендовые цвета и адаптивные правила находятся в `app/globals.css`.
- Hero использует локальный прозрачный PNG из Figma и живой текст Nauryz. Локальные NauryzRedKeds (700), No Name 37 Regular (400) и Light (350) подключены через @font-face: подробности в `public/fonts/README.md`.

## Размещение

Существующие `worker/index.ts`, `wrangler.jsonc`, Vite/Vinext-конфигурация и `.github/workflows/deploy.yml` сохранены. Workflow публикует только `main` или запускается вручную. Ветка `redesign/business-card` предназначена для ревью; ее создание не запускает production deployment.

Отчет, ограничения и скриншоты: [docs/redesign-report.md](docs/redesign-report.md).

## Энциклопедия стилей (/encyclopedia/)

Статическая страница в `public/encyclopedia/` закрыта кодом доступа (`worker/encyclopedia-gate.ts`, `run_worker_first` в `wrangler.jsonc`).
Действующие коды хранятся как отпечатки SHA-256 в `worker/encyclopedia-codes.ts` (сами коды — только у владелицы), поэтому в Cloudflare ничего настраивать не нужно.

- закрыть доступ коду: удалить его строку в `worker/encyclopedia-codes.ts`;
- добавить код: `node scripts/encyclopedia-code-hash.mjs ABCD-1234` и вставить строку в тот же файл;
- необязательно: переменная `ENC_CODES` в Cloudflare (коды через запятую) добавляет коды без коммита.

## Telegram-бот для продажи энциклопедии (/encyclopedia/bot/)

`worker/encyclopedia-bot.ts`: бот выдаёт ссылку на оплату в Продамусе, по уведомлению об оплате (`POST /encyclopedia/bot/prodamus`, подпись `Sign`) создаёт личный код `XXXX-XXXX-XXXX`, хранит его в KV `ENC_KV` и присылает покупательнице. Сайт пускает по этим кодам наравне с кодами из `worker/encyclopedia-codes.ts`.

- секреты в Cloudflare: `BOT_TOKEN`, `PRODAMUS_URL`, `PRODAMUS_KEY`, `ADMIN_USERNAME`, необязательно `PRICE` (по умолчанию 990);
- после ввода секретов один раз открыть `https://shakurova-content.ru/encyclopedia/bot/setup`;
- в Продамусе адрес уведомлений: `https://shakurova-content.ru/encyclopedia/bot/prodamus`;
- проверка: `npm run test:bot`.
