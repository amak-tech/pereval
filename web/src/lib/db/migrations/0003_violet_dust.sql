CREATE TABLE "dedicated_certificates" (
	"server_id" text PRIMARY KEY NOT NULL,
	"fullchain" text NOT NULL,
	"encrypted_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"applied_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "dedicated_custom_domains" (
	"service_id" text NOT NULL,
	"domain" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "dedicated_custom_domains_service_id_domain_pk" PRIMARY KEY("service_id","domain")
);
--> statement-breakpoint
CREATE TABLE "dedicated_custom_services" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dedicated_exclusions" (
	"server_id" text NOT NULL,
	"domain" text NOT NULL,
	CONSTRAINT "dedicated_exclusions_server_id_domain_pk" PRIMARY KEY("server_id","domain")
);
--> statement-breakpoint
CREATE TABLE "dedicated_instances" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"node_id" text,
	"provider_id" text,
	"dc_id" integer NOT NULL,
	"ip" "inet",
	"status" text DEFAULT 'ordering' NOT NULL,
	"software_version" text,
	"monthly_cost_cents_eur" integer NOT NULL,
	"paid_until" timestamp with time zone,
	"next_charge_at" timestamp with time zone,
	"auto_renew" boolean,
	"last_billing_sync_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dedicated_instances_node_id_unique" UNIQUE("node_id"),
	CONSTRAINT "dedicated_instances_provider_id_unique" UNIQUE("provider_id")
);
--> statement-breakpoint
CREATE TABLE "dedicated_ip_bindings" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"kind" text NOT NULL,
	"ip" "inet",
	"hostname" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dedicated_operations" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"instance_id" text,
	"idempotency_key" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dedicated_operations_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "dedicated_orders" (
	"invoice_id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"subscription_id" text,
	"location" text NOT NULL,
	"cancel_after_ready" text[] DEFAULT '{}' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dedicated_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"server_id" text NOT NULL,
	"label" text NOT NULL,
	"token_hash" text NOT NULL,
	"encrypted_token" text NOT NULL,
	"previous_hash" text,
	"previous_until" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dedicated_profiles_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "dedicated_servers" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"slug" text NOT NULL,
	"location" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"config_version" integer DEFAULT 1 NOT NULL,
	"disabled_categories" text[] DEFAULT '{}' NOT NULL,
	"retain_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dedicated_servers_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "dedicated_servers_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "domain_blocklist_entries" (
	"import_id" text NOT NULL,
	"domain" text NOT NULL,
	CONSTRAINT "domain_blocklist_entries_import_id_domain_pk" PRIMARY KEY("import_id","domain")
);
--> statement-breakpoint
CREATE TABLE "domain_blocklist_imports" (
	"id" text PRIMARY KEY NOT NULL,
	"source_id" text NOT NULL,
	"base_version" integer NOT NULL,
	"published_version" integer,
	"author" text NOT NULL,
	"digest" text NOT NULL,
	"mode" text NOT NULL,
	"report" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "domain_blocklist_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "dedicated_certificates" ADD CONSTRAINT "dedicated_certificates_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_custom_domains" ADD CONSTRAINT "dedicated_custom_domains_service_id_dedicated_custom_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."dedicated_custom_services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_custom_services" ADD CONSTRAINT "dedicated_custom_services_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_exclusions" ADD CONSTRAINT "dedicated_exclusions_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_instances" ADD CONSTRAINT "dedicated_instances_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_instances" ADD CONSTRAINT "dedicated_instances_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_ip_bindings" ADD CONSTRAINT "dedicated_ip_bindings_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_operations" ADD CONSTRAINT "dedicated_operations_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_operations" ADD CONSTRAINT "dedicated_operations_instance_id_dedicated_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."dedicated_instances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_orders" ADD CONSTRAINT "dedicated_orders_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_orders" ADD CONSTRAINT "dedicated_orders_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_orders" ADD CONSTRAINT "dedicated_orders_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_profiles" ADD CONSTRAINT "dedicated_profiles_server_id_dedicated_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."dedicated_servers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dedicated_servers" ADD CONSTRAINT "dedicated_servers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_blocklist_entries" ADD CONSTRAINT "domain_blocklist_entries_import_id_domain_blocklist_imports_id_fk" FOREIGN KEY ("import_id") REFERENCES "public"."domain_blocklist_imports"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_blocklist_imports" ADD CONSTRAINT "domain_blocklist_imports_source_id_domain_blocklist_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."domain_blocklist_sources"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dedicated_instances_server_idx" ON "dedicated_instances" USING btree ("server_id");--> statement-breakpoint
CREATE UNIQUE INDEX "dedicated_binding_ip_idx" ON "dedicated_ip_bindings" USING btree ("server_id","ip");--> statement-breakpoint
CREATE INDEX "dedicated_queue_idx" ON "dedicated_operations" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "blocklist_version_idx" ON "domain_blocklist_imports" USING btree ("source_id","published_version");