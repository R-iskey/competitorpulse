CREATE TABLE "changes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "changes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"poll_id" bigint NOT NULL,
	"competitor_id" bigint NOT NULL,
	"detected_at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"fields" jsonb NOT NULL,
	"priority" smallint NOT NULL,
	"summary" text,
	"summary_status" text NOT NULL,
	"summarized_at" timestamp with time zone,
	"model" text,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"next_try_at" timestamp with time zone,
	"send_alone" boolean DEFAULT false NOT NULL,
	CONSTRAINT "changes_pollId_unique" UNIQUE("poll_id"),
	CONSTRAINT "changes_kind" CHECK ("changes"."kind" in ('updated', 'delisted', 'relisted')),
	CONSTRAINT "changes_status" CHECK ("changes"."summary_status" in ('pending', 'done', 'failed', 'skipped', 'cancelled')),
	CONSTRAINT "changes_summary" CHECK (("changes"."summary_status" = 'done') = ("changes"."summary" is not null))
);
--> statement-breakpoint
CREATE TABLE "competitors" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "competitors_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"external_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"removed_at" timestamp with time zone,
	"next_poll_at" timestamp with time zone NOT NULL,
	"next_poll_reason" text NOT NULL,
	"attempt_token" uuid,
	"attempt_expires_at" timestamp with time zone,
	"presence" text DEFAULT 'unknown' NOT NULL,
	"baseline_price" text,
	"baseline_title" text,
	"baseline_tagline" text,
	"baseline_description" text,
	"last_polled_at" timestamp with time zone,
	"last_listing_at" timestamp with time zone,
	"last_changed_at" timestamp with time zone,
	"last_outcome" text,
	"last_missing_fields" text[],
	CONSTRAINT "competitors_externalId_unique" UNIQUE("external_id"),
	CONSTRAINT "competitors_reason" CHECK ("competitors"."next_poll_reason" in ('manual', 'first', 'retry', 'scheduled')),
	CONSTRAINT "competitors_presence" CHECK ("competitors"."presence" in ('unknown', 'listed', 'not_listed')),
	CONSTRAINT "competitors_outcome" CHECK ("competitors"."last_outcome" in ('ok', 'incomplete', 'not_found', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "listing_versions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "listing_versions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"competitor_id" bigint NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"content_hash" text NOT NULL,
	"price" text,
	"title" text,
	"tagline" text,
	"description" text,
	CONSTRAINT "listing_versions_content" UNIQUE("competitor_id","content_hash")
);
--> statement-breakpoint
CREATE TABLE "llm_state" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"last_call_at" timestamp with time zone,
	"call_token" uuid,
	"call_expires_at" timestamp with time zone,
	"blocked_until" timestamp with time zone,
	"failures_in_a_row" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	CONSTRAINT "llm_state_single_row" CHECK ("llm_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "llm_usage" (
	"day" date PRIMARY KEY NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "polls" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "polls_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"competitor_id" bigint NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"outcome" text NOT NULL,
	"version_id" bigint,
	"changed" boolean NOT NULL,
	"note" text,
	"error_code" text,
	"http_status" smallint,
	"duration_ms" integer NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "polls_outcome" CHECK ("polls"."outcome" in ('ok', 'incomplete', 'not_found', 'failed')),
	CONSTRAINT "polls_note" CHECK ("polls"."note" in ('first_snapshot', 'no_change', 'alternating', 'never_found', 'still_not_listed')),
	CONSTRAINT "polls_reason" CHECK ("polls"."reason" in ('manual', 'first', 'retry', 'scheduled'))
);
--> statement-breakpoint
ALTER TABLE "changes" ADD CONSTRAINT "changes_poll_id_polls_id_fk" FOREIGN KEY ("poll_id") REFERENCES "public"."polls"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "changes" ADD CONSTRAINT "changes_competitor_id_competitors_id_fk" FOREIGN KEY ("competitor_id") REFERENCES "public"."competitors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listing_versions" ADD CONSTRAINT "listing_versions_competitor_id_competitors_id_fk" FOREIGN KEY ("competitor_id") REFERENCES "public"."competitors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_competitor_id_competitors_id_fk" FOREIGN KEY ("competitor_id") REFERENCES "public"."competitors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "polls" ADD CONSTRAINT "polls_version_id_listing_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."listing_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "changes_waiting" ON "changes" USING btree ("priority","detected_at") WHERE "changes"."summary_status" = 'pending';--> statement-breakpoint
CREATE INDEX "changes_competitor" ON "changes" USING btree ("competitor_id","detected_at");--> statement-breakpoint
CREATE INDEX "competitors_due" ON "competitors" USING btree ("next_poll_reason","next_poll_at") WHERE "competitors"."removed_at" is null;--> statement-breakpoint
CREATE INDEX "polls_timeline" ON "polls" USING btree ("competitor_id","id");--> statement-breakpoint
CREATE INDEX "polls_timeline_changes" ON "polls" USING btree ("competitor_id","id") WHERE "polls"."changed";