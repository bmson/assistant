CREATE TABLE "weekly_care_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"revision" uuid NOT NULL,
	"record" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "weekly_care_plans" ADD CONSTRAINT "weekly_care_plans_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "weekly_care_plans_agent_idx" ON "weekly_care_plans" USING btree ("agent_id");
