CREATE TABLE "weekly_signal_evidence" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"grant_revision" uuid NOT NULL,
	"observed_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"evidence" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "weekly_signal_evidence" ADD CONSTRAINT "weekly_signal_evidence_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "weekly_signal_evidence_owner_week_idx" ON "weekly_signal_evidence" USING btree ("agent_id","grant_revision","observed_at");--> statement-breakpoint
CREATE INDEX "weekly_signal_evidence_expiry_idx" ON "weekly_signal_evidence" USING btree ("expires_at");
