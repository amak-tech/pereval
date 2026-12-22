import {
  catalog,
  normalizeSearchHost,
  proMirrors,
  poolLabel,
  serviceSlug,
  type Catalog,
} from "@/lib/catalog";

/** Контрольные сервисы без заголовка Cross-Origin-Resource-Policy: same-origin (для no-cors проб из браузера). */
export const CONTROL_PROBES: { id: string; name: string; host: string; url: string }[] = [
  { id: "claude", name: "Claude", host: "anthropic.com", url: "https://www.anthropic.com/favicon.ico" },
  { id: "chatgpt", name: "ChatGPT", host: "chatgpt.com", url: "https://chatgpt.com/favicon.ico" },
  { id: "gemini", name: "Gemini", host: "gemini.google.com", url: "https://gemini.google.com/favicon.ico" },
  { id: "cursor", name: "Cursor", host: "cursor.com", url: "https://cursor.com/favicon.ico" },
  { id: "jetbrains", name: "JetBrains", host: "jetbrains.com", url: "https://www.jetbrains.com/favicon.ico" },
];

export type PoolRoutes = Record<string, string | null>;

/** Free хранит время истечения в секундах, Pro — IP закреплённого выхода. */
export type RouteSelections = Record<string, number | string>;

export type CheckAccountContext = {
  routes?: PoolRoutes;
  backupRoutes?: PoolRoutes;
  switches?: RouteSelections;
  backupSwitches?: RouteSelections;
  preferredRegion?: string | null;
  authenticated: true;
  mode: "proxy" | "plain" | "deny";
  subscriptionStatus: string | null;
  ipBound: boolean;
  ipInDynamicAcl: boolean;
  dynamicAclExpiresAt: string | null;
  lastDnsSeenAt: string | null;
  disabledCategories: string[];
  /** Только для локальной подстановки в команды терминала — никогда не включается в отчёт для поддержки. */
  dohUrl: string | null;
  /** Только для локальной подстановки в команды терминала — никогда не включается в отчёт для поддержки. */
  dotHost: string | null;
};

export type CheckDedicatedContext = {
  dnsIp: string;
  disabledCategories: string[];
};

export type CheckContextResponse = {
  network?: { asn: string; provider: string } | null;
  detectedIp: string | null;
  checkDomain: string;
  checkUrl: string;
  ipv6CheckUrl: string | null;
  free: {
    domain: string;
    dnsIp: string;
    dohUrl: string;
    dotHost: string;
    workerIps: string[];
    routes: PoolRoutes;
    switches?: RouteSelections;
  };
  pro: {
    domain: string;
    dnsIp: string;
    workerIps: string[];
  } | null;
  dedicated: CheckDedicatedContext | null;
  account: CheckAccountContext | null;
};

export const BEACON_TIER_NAMES = { free: "Free", pro: "Pro", dedicated: "Dedicated" } as const;

export type BeaconResult =
  | {
      state: "ok";
      pereval: boolean;
      nodeIp?: string;
      route?: "primary" | "backup";
      tier: keyof typeof BEACON_TIER_NAMES | "none";
      mode: "proxy" | "none";
      ms: number;
    }
  | {
      state: "error";
      error: string;
      ms: number;
    };

export function decodeBeacon(data: { pereval?: unknown; tier?: unknown; mode?: unknown; nodeIp?: unknown; route?: unknown }, ms: number): BeaconResult {
  const { tier, mode } = data;
  if (data.pereval === true && mode === "proxy" && (tier === "free" || tier === "pro" || tier === "dedicated")) {
    const nodeIp = typeof data.nodeIp === "string" ? data.nodeIp : undefined;
    const route = tier === "pro" && (data.route === "backup" || data.route === "primary") ? data.route : undefined;
    return { state: "ok", pereval: true, tier, mode, ms, nodeIp, route };
  }
  return { state: "ok", pereval: false, tier: "none", mode: "none", ms };
}

export function backupActive(beacon?: BeaconResult | null) {
  return beacon?.state === "ok" && beacon.tier === "pro" && beacon.route === "backup";
}

export function dnsLabel(beacon: Extract<BeaconResult, { state: "ok" }>) {
  if (backupActive(beacon)) return "Pro · резервный в России";
  if (beacon.tier === "pro" && beacon.route === "primary" && catalog.pro?.backup) return "Pro · основной";
  return beacon.tier === "none" ? "—" : BEACON_TIER_NAMES[beacon.tier];
}

// DNS predicts the ingress IP. The pool beacon observes only the outgoing connection.
export function proPrediction(account: CheckAccountContext | null | undefined, beacon: BeaconResult, pool: string) {
  if (!backupActive(beacon)) {
    if (catalog.pro?.backup && (beacon.state !== "ok" || beacon.tier !== "pro" || !beacon.route)) return {};
    return { expected: account?.routes?.[pool] };
  }
  const ip = account?.backupRoutes?.[pool];
  const mirror = ip ? proMirrors().find(m => m.ip === ip) : undefined;
  return { backup: true, mirror, expected: ip === null ? null : mirror?.exit.ip };
}

export type NodeHealthResult = {
  id: "free" | "pro" | "backup";
  label: string;
  error?: string | null;
  host: string;
  ok: boolean;
  ms: number;
};

export type ServiceProbeResult = {
  id: string;
  name: string;
  host: string;
  ok: boolean;
  ms: number;
};

export type Ipv6ProbeResult = {
  state: "skipped" | "reachable" | "unreachable";
  ms?: number;
};

export type DomainLookupResult =
  | {
      status: "invalid";
      normalizedHost: string;
    }
  | {
      status: "free" | "pro";
      normalizedHost: string;
      matchedDomain: string;
      serviceName: string;
      serviceSlug: string;
      categoryId: string;
      categoryName: string;
      pool: string;
      poolName: string;
      categoryDisabled: boolean;
      note?: string;
    }
  | {
      status: "excluded";
      normalizedHost: string;
      matchedDomain: string;
      serviceName: string;
      categoryName: string;
    }
  | {
      status: "passthrough";
      normalizedHost: string;
      matchedDomain: string;
      note: string;
    }
  | {
      status: "disabled";
      normalizedHost: string;
      matchedDomain: string;
      groupName: string;
      note: string;
    }
  | {
      status: "not_found";
      normalizedHost: string;
    };

export type VerdictKind =
  | "ok"
  | "dns_not_configured"
  | "tspu_or_network"
  | "pro_access_issue"
  | "partial";

export type VerdictStep = {
  text: string;
  href?: string;
  linkLabel?: string;
};

export type VerdictResult = {
  kind: VerdictKind;
  tone: "ok" | "warn" | "err";
  causeLabel: string;
  title: string;
  summary: string;
  steps: VerdictStep[];
};

function suffixMatch(host: string, candidate: string): boolean {
  const c = candidate.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!c) return false;
  return host === c || host.endsWith(`.${c}`);
}

const VALID_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Проверяет домен или URL по каталогу Перевала (Free / Pro / excluded / passthrough / disabled / not_found). */
export function lookupDomainInCatalog(
  rawInput: string,
  cat: Catalog = catalog,
  disabledCategories: readonly string[] = [],
): DomainLookupResult {
  const host = normalizeSearchHost(rawInput);
  if (!host || !VALID_HOST_RE.test(host)) {
    return { status: "invalid", normalizedHost: host };
  }

  // 1. Сначала проверяем passthrough (российские сервисы, намеренно не проксируются)
  let bestPassthrough = "";
  for (const d of cat.passthrough.domains) {
    if (suffixMatch(host, d) && d.length > bestPassthrough.length) {
      bestPassthrough = d;
    }
  }
  if (bestPassthrough) {
    return {
      status: "passthrough",
      normalizedHost: host,
      matchedDomain: bestPassthrough,
      note: cat.passthrough.note,
    };
  }

  // 2. Ищем среди exclude_domains (служебные поддомены, исключённые из проксирования)
  let bestExcluded: { domain: string; serviceName: string; categoryName: string } | null = null;
  for (const c of cat.categories) {
    for (const s of c.services) {
      for (const ex of s.exclude_domains ?? []) {
        if (suffixMatch(host, ex) && (!bestExcluded || ex.length > bestExcluded.domain.length)) {
          bestExcluded = { domain: ex, serviceName: s.name, categoryName: c.name };
        }
      }
    }
  }
  if (bestExcluded) {
    return {
      status: "excluded",
      normalizedHost: host,
      matchedDomain: bestExcluded.domain,
      serviceName: bestExcluded.serviceName,
      categoryName: bestExcluded.categoryName,
    };
  }

  // 3. Активные сервисы Free и Pro (берём наиболее специфичное совпадение)
  const disabledSet = new Set(disabledCategories);
  let bestMatch: {
    domain: string;
    tier: "free" | "pro";
    serviceName: string;
    serviceSlug: string;
    categoryId: string;
    categoryName: string;
    pool: string;
    note?: string;
  } | null = null;

  for (const c of cat.categories) {
    for (const s of c.services) {
      for (const d of s.domains) {
        if (suffixMatch(host, d) && (!bestMatch || d.length > bestMatch.domain.length)) {
          bestMatch = {
            domain: d,
            tier: c.tier,
            serviceName: s.name,
            serviceSlug: serviceSlug(s),
            categoryId: c.id,
            categoryName: c.name,
            pool: s.pool || c.pool || "default",
            ...(s.note ? { note: s.note } : {}),
          };
        }
      }
    }
  }

  if (bestMatch) {
    return {
      status: bestMatch.tier,
      normalizedHost: host,
      matchedDomain: bestMatch.domain,
      serviceName: bestMatch.serviceName,
      serviceSlug: bestMatch.serviceSlug,
      categoryId: bestMatch.categoryId,
      categoryName: bestMatch.categoryName,
      pool: bestMatch.pool,
      poolName: poolLabel(bestMatch.pool),
      categoryDisabled: disabledSet.has(bestMatch.categoryId),
      ...(bestMatch.note ? { note: bestMatch.note } : {}),
    };
  }

  // 4. Отключённые домены
  let bestDisabled: { domain: string; groupName: string; note: string } | null = null;
  for (const g of cat.disabled) {
    for (const d of g.domains) {
      if (suffixMatch(host, d) && (!bestDisabled || d.length > bestDisabled.domain.length)) {
        bestDisabled = { domain: d, groupName: g.name, note: g.note };
      }
    }
  }
  if (bestDisabled) {
    return {
      status: "disabled",
      normalizedHost: host,
      matchedDomain: bestDisabled.domain,
      groupName: bestDisabled.groupName,
      note: bestDisabled.note,
    };
  }

  return { status: "not_found", normalizedHost: host };
}

export type VerdictInput = {
  nodeHealth?: readonly NodeHealthResult[];
  poolProbes?: Record<string, BeaconResult> | null;
  beacon: BeaconResult;
  probes: readonly ServiceProbeResult[];
  account: CheckAccountContext | null;
  dedicated?: CheckDedicatedContext | null;
  ipv6?: Ipv6ProbeResult;
  domainCheck?: DomainLookupResult | null;
};

/** Вычисляет главный вердикт диагностики («Проблема в DNS» vs «Блокировка ТСПУ / сети» vs «Pro-доступ» vs «Всё работает»). */
export function computeVerdict(input: VerdictInput): VerdictResult {
  const { beacon, probes, account, dedicated, ipv6, domainCheck } = input;
  const total = probes.length;
  const okCount = probes.filter((p) => p.ok).length;

  const mixedRoutes = Object.values(input.poolProbes ?? {}).some(p =>
    p.state === "ok" && p.nodeIp && (beacon.state === "error" || p.tier !== beacon.tier));
  if (mixedRoutes) {
    return {
      kind: "partial",
      tone: "warn",
      causeLabel: "Разные результаты проверок",
      title: "Прокси ответил, но проверка DNS дала другой результат",
      summary: "Браузер мог сохранить старый адрес после смены DNS или сети. Подтверждённые узлы видны ниже.",
      steps: [{ text: "Переподключитесь к сети и повторите проверку, чтобы обновить DNS-кэш." }],
    };
  }

  // 1. Маячок не ответил (сетевая ошибка / таймаут / блокировка)
  if (beacon.state === "error") {
    return {
      kind: "tspu_or_network",
      tone: "err",
      causeLabel: "Нет ответа проверочного узла",
      title: "Не удалось связаться с проверочным узлом check.pereval.top",
      summary:
        "Браузер не получил ответ от служебного узла проверки. Это бывает при блокировке DNS/TLS провайдером, закрытом порте 443, конфликте с VPN/антивирусом или временном сбое сети.",
      steps: [
        { text: "Отключите VPN, сторонний прокси или DPI-утилиты на время проверки и нажмите «Проверить ещё раз»." },
        { text: "Если проблема повторяется только в Wi-Fi — проверьте с мобильного интернета (или наоборот)." },
        { text: "Запустите скрипт диагностики или используйте команды для ручной проверки внизу страницы." },
      ],
    };
  }

  // 2. Маячок ответил от Control Plane -> DNS Перевала НЕ применяется
  if (beacon.tier === "none" || !beacon.pereval) {
    if (dedicated) {
      return {
        kind: "dns_not_configured",
        tone: "warn",
        causeLabel: "Подключение через Dedicated не подтверждено",
        title: "Маячок ответил напрямую",
        summary: "Браузер не направил запрос к маячку через ваш Dedicated-сервер. Проверьте, какой DNS использует браузер, и настройки подключения в кабинете.",
        steps: [{ text: "Сверьте настройки подключения к серверу.", href: "/account/dedicated", linkLabel: "Настройки Dedicated" }],
      };
    }
    if (account && (account.mode === "plain" || account.mode === "deny")) {
      return {
        kind: "pro_access_issue",
        tone: "warn",
        causeLabel: "Проблема с Pro-подпиской",
        title: "Подписка Pro неактивна — DNS работает в обычном режиме",
        summary:
          "Ваш аккаунт переведён в режим обычного DNS без проксирования (подписка истекла или не оплачена), поэтому сайты открываются напрямую через провайдера.",
        steps: [
          {
            text: "Проверьте статус подписки и продлите доступ в личном кабинете.",
            href: "/account",
            linkLabel: "Открыть личный кабинет",
          },
          {
            text: "Если вам нужны только базовые ИИ-сервисы и инструменты разработки, можно переключиться на бесплатный DNS.",
            href: "/setup",
            linkLabel: "Инструкция Free DNS",
          },
        ],
      };
    }

    return {
      kind: "dns_not_configured",
      tone: "err",
      causeLabel: "Проблема в настройке DNS",
      title: "DNS Перевала сейчас не используется в этом браузере",
      summary:
        "Маячок ответил напрямую. Проверьте кеш DNS, профиль устройства и настройки безопасного DNS в браузере.",
      steps: [
        { text: "Отключите сторонний «Безопасный DNS» (DNS-over-HTTPS) в настройках браузера — или пропишите в нём адрес DoH Перевала." },
        { text: "После смены DNS в системе выключите и снова включите Wi-Fi (или авиарежим на телефоне), чтобы сбросить кэш." },
        {
          text: "Если ваш провайдер перехватывает обычный DNS (порт 53) — настройте шифрованный DoH или DoT по инструкции.",
          href: "/setup",
          linkLabel: "Пошаговые инструкции",
        },
      ],
    };
  }

  const tierName = backupActive(beacon) ? "Резервный DNS Pro в России" : `Перевал ${BEACON_TIER_NAMES[beacon.tier]} DNS`;

  if (beacon.tier === "dedicated" && okCount < total) {
    return {
      kind: "partial",
      tone: "warn",
      causeLabel: "Dedicated подключён",
      title: `${tierName} работает, ответили ${okCount} из ${total} контрольных сервисов`,
      summary: "Маячок подтвердил, что DNS и HTTPS-прокси Dedicated работают. Доступность отдельных сервисов зависит от настроек сервера и сети.",
      steps: [{ text: "Проверьте категории и исключения на сервере.", href: "/account/dedicated", linkLabel: "Настройки Dedicated" }],
    };
  }

  // 3a. Pro DNS активен, но контрольные сервисы падают и IP не в bound_ips / acl_dynamic
  if (
    beacon.tier === "pro" &&
    account &&
    !account.ipBound &&
    !account.ipInDynamicAcl &&
    !Object.values(input.poolProbes ?? {}).some(p => p.state === "ok" && p.tier === "pro" && p.nodeIp) &&
    total > 0 &&
    okCount === 0
  ) {
    return {
      kind: "pro_access_issue",
      tone: "warn",
      causeLabel: "Доступ Pro по IP не подтверждён",
      title: "Pro DNS ответил. На момент проверки не было привязки IP или записи в списке доступа",
      summary:
        "Pro-воркеры пропускают соединения только с разрешённых IP подписчиков. Похоже, ваш IP сменился или ещё не синхронизировался после DNS-запроса.",
      steps: [
        { text: "Подождите 10–15 секунд и нажмите «Проверить ещё раз» — динамический ACL синхронизируется автоматически после первого DNS-запроса." },
        {
          text: "Если используете обычный DNS по IP (UDP/53) или роутер, привяжите текущий IP в личном кабинете.",
          href: "/account",
          linkLabel: "Привязать IP в кабинете",
        },
      ],
    };
  }

  if (beacon.tier !== "dedicated" && input.poolProbes) {
    const broken = Object.entries(input.poolProbes).filter(([, p]) =>
      p.state === "error" || p.tier !== beacon.tier || !p.nodeIp).map(([name]) => name);
    if (broken.length) return {
      kind: "partial", tone: "warn", causeLabel: "Не подтверждён маршрут прокси",
      title: tierName + " ответил. Нет подтверждения для пулов " + broken.join(", "),
      summary: "Маячок DNS доступен. Проверка выхода через прокси не завершилась или вернула другой маршрут. Причиной может быть кеш, доступ к узлу или сбой самого маячка.",
      steps: [{ text: "Сравните ожидаемый и фактический узлы ниже. Повторите проверку с другого подключения и сохраните оба отчёта." }],
    };
  }

  // 3b. DNS работает, но ни один контрольный сервис не отвечает -> ТСПУ / сеть / порт 443
  if (total > 0 && okCount === 0) {
    return {
      kind: "tspu_or_network",
      tone: "err",
      causeLabel: "Нет ответа от контрольных адресов",
      title: `${tierName} работает, но соединения до сервисов не проходят`,
      summary:
        "Маячок DNS ответил. Для проверки соединения с сервисами сравните результат в другой сети. Причиной может быть сеть, прокси, настройки браузера или сам сервис.",
      steps: [
        { text: "Перевал работает как прозрачный SNI-прокси: если ТСПУ провайдера режет TLS-соединение по имени сайта (SNI) или блокирует зарубежный IP-диапазон, смена DNS это не обойдёт." },
        { text: "Проверьте в другой сети (например, с мобильного оператора вместо домашнего Wi-Fi), чтобы убедиться, что ограничение именно на стороне текущего провайдера." },
        { text: "Запустите скрипт диагностики ниже. Он проверит отдельно DNS, подключение TCP, TLS и HTTP." },
      ],
    };
  }

  // 3c. Часть контрольных сервисов отвечает, часть нет
  if (total > 0 && okCount < total) {
    return {
      kind: "partial",
      tone: "warn",
      causeLabel: "Часть запросов завершилась ошибкой",
      title: `${tierName} работает, но ответили только ${okCount} из ${total} сервисов`,
      summary:
        "Маячок DNS ответил, отдельные проверки не прошли. Сравните результаты по пулам и попробуйте другую сеть.",
      steps: [
        ...(ipv6?.state === "reachable"
          ? [{ text: "IPv6 доступен. Проверьте ответ AAAA для проблемного сайта и адрес подключения." }]
          : []),
        { text: "Нажмите «Проверить ещё раз» через пару секунд, чтобы исключить случайный сетевой таймаут." },
        { text: "Проверьте этап обрыва через curl -vI. Сброс во время TLS сам по себе не доказывает фильтрацию." },
      ],
    };
  }

  const activeNode = backupActive(beacon) ? "backup" : beacon.tier;
  if (input.nodeHealth?.some(n => n.id === activeNode && !n.ok)) {
    return {
      kind: "partial", tone: "warn", causeLabel: "Не прошла прямая проверка узла",
      title: tierName + " обнаружен, но прямая проверка " + (beacon.tier === "free" ? "DoH" : "HTTPS") + " не прошла",
      summary: "Маячок и прямой запрос дали разные результаты. Возможны кеш DNS, другой протокол подключения или ограничение браузера.",
      steps: [{ text: "Запустите скрипт для вашей ОС и сравните результаты по протоколам в двух сетях." }],
    };
  }

  // 3d. DNS работает и все контрольные сервисы отвечают
  const steps: VerdictStep[] = [];
  if (ipv6?.state === "reachable") {
    steps.push({
      text: "IPv6 доступен. Для проблемного сайта проверьте ответ AAAA и адрес фактического подключения.",
    });
  }
  if (domainCheck?.status === "pro" && beacon.tier === "free") {
    steps.push({
      text: `Сайт ${domainCheck.normalizedHost} (${domainCheck.serviceName}) входит только в тариф Pro, а сейчас активен Free DNS.`,
      href: "/pro",
      linkLabel: "Подробнее о Pro",
    });
  } else if (domainCheck && (domainCheck.status === "free" || domainCheck.status === "pro") && domainCheck.categoryDisabled) {
    steps.push({
      text: `Категория «${domainCheck.categoryName}» сейчас выключена — включите её в кабинете.`,
      href: beacon.tier === "dedicated" ? "/account/dedicated" : "/account",
      linkLabel: "Настройки категорий",
    });
  }
  steps.push(
    { text: "Если конкретный сайт всё равно не открывается — проверьте его в блоке ниже, чтобы узнать, входит ли он в список Перевала." },
    { text: "Если сайт зависает, сравните результаты скрипта в двух сетях. Регион аккаунта и ограничения самой платформы проверяются отдельно." },
  );

  return {
    kind: "ok",
    tone: "ok",
    causeLabel: "Получены ответы на контрольные запросы",
    title: `${tierName} активен, все контрольные сервисы отвечают`,
    summary:
      "Маячок подтвердил DNS. Браузер получил ответы на контрольные запросы, но не видит их HTTP-кодов и не проверяет вход в аккаунт.",
    steps,
  };
}

export type SupportReportInput = {
  timestampIso: string;
  userAgent?: string;
  network?: { provider: string; kind: string; asn: string };
  poolProbes?: Record<string, BeaconResult> | null;
  freeRoutes?: PoolRoutes;
  verdict: VerdictResult;
  beacon: BeaconResult;
  nodeHealth?: readonly NodeHealthResult[];
  probes: readonly ServiceProbeResult[];
  ipv6?: Ipv6ProbeResult;
  domainCheck?: DomainLookupResult | null;
  account: CheckAccountContext | null;
};

/**
 * Формирует компактный текстовый отчёт для отправки в поддержку (Telegram / email).
 * ГАРАНТИЯ ПРИВАТНОСТИ: никогда не включает токены, dohUrl, dotHost с токеном, email или IP-адрес клиента.
 */
export function buildSupportReport(input: SupportReportInput): string {
  const lines: string[] = [];
  lines.push("Диагностика Перевал (/check)");
  lines.push(`Время (UTC): ${input.timestampIso}`);
  if (input.network) {
    const { provider, kind, asn } = input.network;
    const label = [provider, kind, /^\d{1,10}$/.test(asn) ? "AS" + asn : ""].filter(Boolean).join(" · ");
    if (label) lines.push("Сеть · " + label);
  }
  if (input.userAgent) {
    lines.push(`Браузер/ОС: ${input.userAgent}`);
  }
  lines.push(`Вердикт: [${input.verdict.kind}] ${input.verdict.causeLabel} — ${input.verdict.title}`);

  if (input.beacon.state === "ok") {
    lines.push(
      `Маячок DNS: tier=${input.beacon.tier}${input.beacon.route ? ", route=" + input.beacon.route : ""}, pereval=${input.beacon.pereval ? "yes" : "no"}, mode=${input.beacon.mode} (${input.beacon.ms} ms)`,
    );
  } else {
    lines.push(`Маячок DNS: error (${input.beacon.error}, ${input.beacon.ms} ms)`);
  }

  // Only print public catalog names. Dedicated addresses and unknown IPs stay local.
  const nodeName = (ip?: string | null) => {
    if (ip === catalog.free.dns_ip) return "Primary";
    return [...catalog.free.workers, ...catalog.pro?.workers ?? []].find(w => w.ip === ip)?.name || "—";
  };
  const tier = input.beacon.state === "ok" ? input.beacon.tier : "none";
  if (tier !== "dedicated") {
    for (const [pool, p] of Object.entries(input.poolProbes ?? {})) {
      const observed = p.state === "error" ? p.error : p.tier + "/" + nodeName(p.nodeIp);
      const prediction = proPrediction(input.account, input.beacon, pool);
      const expected = tier === "free" ? input.freeRoutes?.[pool] : tier === "pro" ? prediction.expected : undefined;
      const ingress = prediction.mirror ? prediction.mirror.name + " → " : "";
      const forecast = expected === null ? "нет узла" : ingress + nodeName(expected);
      lines.push("Пул " + pool + " · прогноз " + forecast + " · результат " + observed + " (" + p.ms + " ms)");
    }
  }

  if (input.nodeHealth && input.nodeHealth.length > 0) {
    const nodes = input.nodeHealth
      .map((n) => `${n.label}=${n.ok ? "ok" : n.error || "fail"} (${n.ms}ms)`)
      .join(", ");
    lines.push(`Узлы DNS: ${nodes}`);
  }

  if (input.probes.length > 0) {
    const okCount = input.probes.filter((p) => p.ok).length;
    const detail = input.probes
      .map((p) => `${p.name}:${p.ok ? `${p.ms}ms` : "fail"}`)
      .join(", ");
    lines.push(`Контрольные запросы без проверки HTTP-кода (${okCount}/${input.probes.length}): ${detail}`);
  }

  if (input.ipv6 && input.ipv6.state !== "skipped") {
    lines.push(
      `IPv6: ${input.ipv6.state === "reachable" ? `активен (${input.ipv6.ms ?? 0}ms)` : "недоступен"}`,
    );
  }

  if (input.account) {
    const flags = [
      `mode=${input.account.mode}`,
      `sub=${input.account.subscriptionStatus ?? "none"}`,
      `ipBound=${input.account.ipBound ? "yes" : "no"}`,
      `dynAcl=${input.account.ipInDynamicAcl ? "yes" : "no"}`,
      `disabledCats=${input.account.disabledCategories.length > 0 ? input.account.disabledCategories.join(",") : "none"}`,
    ];
    if (input.account.lastDnsSeenAt) {
      flags.push(`lastDns=${input.account.lastDnsSeenAt}`);
    }
    lines.push(`Pro-аккаунт: ${flags.join(", ")}`);
  }

  if (input.domainCheck && input.domainCheck.status !== "invalid") {
    const d = input.domainCheck;
    // The input can contain an IP, a private DNS hostname or a personal subdomain.
    if (!("matchedDomain" in d) || !d.matchedDomain) return lines.join("\n");
    const display = d.normalizedHost === "www." + d.matchedDomain ? d.normalizedHost : d.matchedDomain;
    if (d.status === "free" || d.status === "pro") {
      lines.push(
        `Проверяемый сайт: ${display} -> ${d.status.toUpperCase()} (${d.serviceName}, pool=${d.pool}, catDisabled=${d.categoryDisabled ? "yes" : "no"})`,
      );
    } else if (d.status === "passthrough") {
      lines.push(`Проверяемый сайт: ${display} -> passthrough (${d.matchedDomain})`);
    } else if (d.status === "disabled") {
      lines.push(`Проверяемый сайт: ${display} -> disabled (${d.groupName})`);
    } else if (d.status === "excluded") {
      lines.push(`Проверяемый сайт: ${display} -> excluded (${d.serviceName})`);
    }
  }

  return lines.join("\n");
}
