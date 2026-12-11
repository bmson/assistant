CREATE TABLE "school_rhythms" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"revision" uuid NOT NULL,
	"record" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "school_rhythms" ADD CONSTRAINT "school_rhythms_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "school_rhythms_agent_idx" ON "school_rhythms" USING btree ("agent_id");
