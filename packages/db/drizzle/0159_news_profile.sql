CREATE TABLE "news_profiles" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"places" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"feed_url" text,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"source_authority" text
);
--> statement-breakpoint
ALTER TABLE "news_profiles" ADD CONSTRAINT "news_profiles_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
