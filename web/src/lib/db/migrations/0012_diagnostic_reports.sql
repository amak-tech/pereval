CREATE TABLE "diagnostic_reports" (
	"id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"asn" text,
	"provider" text,
	"report" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "diagnostic_reports_created_idx" ON "diagnostic_reports" USING btree ("created_at");