# Solana Whale Tracker & Forensics (Single Project)

Единый проект на **Bun + TypeScript**, включающий:

1. **CLI Анализатор холдеров ([`analyze-holders.ts`](file:///Users/b0r9f3d9/Desktop/hold-pars/analyze-holders.ts)):** Парсинг топ-100/250 холдеров, детекция сибил-ферм, спонсоров газа и кошельков-призраков через Helius DAS API.
2. **Cloudflare Worker Бот ([`src/`](file:///Users/b0r9f3d9/Desktop/hold-pars/src)):** Бот по крону (`* * * * *`), отслеживающий действия китов токена `1win` через инвертированный дифф балансов D1 + Helius и отправляющий алерты в Telegram.

Все лежит в одном корневом проекте без монорепозиториев и вложенных папок.

---

## 📁 Структура проекта

```
hold-pars/
├── analyze-holders.ts     # CLI-парсер топ-холдеров с ончейн-форензикой
├── schema.sql             # SQL-схема D1 (таблицы whales, whale_events)
├── wrangler.toml          # Конфиг Cloudflare Worker (Cron, D1, Vars)
├── .dev.vars.example      # Пример секретов для локальной разработки (wrangler dev)
├── .env.example           # Пример окружения для CLI-скрипта
├── package.json           # Все зависимости и скрипты проекта
├── tsconfig.json          # Единая конфигурация TypeScript
└── src/                   # Исходный код Cloudflare Worker
    ├── index.ts           # Точка входа: Scheduled (Cron) + HTTP API
    ├── types.ts           # Интерфейсы Env, Whales, Helius API
    ├── spl.ts             # Бинарный парсинг SPL токен-аккаунтов и Base58
    ├── helius.ts          # RPC & Enhanced API клиент
    ├── classifier.ts      # Классификация DEX_BUY, DEX_SELL, TRANSFER, Anti-Sybil
    ├── telegram.ts        # Форматирование и отправка алертов
    └── db.ts              # Работа с Cloudflare D1 (строго batch-запросы)
```

---

## 🛠 Команды в `package.json`

| Команда                  | Описание                                                    |
| ------------------------ | ----------------------------------------------------------- |
| `bun run analyze <MINT>` | Запуск оффлайн CLI-анализатора топ-холдеров                 |
| `bun run dev`            | Запуск Cloudflare Worker локально (`wrangler dev`)          |
| `bun run deploy`         | Деплой Cloudflare Worker в продакшн (`wrangler deploy`)     |
| `bun run typecheck`      | Проверка типов проекта (`tsc --noEmit`)                     |
| `bun run d1:create`      | Создание базы данных D1 в Cloudflare (`wrangler d1 create`) |
| `bun run d1:init`        | Накатить `schema.sql` на удаленную базу D1 в Cloudflare     |
| `bun run d1:init:local`  | Накатить `schema.sql` на локальную базу для тестирования    |

---

## 🚀 Настройка и деплой Cloudflare Worker

### Шаг 1. Создание базы данных D1

```bash
bun run d1:create
```

Скопируйте `database_id` из вывода команды и вставьте в `wrangler.toml`:

```toml
[[d1_databases]]
binding = "DB"
database_name = "whale_tracker_db"
database_id = "ВАШ_DATABASE_ID_СЮДА"
```

### Шаг 2. Инициализация таблиц

```bash
bun run d1:init
```

### Шаг 3. Установка секретов

```bash
npx wrangler secret put HELIUS_API_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
npx wrangler secret put ADMIN_SECRET
```

_(Для локального теста скопируйте `.dev.vars.example` в `.dev.vars` и заполните значения)._

### Шаг 4. Деплой

```bash
bun run deploy
```

---

## 🏷 Разметка ключевых кошельков (CEX, LP, Treasury)

> **Автоматическое определение пулов ликвидности (DEX Pools / AMM):**  
> Пул-адреса (Meteora DLMM, Meteora DAMM, Raydium, Orca и др., включая `E8eQ...`) определяются **автоматически** через DexScreener API и проверку ончейн-программ владельцев. Они помечаются тегом `LP_POOL`, их `rank` сбрасывается в `NULL` (чтобы не занимать места реальных китов), а их сигнатуры не спамят канал и не плодят ложных дочерних кошельков.

Для ручной очистки старых записей пулов и ресинка топа можно вызвать эндпоинт:

```bash
curl -X POST "https://<your-worker>.workers.dev/cleanup-pools" -H "Authorization: Bearer <ADMIN_SECRET>"
```

После первого запуска и авто-синка топа холдеров вы можете дополнительно разметить известные адреса (Treasury, CEX):

```bash
npx wrangler d1 execute whale_tracker_db --remote --command="
UPDATE whales SET tag = 'TREASURY' WHERE owner_address LIKE '3rcvM%';
UPDATE whales SET tag = 'CEX_MM' WHERE owner_address LIKE 'HXvnM%';
UPDATE whales SET tag = 'BINANCE_CLUSTER' WHERE rank BETWEEN 9 AND 16;
"
```

_(Для `LP_POOL` автоматически включен режим тишины: баланс пула обновляется, но запросы сигнатур не спамятся)._
