CREATE TABLE "commitment_digest_mentions" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"moment_key" text NOT NULL,
	"message_id" text NOT NULL,
	"delivered_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "commitment_digest_mentions" ADD CONSTRAINT "commitment_digest_mentions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "commitment_digest_mentions_owner_key_idx" ON "commitment_digest_mentions" USING btree ("agent_id","moment_key");
