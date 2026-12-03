CREATE TABLE "calendar_change_digests" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"authority" jsonb NOT NULL,
	"state" jsonb NOT NULL,
	"observed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calendar_change_digests" ADD CONSTRAINT "calendar_change_digests_agent_id_google_calendar_connections_agent_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."google_calendar_connections"("agent_id") ON DELETE cascade ON UPDATE no action;
