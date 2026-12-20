# AGENTS.md — Перевал (`sutton`): архитектура и правила для разработчиков и агентов

Документ описывает, как устроен **Перевал** (сайт `https://pereval.top`, репозиторий `sutton` / `pereval`): назначение, топологию, сборку, компоненты, деплой и правила внесения изменений.

---

## 1. Назначение

**Перевал** — Smart DNS и прозрачный SNI/HTTP-прокси без клиента. DNS отдаёт для доменов из фиксированного списка IP прокси-ноды; nginx на ноде читает SNI из `ClientHello` и сращивает TCP-сессию с настоящим origin, **не терминируя TLS**. Всё, чего нет в списке, резолвится и идёт напрямую через провайдера пользователя.

Три продукта
- **Free** — ИИ-сервисы и инструменты разработки (категории `ai`, `dev` в `services.yaml`), кластер Primary `153.80.200.170` + воркеры, DNS-имена `free.pereval.top` и устаревшее `pereval.portbuddy.tech` (работает бессрочно для старых профилей).
- **Pro** — подписка (lava.top, MONTHLY, RUB/USD): все категории Free + `media`, `work`, `games` (только сервисы с подтверждённым пробами геоблоком для РФ/РБ); отдельная DNS-нода `pro.pereval.top` с персональными токенами и отдельные прокси-воркеры, закрытые nftables-ACL по IP подписчиков. Личный кабинет, биллинг и API — на `pereval.top`.
- **Dedicated** — один клиент на VPS, персональные DNS и прокси, свои домены. «Семья» продаётся по подписке, подключение доступно из `/account` и `/dedicated`.

Юридическая позиция: не средство обхода блокировок РКН/Мининформа, строго фиксированный allowlist незапрещённых зарубежных платформ; прокси — закрытый релей (неизвестный SNI → `127.0.0.1:9`, неизвестный Host → 403).

---

## 2. Топология

- **Free Primary** принимает DNS по UDP/TCP 53, DoT 853 и DoH через nginx (443 → 8443 → 8053). Воркеры проксируют HTTP/SNI на 80/443.
- **Pro DNS** принимает DNS на 53, DoT на 853 и DoH через nginx на 8057. Воркеры получают ACL от CP и фильтруют соединения через nftables.
- **Dedicated** совмещает DNS и прокси на изолированной ноде. Конфигурация и сертификат привязаны к владельцу.
- **Control plane (CP)** на pereval.top — Docker Compose с nginx, Next.js, PostgreSQL 16, jobs и backup. Ноды получают обновления по HTTPS.

Ключевые решения:
1. **Пулы воркеров** (`src/poolrouting.py`): пул у сервиса > у категории > `default`; нода выбирается взвешенным rendezvous-хэшем (HRW) по здоровым нодам пула с учётом лимитов `max_clients` — во Free по точному IP клиента (`/32` IPv4, `/64` IPv6), в Pro по `user_id`/токену. Все домены пула для клиента идут с одного IP, при отказе ноды пересаживаются только клиенты упавшей ноды. Пустой пул → `fallback` → Primary (Free) / все ноды (Pro).
2. **Pro-доступ на уровне DNS**: токен (DoH-путь / DoT-SNI) или привязанный IP. IP, с которых приходят запросы подписчиков, попадают в динамический ACL (2 ч) и уезжают на воркеры long-poll'ом (<1 с). Истёкшая подписка → `plain` (обычный резолв без прокси), а не отказ: Android strict / iOS-профиль не имеют fallback-DNS.
3. **Один writer состояния — control plane** (Postgres). `pro_dns.py` и агенты — stateless-клиенты CP по HTTPS с bearer-секретом, кешируют политику на диске.
4. **DNS-петля**: ОС на DNS/прокси-нодах не использует 127.0.0.1 в `/etc/resolv.conf`; на Free-узлах и Pro-воркерах работает локальный кэширующий `dnsmasq` (`cache-dnsmasq.conf` на `127.0.0.1:53`, чистый форвардер без `address=` с `all-servers` на `1.1.1.1`/`8.8.8.8`/`9.9.9.9`), а `nginx` использует `resolver 127.0.0.1 valid=300s ipv6=off`.
5. NODATA на AAAA/HTTPS/SVCB в `pro_dns.py` (и для Free, и для Pro) — иначе клиенты уйдут по IPv6/ECH мимо прокси. UDP/443 на воркерах — reject (QUIC не проксируется).
6. **Общий TLS-сертификат сайта, Free и Pro**: lineage `pereval.top` с SAN `pereval.top`, `*.pereval.top`, `*.pro.pereval.top` и устаревшими Free-именами вне зоны сайта (`pereval.portbuddy.tech`); список — `cert_domains(doc)` в `generate.py` (попадает в `cluster-nodes.json`, `pro-nodes.json`, `services.json.meta`). Выпускается на CP вручную (`web/deploy/issue-cert.sh`, DNS-01), nginx-контейнер публикует копию в `/etc/letsencrypt/pereval` (root:10001, ключ 0640), ноды с ролями `free_primary`/`pro_dns` забирают её через `GET /api/internal/v1/node/cert` скриптом `src/cert_sync.py` (systemd-таймер раз в час, ETag = sha256 fullchain, проверка пары/срока/имён, атомарная запись, `nginx reload` + `SIGHUP pro_dns`). certbot на нодах не используется; `jobs/certwatch` напоминает о продлении за 25/14/7/3 дня и ругается, если хост отдаёт не тот сертификат, что лежит на CP.

---

## 3. Карта проекта и Dedicated

Каталог — `services.yaml`, топология — `config/*-cluster.yaml`, сборка — `src/generate.py`, конфигурации — `templates/`. Демоны и тесты — `src/` и `tests/`. В `web/src/` находятся маршруты Next.js (`app/`), контент (`content/`), серверная логика (`lib/`) и фоновые задачи (`jobs/`). CI — `.github/workflows/{deploy,web,release}.yml`.

### Dedicated

- Параметры тарифа и разрешённые страны задаёт секция `dedicated` в `config/dedicated.yaml`. Для «Семьи» доступны 10 профилей, IP/DDNS и свои сервисы в `/account/dedicated`. Украина выключена. Генератор разделяет публичный каталог и внутренние ID дата-центров (`dedicated-locations.json`).
- `family-billing.ts` проверяет подписку Lava.top MONTHLY ($14 или 1 190 ₽), доступность страны, баланс, лимит и публикацию обоих списков. Продажи и исполнение управляются отдельно через `DEDICATED_SALES` и `DEDICATED_AUTOMATION`. Изменения GitHub Secrets применяются при деплое.
- `web/src/jobs/dedicated.ts` и `web/src/lib/netgrid.ts` заказывают Starter с Ubuntu 24.04 и автопродлением (€2,98 сразу за месяц без возврата). Имя `pv-xxxxxxxx-xxxxxxxx` кодирует владельца и экземпляр. Сохранять его до заказа. При неопределённом результате сверять инвентарь, не повторять платный запрос. Старые имена сохраняются. После окончания доступа VPS остаётся оператору и продолжает оплачиваться.
- `dedicated-install.ts` устанавливает SSH-ключ и отключает вход по паролю. `dedicated-cert.ts` выпускает индивидуальный сертификат через Cloudflare DNS-01 и Let's Encrypt для имён в pereval.cc. Не передавать общий ключ CP на Dedicated. Для синхронизации менять вместе `src/dedicated_config.py` и `web/src/lib/dedicated-config.ts`.
- `jobs/domain-feeds.ts` ежедневно обновляет `rkn` из Antifilter (неофициальная выгрузка) и `mininform` из DOC Мининформа через antiword (частичное покрытие). Ошибки и резкие изменения сохраняют действующую версию. Проверка, история и откат — `/admin/domains`. Постоянные дополнения вносить в `manual`. Публикация через `domain-registry.ts` пересчитывает ограничения и уведомляет ноды.
- После генерации каталога выполнить `python3 src/build_dedicated.py` и `cp build/dedicated.tar.gz web/src/generated/` перед сборкой образа. Инструкции по запуску, ключам и восстановлению — `web/deploy/dedicated.md`. Для интеграционных тестов указать `DEDICATED_TEST_DATABASE_URL` и `BLOCKLIST_TEST_DATABASE_URL` на отдельную тестовую БД с миграциями.

---

## 4. `services.yaml` и `src/generate.py`

### 4.1. Модель

Генератор читает список `include` в `services.yaml` относительно каталога этого файла. Вложенные подключения и дубли разделов запрещены. В секции `pro` объединяются разные поля из двух файлов. Однофайловые конфигурации без `include` также поддерживаются.

- `services.yaml` содержит `meta`, `categories`, `disabled`, `passthrough`, `pro.categories` и `pro.admin_services`.
- `config/free-cluster.yaml` содержит `free` и `nodes`.
- `config/pro-cluster.yaml` содержит инфраструктуру `pro`, включая DNS, регионы, пулы и воркеры.
- `config/dedicated.yaml` содержит секцию `dedicated` с доменом, локациями и тарифами.

Рабочий конфиг локального кеша задаёт `templates/dnsmasq/cache-dnsmasq.conf`.

После объединения доступны следующие поля.
- `meta.name`, `meta.origin` (`https://pereval.top` — сайт/кабинет/API).
- `free.domain` (`free.pereval.top`) и `free.legacy_domains` (`pereval.portbuddy.tech`): все имена попадают в `server_name`, в SNI-map (→ 8443); legacy-имена вне зоны сайта добавляются в SAN единого сертификата (`cert_domains`).
- `nodes`: `primary`, `include_primary_in_dns`, `probe_sni`, `pools` (`{name: {note, fallback, strict_allowlist}}`), `workers` (`ip, name, weight, pools[], ssh_*`).
- `categories[]`: `id` (slug), `name`, `pool`, `services[]` (`name`, `pool?`, `domains[]`, `exclude_domains?[]`). Поддомены в DNS/SNI покрываются автоматически, но конкретные поддомены допустимо указывать явно — они нужны для работы через `/etc/hosts` (`src/update_hosts.py`). `exclude_domains` исключает служебные UDP/STUN/P2P-поддомены из проксирования в `pro_dns.py` и `nginx`, не подмешивая их в витрину российских сайтов `passthrough`.
- `disabled[]`, `passthrough`: как раньше (закомментированные домены; российские домены, которые нельзя проксировать).
- `pro`: `domain`, `dns_ip`, `cp_ip`, `pools`, `workers`, `categories[]` (тот же формат, tier=pro), опционально `admin_services[]` (или `admin_only: true` у сервиса в `pro.categories`) — сервисы Pro только для админов (`ADMIN_EMAIL`/`ADMIN_EMAILS`), скрытые с сайта и исключённые из статистики. Адреса из `203.0.113.0/24` считаются заглушками (предупреждение).

### 4.2. Валидация (`validate`)
Ошибки: невалидные домены/IP, дубли доменов (включая между Free и Pro), пересечения с `passthrough`, неизвестный пул у категории/сервиса/воркера, пул без воркеров, цикл `fallback`, дубль `id` категории, `pro` без `domain/dns_ip/workers`. Предупреждения: IP-подобные домены, пустые категории, адреса-заглушки.

### 4.3. Выходы
Генератор пишет конфигурации nginx и dnsmasq, карты политик, узлов и сервисов в `build/`, данные сайта в `web/src/generated/`.

```bash
python3 src/generate.py services.yaml 153.80.200.170 --check   # данные и шаблоны
python3 src/generate.py services.yaml 153.80.200.170           # полная сборка
python3 -m unittest discover -s tests
```

Плейсхолдеры шаблонов задаются в `build_values()` и `pro_values()`.

---

## 5. Демоны и утилиты (Python, только stdlib)

- **`pro_dns.py`** (единый демон для Free и Pro):
  - **Free Primary** (`pereval-free-dns.service`, `--tier free --no-cp`): UDP/TCP `:53`, DoT `:853`, DoH `127.0.0.1:8053` (за nginx `127.0.0.1:8443` с `X-Real-IP`), `free-policy-map.json`, привязка клиента к воркеру пула по точному IP (`/32` IPv4, `/64` IPv6) с квотами `max_clients` и автоматическим failover (fail-open на Primary при падении всех воркеров). Встроенный healthcheck (TLS ClientHello + `/healthz`, гистерезис 2/2) пишет `/var/www/geoblock/cluster-health.json` и при смене живых воркеров атомарно обновляет `nginx-workers-stream.conf` / `nginx-workers-http.conf` с `nginx -t && systemctl reload nginx`. SIGHUP перечитывает сертификат и `free-policy-map.json`.
  - **Pro DNS** (`pereval-pro-dns.service`, `--tier pro`, пользователь `pereval-dns` + `CAP_NET_BIND_SERVICE`): режимы по политике из CP (`proxy`, `plain`, `deny`), привязка по `user_id`/токену. Новые IP → `POST /api/internal/v1/dns/activity` немедленно; активность — батчем с суточными хэшами IP. SIGHUP перечитывает сертификат и `pro-policy-map.json`.
- **`healthcheck.py`**: библиотека проб воркеров (`probe_tls_sni`, `probe_http_healthz`, `atomic_write_text`), ставится в `/usr/local/lib/pereval/` и импортируется `pro_dns.py`.
- **`stats_collector.py`** (`pereval-stats.service`): без изменений формата; `service-map.json` содержит `pool`.
- **`pro_node_agent.py`** (`pereval-pro-agent.service`, root): гарантирует таблицу `inet pereval_pro` (set `pro_clients`, `iif lo accept`, trusted IPs, drop 80/443/9339, reject udp/443), long-poll `GET /api/internal/v1/node/acl`, diff → одна транзакция `nft -f -`; CP недоступен >10 мин — ничего не удаляет; `node/config.extra_domains` → `extra-*-allow.map` + `nginx -s reload`.
- **`supercell_proxy.py`** (`pereval-supercell.service`, пользователь `pereval-supercell`): прозрачный TCP-релей на `:9339` (закрыт `nftables` для всех кроме `@pro_clients`); валидирует стартовый пакет `ClientHello (10100)`, маршрутизирует соединение по сигнатурам игр Supercell (`content_hash`, `major_version`, `protocol`) с бесшовным live-probe при коллизии/обновлении и фоновой сверкой сигнатур (`--state-file`).
- **`cert_sync.py`** (`pereval-cert-sync.service` + `.timer`, root): `GET /api/internal/v1/node/cert` с `If-None-Match` (sha256 установленного `fullchain.pem`); 304/404 — ничего не делает; 200 — `ssl.load_cert_chain` на паре, срок ≥ суток, `--expect` имена покрыты (wildcard одного уровня), атомарная запись `privkey.pem` (0640/0600, `--group pereval-dns` на pro-dns) и `fullchain.pem`, затем `--reload` команды. Состояние — `<out>/.cert-sync.json`.
- **`update_hosts.py`**: клиентская утилита, без изменений.

Правило: регэкспы логов в `stats_collector.py` связаны с `log_format sni/hostproxy` во всех nginx-шаблонах.

---

## 6. Control plane (`web/`)

- **Стек**: Next.js 16 App Router (`output: standalone`), React 19, TypeScript, Tailwind v4 (`@tailwindcss/turbopack`), Drizzle ORM + postgres.js, Auth.js v5 (`next-auth@beta`, Google + Nodemailer magic-link, database-сессии), zod, nodemailer, recharts, vitest. Node 22, pnpm 12.
- **Данные**: схема в `src/lib/db/schema.ts` (таблицы Auth.js + `users_meta`, `subscriptions` (чистый `period_end`, grace только при `past_due`), `invoices`, `webhook_events` (дедуп по sha256 тела), `access_tokens` (ротация с перекрытием 48 ч), `bound_ips` (`static | ddns_host | ddns_push`), `ddns_keys`, `user_policy`, `settings`, `token_activity`, `acl_dynamic`, `nodes`, `mail_outbox`, `leads`, `audit_log`). Миграции: `pnpm db:generate` → `src/lib/db/migrations`, применяются при старте контейнера (`scripts/migrate.ts`).
- **Биллинг** (`src/lib/billing.ts`, `lava.ts`, `lava-webhook.ts`): `POST /api/billing/checkout` → `POST /api/v2/invoice` lava.top (RUB→BANK131, USD→`LAVA_USD_METHOD`), return-URL `/account/pay?ref=`; вебхук `POST /api/billing/lava/webhook` (`X-Api-Key` = `LAVA_WEBHOOK_KEY`, IP allowlist `158.160.60.174` в режиме `log|enforce`), события `payment.success|failed`, `subscription.recurring.payment.success|failed`, `subscription.cancelled`, envelope `refund.success|chargeback.initiated`; письмо админу на каждое. Сверка `GET /api/v1/invoices/{id}` (jobs каждые 6 ч), отмена `DELETE /api/v1/subscriptions`. `LAVA_MOCK=1` — локальная эмуляция (`scripts/lava-mock-webhook.ts`, `POST /api/billing/mock/pay`).
- **Политика/ACL для нод** (`policy.ts`, `acl.ts`, `bus.ts`): версии в `settings`, уведомления Postgres `LISTEN/NOTIFY`; `GET /api/internal/v1/policy?version&wait=25`, `GET /api/internal/v1/node/acl?version&wait=25` (long-poll, 304 без изменений), `GET /api/internal/v1/node/config`, `POST /api/internal/v1/dns/activity`, `GET /api/internal/v1/node/cert` (общий сертификат для free_primary и pro_dns, индивидуальный для dedicated, ETag/304; читает `CERT_DIR`, самоподписанный не отдаёт → 404; `src/lib/cert.ts`). Аутентификация нод — `Authorization: Bearer <secret>` (`nodes.secret_hash`), секрет выдаёт `pnpm admin node add <name> <kind> [ip]` (`kind`: `free_primary | pro_dns | pro_worker | dedicated`).
- **Кабинет** (`/account`, `src/lib/account.ts`): статус подписки, персональные адреса, профиль Apple (`/api/account/dns.mobileconfig`, DoH), привязка IP/DDNS (`/api/account/ips`, DynDNS2 push `GET /nic/update` с Basic-auth email + DDNS-ключ), категории, ротация токена, отмена/продление.
- **Почта**: outbox в Postgres (`mail_outbox`), отправка из `jobs` с ретраями; шаблоны в `mail-templates.ts`.
- **Админка** (`/admin`, `lib/admin*.ts`, `components/admin/`): аноним → `/account/login`, вне ADMIN_EMAILS и ADMIN_EMAIL → 404. Действия через `POST /api/admin/action` (zod, assertSameOrigin, requireAdmin), аудит в audit_log. CLI `pnpm admin` использует lib/admin.ts без Next.js. Клиентские компоненты импортируют только admin-constants.ts вместо серверного admin.ts.
- **Jobs** (`src/jobs/index.ts`): outbox 15 с, acl-expire 30 с, ddns 60 с, nodewatch 60 с, reconcile 6 ч, certwatch 12 ч (эталон — сертификат в `CERT_DIR`, иначе TLS сайта; напоминания за 25/14/7/3 дня с командой `./deploy/issue-cert.sh` и списком TXT-записей; алерт, если `pereval.top` / `free.pereval.top` / legacy / `pro.pereval.top` отдают другой отпечаток спустя 6 ч после выпуска), supercellwatch 12 ч (проверка рукопожатий `ClientHello 10100` к апстримам Supercell `:9339`, уведомление админа при смене версий, коллизиях или недоступности), digest ежедневно 08:00 МСК, retention сутки. `pnpm admin cert status|names`, `pnpm admin supercell status|check`.
- **Безопасность**: реальный IP только из `X-Real-IP` от nginx compose; CSRF — проверка `Origin`; rate-limit в nginx (`limit_req`) и в приложении; кабинет, админка и API `noindex`.
- **Сборка** — `web/Dockerfile`, `compose.yaml`, пользователь app (10001), бандлы jobs/admin/migrate в dist. Workflow web.yml проверяет код, публикует образ в GHCR и обновляет CP через SSH (CP_HOST, CP_SSH_USER, CP_SSH_KEY). Обслуживание хоста — deploy/setup-host-maintenance.sh. Дампы БД — 14 дней, до 20 файлов.

---

## 7. Деплой нод (`deploy.sh`)

```bash
./deploy.sh 153.80.200.170 ~/.ssh/id_ed25519 root            # Free: воркеры, затем primary
./deploy.sh 153.80.200.170 ~/.ssh/id_ed25519 root --pro      # Pro: pro-dns (pro.dns_ip), затем pro-воркеры
./deploy.sh <ip> ~/.ssh/id_ed25519 root --role pro-worker    # одна нода
```

- Манифесты файлов по ролям (`LIB_FILES`, `FREE_FILES`, `PRO_DNS_FILES`, `PRO_WORKER_FILES`); домены — из `cluster-nodes.json` / `pro-nodes.json`.
- Primary/worker (`apply.sh`): пакеты, sysctl, `poolrouting.py`/`dnscommon.py`/`healthcheck.py` в `/usr/local/lib/pereval/`, локальный кеш `dnsmasq` (`cache-dnsmasq.conf` на `127.0.0.1:53`), удаление старой статики сайта и устаревших юнитов (`pereval-doh.service`, `pereval-healthcheck.service`, `pereval-leads.service`), проверки портов 53/80/443/853/8053. На Primary: `pereval-free-dns.service` (`/usr/local/bin/pereval-free-dns.py`, `pro_dns.py --tier free`), `/etc/pereval/node.env` (из `FREE_PRIMARY_SECRET`), `pereval-cert-sync.{service,timer}` → `/etc/nginx/geoblock/ssl/` (`nginx reload` + `SIGHUP pereval-free-dns`); `certbot.timer` отключается. Пока боевого сертификата нет — старый LE этой ноды или самоподписанный с SAN на все Free-имена.
- pro-dns (`apply-pro.sh`): пользователь `pereval-dns`, `/etc/pereval/{node.env,pro-policy-map.json,ssl/}`, dnsmasq-кеш на 127.0.0.1:53 и `/etc/resolv.conf → 127.0.0.1`, nginx (DoH), `pereval-pro-dns.service`; сертификат — `pereval-cert-sync` с CP в `/etc/pereval/ssl/` (`--group pereval-dns`, reload nginx + `SIGHUP pro_dns`), первая синхронизация выполняется при деплое до старта демонов; пока сертификата на CP нет — временный самоподписанный.
- pro-worker: карты → `/etc/nginx/geoblock/nginx-*-allow.map` (+ пустые `extra-*-allow.map`), `cluster-nodes.json` для stats, nftables `/etc/nftables.d/pereval-pro.nft` (include в `/etc/nftables.conf`, порты 80/443/9339), `pereval-supercell.service`, `pereval-pro-agent.service`, `pereval-stats.service`.
- Для нового Pro-воркера добавьте в `pro.workers` файла `config/pro-cluster.yaml` уникальные `name`, `ip`, регион и пулы. Нужен доступ по SSH. Запустите деплой с `deploy_pro=true`. Регистрация в админке и новые секреты в GitHub не требуются.
- `deploy.yml` запускает `src/enroll_nodes.py`. Из одного GitHub Actions Secret `NODE_DEPLOY_SECRET` (32 случайных байта в hex) runner получает отдельные Bearer-ключи через HMAC-SHA256 по роли, имени и IPv4. У действующих нод приоритет имеют персональные ключи из `LEGACY_*` в workflow. Free-воркеры не обращаются к CP, Dedicated управляется отдельно.
- Сначала разверните web с командой `admin node enroll`. Runner передаёт на CP через SSH только манифест с хешами автоматически выданных ключей. Повторный запуск оставляет записи и статус отключённых нод без изменений. Конфликт имени, IP или ключа останавливает деплой до обновления нод. Для прекращения доступа отключите ноду в админке и уберите из каталога. Удалённая запись при наличии в каталоге создастся снова. Ротация мастер-ключа или смена IP требует согласованной замены регистраций.
- `deploy.sh` читает ключи из временного `NODE_SECRETS_DIR` и передаёт каждой ноде только её `node.env`. Для ручных запусков без этого каталога поддерживаются `FREE_PRIMARY_SECRET`, `PRO_DNS_SECRET`, `secret_env` (по умолчанию `<NAME>_SECRET`) и старый запасной `PRO_WORKER_SECRET`.
- CI: `.github/workflows/deploy.yml` (release → Free; `deploy_pro=true` → и Pro).

### Ручные шаги при вводе инфраструктуры
1. DNS-записи: `pereval.top`, `www.pereval.top` → CP VPS; `free.pereval.top` → 153.80.200.170; `pro.pereval.top` и `*.pro.pereval.top` → pro-dns VPS.
2. lava.top: продукт-подписка «Перевал Pro» с ценами MONTHLY в RUB и USD → `LAVA_OFFER_ID_PRO`, `LAVA_PRODUCT_ID_PRO` (взять из `GET https://gate.lava.top/api/v2/products` с `X-Api-Key`: `items[].id` — продукт, `items[].offers[].id` — оффер); API-ключ → `LAVA_API_KEY`; вебхук на `https://pereval.top/api/billing/lava/webhook` с методом «API key» → `LAVA_WEBHOOK_KEY`. **Секреты приложения хранятся в GitHub Secrets** (`SMTP_*`, `MAIL_FROM*`, `ADMIN_EMAIL`, `ADMIN_EMAILS`, `LAVA_*`, `AUTH_GOOGLE_*`): job `deploy` в `web.yml` переписывает их в `/opt/pereval/.env` при каждом деплое, править `.env` руками не нужно.
3. Google Cloud Console: OAuth-клиент с redirect `https://pereval.top/api/auth/callback/google` → `AUTH_GOOGLE_ID/SECRET`.
4. На CP VPS: `/opt/pereval/.env` из `web/deploy/.env.example` (пароли: `POSTGRES_PASSWORD` только `[A-Za-z0-9]`, `AUTH_SECRET`; остальное доезжает из GitHub Secrets), `docker compose up -d` (nginx стартует с временным самоподписанным). Один раз создайте `NODE_DEPLOY_SECRET` в GitHub Secrets и задайте `CP_HOST`, `CP_SSH_USER`, `CP_SSH_KEY` для авторегистрации нод.
5. Единый сертификат на CP: `cd /opt/pereval && ./deploy/issue-cert.sh` (TXT-записи `_acme-challenge.pereval.top` ×2, `_acme-challenge.pro.pereval.top`, `_acme-challenge.pereval.portbuddy.tech`); затем `./deploy.sh ...` (Free) и `./deploy.sh ... --pro` — ноды заберут сертификат при деплое и далее по таймеру. Продление — тот же скрипт по письму certwatch (за 25/14/7/3 дня).
6. Search Console: добавить `pereval.top`, отправить `https://pereval.top/sitemap.xml`.

---

## 8. Правила для агентов и контрибьюторов

1. **Не править `build/` и `web/src/generated/`** — только `services.yaml`, `config/*.yaml`, `templates/`, `src/`, затем `generate.py` (оба каталога gitignored и генерируются автоматически в CI и при сборке).
2. **Домены и сервисы**: в DNS/SNI родительский домен покрывает поддомены автоматически, но явно указанные поддомены (например, `plugins.jetbrains.com` при наличии `jetbrains.com`) удалять не нужно и можно добавлять — покрытые поддомены нужны для работы `/etc/hosts` (`src/update_hosts.py`, который не поддерживает wildcard и разворачивает только типовые префиксы); не добавлять широкие общие домены (`google.com`, `googleapis.com`, `cloudflare.com`); числовые домены — в кавычках; после правок — `--check` и полная сборка; Pro-домены — в `pro.categories`, с пулом. **При добавлении новых сервисов в `services.yaml` (`categories`, `pro.categories` или `pro.admin_services`) всегда обновлять `web/src/content/pseo-services.ts`** (`OVERRIDES`, а для значимых подпродуктов/игр — `SUB_PRODUCTS`; карточки для `pro.admin_services` не публикуются на сайте до переноса в `pro.categories`, но сразу готовы к публикации). **Тесты (`tests/*`, `web/tests/*`) проверяют общие инварианты каталога динамически — зашивать в тесты конкретные списки сервисов или править тесты при изменении списка сервисов не нужно.**
3. **Пулы**: новый воркер — в `nodes.workers`/`pro.workers` с `pools`; новая категория/сервис — с `pool` при необходимости; каждый объявленный пул должен иметь воркера (иначе ошибка сборки).
4. **Шаблоны**: `{{placeholder}}`; новый плейсхолдер → `build_values()`; шаблоны самодостаточны.
5. **Python-демоны**: только stdlib, Python 3.9+; `dnscommon.py`/`poolrouting.py` ищутся рядом с файлом и в `/usr/local/lib/pereval`; файлы, читаемые nginx, писать атомарно (`Path.replace`).
6. **web/**: перед коммитом `pnpm typecheck && pnpm lint && pnpm test`; миграции через `pnpm db:generate` (не править SQL руками); секреты только через env; письма — через `mail_outbox`; все мутации с проверкой `Origin`; IP клиента — только `clientIp()`.
7. **Контракт нод ↔ CP** (`/api/internal/v1/*`) менять синхронно в `web/src/app/api/internal` и `src/pro_dns.py` / `src/pro_node_agent.py` с тестами.
