CREATE TABLE "google_household_attribution" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"settings" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "google_household_attribution" ADD CONSTRAINT "google_household_attribution_agent_id_google_calendar_connections_agent_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."google_calendar_connections"("agent_id") ON DELETE cascade ON UPDATE no action;
