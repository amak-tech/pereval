CREATE TABLE "lava_mail_events" (
	"id" text PRIMARY KEY NOT NULL,
	"message_id" text NOT NULL,
	"invoice_id" text,
	"email" text,
	"amount" text,
	"currency" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "lava_mail_events_message_id_unique" UNIQUE("message_id")
);
--> statement-breakpoint
CREATE INDEX "lava_mail_due_idx" ON "lava_mail_events" USING btree ("status","next_attempt_at");