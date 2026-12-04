CREATE TABLE "leave_trips" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid NOT NULL,
	"record" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "leave_trips" ADD CONSTRAINT "leave_trips_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
