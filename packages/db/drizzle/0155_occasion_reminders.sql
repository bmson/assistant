ALTER TABLE "occasions" ADD COLUMN "shipping_lead_days" smallint;--> statement-breakpoint
ALTER TABLE "occasions" ADD COLUMN "ship_reminder_occurrence" text;--> statement-breakpoint
ALTER TABLE "occasions" ADD COLUMN "wish_reminder_occurrence" text;--> statement-breakpoint
ALTER TABLE "occasions" ADD CONSTRAINT "occasions_shipping_lead_check" CHECK ("occasions"."shipping_lead_days" BETWEEN 1 AND 60);
