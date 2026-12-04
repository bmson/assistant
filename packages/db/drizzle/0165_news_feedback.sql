CREATE TABLE "news_feedback" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"rules" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "news_feedback" ADD CONSTRAINT "news_feedback_agent_id_news_profiles_agent_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."news_profiles"("agent_id") ON DELETE cascade ON UPDATE no action;
