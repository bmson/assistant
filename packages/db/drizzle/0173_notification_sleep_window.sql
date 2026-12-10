ALTER TABLE "notification_prefs" ADD COLUMN "sleep_start_min" integer;--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD COLUMN "sleep_end_min" integer;--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_sleep_window" CHECK ((sleep_start_min is null and sleep_end_min is null)
          or (sleep_start_min is not null and sleep_end_min is not null
            and sleep_start_min between 1 and 1439 and sleep_end_min between 0 and 1438
            and sleep_start_min > sleep_end_min));
