import type { DiagnosticReport } from "../diagnostic-report";
import {
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { AdapterAccountType } from "next-auth/adapters";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

// ---------------------------------------------------------------- Auth.js
// Стандартная схема @auth/drizzle-adapter (users / accounts / sessions / verification_tokens).

export const users = pgTable("users", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name"),
  email: text("email").unique().notNull(),
  emailVerified: ts("email_verified"),
  image: text("image"),
});

export const accounts = pgTable(
  "accounts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").$type<AdapterAccountType>().notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerAccountId] })],
);

export const sessions = pgTable("sessions", {
  sessionToken: text("session_token").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: ts("expires").notNull(),
});

export const verificationTokens = pgTable(
  "verification_tokens",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: ts("expires").notNull(),
  },
  (t) => [primaryKey({ columns: [t.identifier, t.token] })],
);

// ---------------------------------------------------------------- Наши таблицы

export const usersMeta = pgTable("users_meta", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastLoginAt: ts("last_login_at"),
  locale: text("locale").notNull().default("ru"),
});

export type SubscriptionStatus = "pending" | "active" | "past_due" | "cancelled" | "expired";

export const subscriptions = pgTable(
  "subscriptions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    plan: text("plan").notNull().default("pro"),
    provider: text("provider").notNull().default("lava"),
    parentContractId: text("parent_contract_id").unique(),
    offerId: text("offer_id"),
    currency: text("currency"),
    periodicity: text("periodicity").notNull().default("MONTHLY"),
    status: text("status").$type<SubscriptionStatus>().notNull().default("pending"),
    startedAt: ts("started_at"),
    // Чистый конец оплаченного периода; grace добавляется только при past_due (см. lib/subscription.ts)
    periodEnd: ts("period_end"),
    // Конец периода у lava.top, если срок доступа Pro включает доплату или перенос остатка.
    providerPeriodEnd: ts("provider_period_end"),
    cancelledAt: ts("cancelled_at"),
    lastEventAt: ts("last_event_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("subscriptions_user_idx").on(t.userId), index("subscriptions_status_idx").on(t.status)],
);

export type InvoiceKind = "dedicated_family" | "first" | "renewal" | "extra_ip" | "topup" | "extra_ip_topup";

export const invoices = pgTable(
  "invoices",
  {
    // id инвойса/контракта lava.top
    id: text("id").primaryKey(),
    ref: text("ref").notNull().unique(),
    email: text("email").notNull(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    subscriptionId: text("subscription_id").references(() => subscriptions.id, { onDelete: "set null" }),
    kind: text("kind").$type<InvoiceKind>().notNull().default("first"),
    status: text("status").notNull().default("new"),
    amount: text("amount"),
    currency: text("currency"),
    paymentUrl: text("payment_url"),
    raw: jsonb("raw"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("invoices_email_idx").on(t.email), index("invoices_user_idx").on(t.userId)],
);

export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    bodySha256: text("body_sha256").notNull().unique(),
    eventType: text("event_type").notNull(),
    contractId: text("contract_id"),
    receivedAt: ts("received_at").notNull().defaultNow(),
    processedAt: ts("processed_at"),
    error: text("error"),
    payload: jsonb("payload").notNull(),
  },
  (t) => [index("webhook_events_contract_idx").on(t.contractId), index("webhook_events_received_at_idx").on(t.receivedAt)],
);

export const accessTokens = pgTable(
  "access_tokens",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    createdAt: ts("created_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [index("access_tokens_user_idx").on(t.userId), index("access_tokens_revoked_at_idx").on(t.revokedAt)],
);

export type BoundIpKind = "static" | "ddns_host" | "ddns_push";

export const boundIps = pgTable(
  "bound_ips",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<BoundIpKind>().notNull().default("static"),
    ip: inet("ip"),
    hostname: text("hostname"),
    label: text("label").notNull().default(""),
    lastResolvedAt: ts("last_resolved_at"),
    lastError: text("last_error"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("bound_ips_user_idx").on(t.userId), uniqueIndex("bound_ips_ip_uidx").on(t.ip)],
);

export const ddnsKeys = pgTable("ddns_keys", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  keyHash: text("key_hash").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastUsedAt: ts("last_used_at"),
});

export const userPolicy = pgTable("user_policy", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  disabledCategories: text("disabled_categories").array().notNull().default([]),
  preferredRegion: text("preferred_region"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const tokenActivity = pgTable(
  "token_activity",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    day: text("day").notNull(), // YYYY-MM-DD (UTC)
    ipHash: text("ip_hash").notNull(),
    firstSeen: ts("first_seen").notNull(),
    lastSeen: ts("last_seen").notNull(),
    queries: integer("queries").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.day, t.ipHash] }),
    index("token_activity_last_seen_idx").on(t.lastSeen),
    index("token_activity_day_idx").on(t.day),
  ],
);

export const aclDynamic = pgTable(
  "acl_dynamic",
  {
    ip: inet("ip").primaryKey(),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    expiresAt: ts("expires_at").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("acl_dynamic_expires_idx").on(t.expiresAt)],
);

/** free_primary — Free Primary (получает единый сертификат); pro_dns / pro_worker — Pro; dedicated — задел. */
export type NodeKind = "free_primary" | "pro_dns" | "pro_worker" | "dedicated";

export const nodes = pgTable("nodes", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  kind: text("kind").$type<NodeKind>().notNull(),
  name: text("name").notNull().unique(),
  ip: text("ip"),
  secretHash: text("secret_hash").notNull(),
  tenantUserId: text("tenant_user_id").references(() => users.id, { onDelete: "set null" }),
  enabled: boolean("enabled").notNull().default(true),
  lastSeenAt: ts("last_seen_at"),
  lastHealth: jsonb("last_health"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const mailOutbox = pgTable(
  "mail_outbox",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    to: text("to").notNull(),
    subject: text("subject").notNull(),
    text: text("text").notNull(),
    html: text("html"),
    replyTo: text("reply_to"),
    createdAt: ts("created_at").notNull().defaultNow(),
    sentAt: ts("sent_at"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    lastError: text("last_error"),
  },
  (t) => [index("mail_outbox_pending_idx").on(t.sentAt, t.nextAttemptAt)],
);

export const leads = pgTable("leads", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  createdAt: ts("created_at").notNull().defaultNow(),
  email: text("email").notNull(),
  plan: text("plan").notNull(),
  scenario: text("scenario").notNull(),
  desiredServices: text("desired_services").array().notNull().default([]),
  contact: text("contact").notNull().default(""),
  page: text("page").notNull().default(""),
  ipHash: text("ip_hash").notNull().default(""),
  userAgent: text("user_agent").notNull().default(""),
});

export const auditLog = pgTable(
  "audit_log",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    at: ts("at").notNull().defaultNow(),
    userId: text("user_id"),
    action: text("action").notNull(),
    details: jsonb("details"),
  },
  (t) => [index("audit_log_at_idx").on(t.at), index("audit_log_user_id_idx").on(t.userId)],
);

// Dedicated: пользовательские настройки переживают замену VPS.
const dedicatedId = () => text("id").primaryKey().$defaultFn(() => crypto.randomUUID());
const created = () => ts("created_at").defaultNow().notNull();
export const dedicatedServers = pgTable("dedicated_servers", {
  id: dedicatedId(),
  userId: text("user_id").notNull().unique().references(() => users.id),
  slug: text("slug").unique().notNull(),
  location: text("location").notNull(),
  status: text("status").notNull().default("pending"),
  configVersion: integer("config_version").notNull().default(1),
  disabledCategories: text("disabled_categories").array().notNull().default([]),
  retainUntil: ts("retain_until"),
  lastResyncAt: ts("last_resync_at"),
  createdAt: created(),
});
const serverRef = () => text("server_id").notNull().references(() => dedicatedServers.id);

export const dedicatedInstances = pgTable("dedicated_instances", {
  id: dedicatedId(), serverId: serverRef(),
  nodeId: text("node_id").unique().references(() => nodes.id),
  external: boolean("external").notNull().default(false),
  providerId: text("provider_id").unique(),
  providerHostname: text("provider_hostname").unique(),
  orderSentAt: ts("order_sent_at"),
  bootstrapSecret: text("bootstrap_secret"),
  hostFingerprint: text("host_fingerprint"),
  dcId: integer("dc_id").notNull(),
  ip: inet("ip"),
  status: text("status").notNull().default("ordering"),
  softwareVersion: text("software_version"),
  ruCheckAt: ts("ru_check_at"),
  monthlyCostCentsEur: integer("monthly_cost_cents_eur").notNull(),
  paidUntil: ts("paid_until"), nextChargeAt: ts("next_charge_at"),
  autoRenew: boolean("auto_renew"), lastBillingSyncAt: ts("last_billing_sync_at"),
  createdAt: created(),
}, t => [index("dedicated_instances_server_idx").on(t.serverId)]);

export const dedicatedOrders = pgTable("dedicated_orders", {
  invoiceId: text("invoice_id").primaryKey().references(() => invoices.id),
  serverId: serverRef(),
  subscriptionId: text("subscription_id").references(() => subscriptions.id),
  location: text("location").notNull(),
  readyAt: ts("ready_at"),
  cancelAfterReady: text("cancel_after_ready").array().notNull().default([]),
  createdAt: created(),
});

export const dedicatedOperations = pgTable("dedicated_operations", {
  id: dedicatedId(), serverId: serverRef(),
  instanceId: text("instance_id").references(() => dedicatedInstances.id),
  previousInstanceId: text("previous_instance_id").references(() => dedicatedInstances.id),
  targetLocation: text("target_location"),
  consecutiveErrors: integer("consecutive_errors").notNull().default(0),
  idempotencyKey: text("idempotency_key").unique().notNull(),
  kind: text("kind").notNull(), status: text("status").notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").defaultNow().notNull(),
  dispatchedAt: ts("dispatched_at"),
  leaseUntil: ts("lease_until"), lastError: text("last_error"),
  createdAt: created(),
}, t => [index("dedicated_queue_idx").on(t.status, t.nextAttemptAt)]);

export const dedicatedProfiles = pgTable("dedicated_profiles", {
  id: dedicatedId(), serverId: serverRef(), label: text("label").notNull(),
  tokenHash: text("token_hash").unique().notNull(),
  encryptedToken: text("encrypted_token").notNull(),
  previousHash: text("previous_hash"), previousUntil: ts("previous_until"),
  lastSeenAt: ts("last_seen_at"), revokedAt: ts("revoked_at"), createdAt: created(),
});
export const dedicatedIpBindings = pgTable("dedicated_ip_bindings", {
  id: dedicatedId(), serverId: serverRef(),
  kind: text("kind").notNull(), ip: inet("ip"), hostname: text("hostname"),
  pushHash: text("push_hash"), resolvedAt: ts("resolved_at"),
  createdAt: created(),
}, t => [uniqueIndex("dedicated_binding_ip_idx").on(t.serverId, t.ip)]);
export const dedicatedCustomServices = pgTable("dedicated_custom_services", {
  id: dedicatedId(), serverId: serverRef(), name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(true),
});
export const dedicatedCustomDomains = pgTable("dedicated_custom_domains", {
  serviceId: text("service_id").notNull().references(() => dedicatedCustomServices.id, { onDelete: "cascade" }),
  domain: text("domain").notNull(),
  status: text("status").notNull().default("pending"),
}, t => [primaryKey({ columns: [t.serviceId, t.domain] })]);
export const dedicatedExclusions = pgTable("dedicated_exclusions", {
  serverId: serverRef(), domain: text("domain").notNull(),
}, t => [primaryKey({ columns: [t.serverId, t.domain] })]);
export const dedicatedCertificates = pgTable("dedicated_certificates", {
  serverId: serverRef().primaryKey(),
  fullchain: text("fullchain").notNull(), encryptedKey: text("encrypted_key").notNull(),
  expiresAt: ts("expires_at").notNull(), appliedAt: ts("applied_at"),
});
export const domainBlocklistSources = pgTable("domain_blocklist_sources", {
  id: text("id").primaryKey(), version: integer("version").notNull().default(0),
  publishedAt: ts("published_at"),
});
export const domainBlocklistImports = pgTable("domain_blocklist_imports", {
  id: dedicatedId(),
  sourceId: text("source_id").notNull().references(() => domainBlocklistSources.id),
  baseVersion: integer("base_version").notNull(), publishedVersion: integer("published_version"),
  author: text("author").notNull(), digest: text("digest").notNull(),
  mode: text("mode").notNull(), report: jsonb("report").notNull(),
  createdAt: created(),
}, t => [uniqueIndex("blocklist_version_idx").on(t.sourceId, t.publishedVersion)]);
export const domainBlocklistEntries = pgTable("domain_blocklist_entries", {
  importId: text("import_id").notNull().references(() => domainBlocklistImports.id, { onDelete: "cascade" }),
  domain: text("domain").notNull(),
}, t => [primaryKey({ columns: [t.importId, t.domain] })]);

export const diagnosticReports = pgTable("diagnostic_reports", {
  id: text("id").primaryKey(),
  createdAt: ts("created_at").defaultNow().notNull(),
  asn: text("asn"),
  provider: text("provider"),
  report: jsonb("report").$type<DiagnosticReport>().notNull(),
}, t => [index("diagnostic_reports_created_idx").on(t.createdAt)]);

// One row per requested RU location and protocol, including missing observations.
export const blockwatchHistory = pgTable("blockwatch_history", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  checkedAt: ts("checked_at").notNull(),
  tier: text("tier").notNull(),
  node: text("node").notNull(),
  ip: text("ip").notNull(),
  asn: integer("asn").notNull(),
  city: text("city").notNull(),
  method: text("method").notNull(),
  ok: boolean("ok"),
  latencyMs: integer("latency_ms"),
  stage: text("stage"),
  detail: text("detail"),
  first: jsonb("first").$type<{ok: boolean | null; latencyMs: number | null; error: string | null}>(),
  cpReachable: boolean("cp_reachable").notNull(),
  cpHttps: boolean("cp_https"),
  control: boolean("control"),
  closed: boolean("closed"),
}, t => [
  index("blockwatch_history_time_idx").on(t.checkedAt),
  index("blockwatch_history_point_idx").on(t.asn, t.city, t.checkedAt),
]);

// Входящие уведомления Lava. Идентификатор письма не заменяет invoices.id при зачислении.
export type LavaMailStatus = "pending" | "processing" | "retry" | "completed" | "duplicate" | "review";
export const lavaMailEvents = pgTable("lava_mail_events", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  messageId: text("message_id").notNull().unique(),
  invoiceId: text("invoice_id"),
  email: text("email"),
  amount: text("amount"),
  currency: text("currency"),
  status: text("status").$type<LavaMailStatus>().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  error: text("error"),
  receivedAt: ts("received_at").notNull().defaultNow(),
  processedAt: ts("processed_at"),
}, t => [index("lava_mail_due_idx").on(t.status, t.nextAttemptAt)]);
