CREATE TABLE "blockwatch_history" (
	"id" text PRIMARY KEY NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"tier" text NOT NULL,
	"node" text NOT NULL,
	"ip" text NOT NULL,
	"asn" integer NOT NULL,
	"city" text NOT NULL,
	"method" text NOT NULL,
	"ok" boolean,
	"latency_ms" integer,
	"stage" text,
	"detail" text,
	"first" jsonb,
	"cp_reachable" boolean NOT NULL,
	"cp_https" boolean,
	"control" boolean,
	"closed" boolean
);
--> statement-breakpoint
CREATE INDEX "blockwatch_history_time_idx" ON "blockwatch_history" USING btree ("checked_at");--> statement-breakpoint
CREATE INDEX "blockwatch_history_point_idx" ON "blockwatch_history" USING btree ("asn","city","checked_at");