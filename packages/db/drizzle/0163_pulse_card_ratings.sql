CREATE TABLE "pulse_card_ratings" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"moment_id" uuid NOT NULL,
	"card_id" text NOT NULL,
	"delivered_at" timestamp with time zone NOT NULL,
	"verdict" text,
	"revision" integer DEFAULT 0 NOT NULL,
	"operation_id" uuid,
	"rated_at" timestamp with time zone,
	CONSTRAINT "pulse_card_ratings_moment_id_unique" UNIQUE("moment_id"),
	CONSTRAINT "pulse_card_ratings_verdict_check" CHECK ((
        ("pulse_card_ratings"."verdict" IS NULL AND "pulse_card_ratings"."revision" = 0 AND "pulse_card_ratings"."operation_id" IS NULL AND "pulse_card_ratings"."rated_at" IS NULL)
        OR ("pulse_card_ratings"."verdict" IS NOT NULL AND "pulse_card_ratings"."verdict" IN ('useful','not_useful') AND
            "pulse_card_ratings"."revision" > 0 AND "pulse_card_ratings"."operation_id" IS NOT NULL AND "pulse_card_ratings"."rated_at" IS NOT NULL)
      ))
);
--> statement-breakpoint
ALTER TABLE "pulse_card_ratings" ADD CONSTRAINT "pulse_card_ratings_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse_card_ratings" ADD CONSTRAINT "pulse_card_ratings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse_card_ratings" ADD CONSTRAINT "pulse_card_ratings_moment_id_proactive_moments_id_fk" FOREIGN KEY ("moment_id") REFERENCES "public"."proactive_moments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pulse_card_ratings_owner_delivery_idx" ON "pulse_card_ratings" USING btree ("agent_id","delivered_at");
