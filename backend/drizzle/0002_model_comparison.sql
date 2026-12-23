CREATE TABLE "llm_calls" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "llm_calls_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"finished_at" timestamp with time zone NOT NULL,
	"model" text NOT NULL,
	"result" text NOT NULL,
	"changes" smallint NOT NULL,
	"valid_texts" smallint NOT NULL,
	"duration_ms" integer NOT NULL,
	"input_tokens" integer,
	"output_tokens" integer,
	CONSTRAINT "llm_calls_result" CHECK ("llm_calls"."result" in ('answered', 'unusable', 'unavailable', 'unclear'))
);
--> statement-breakpoint
ALTER TABLE "changes" ADD COLUMN "feedback" text;--> statement-breakpoint
CREATE INDEX "llm_calls_model" ON "llm_calls" USING btree ("model");--> statement-breakpoint
ALTER TABLE "changes" ADD CONSTRAINT "changes_feedback" CHECK ("changes"."feedback" in ('good', 'bad'));