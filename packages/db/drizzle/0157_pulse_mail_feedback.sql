CREATE TABLE "pulse_mail_feedback" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"agent_id" uuid NOT NULL,
	"card_id" text NOT NULL,
	"reason" text NOT NULL,
	"operation_id" uuid NOT NULL,
	"saved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pulse_mail_feedback_reason_check" CHECK ("pulse_mail_feedback"."reason" IN ('already_knew', 'wrong_or_outdated', 'not_relevant'))
);
--> statement-breakpoint
ALTER TABLE "pulse_mail_feedback" ADD CONSTRAINT "pulse_mail_feedback_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pulse_mail_feedback" ADD CONSTRAINT "pulse_mail_feedback_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pulse_mail_feedback_agent_idx" ON "pulse_mail_feedback" USING btree ("agent_id");
