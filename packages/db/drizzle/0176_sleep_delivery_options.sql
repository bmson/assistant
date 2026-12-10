ALTER TABLE "notification_prefs" ADD COLUMN "wind_down_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD COLUMN "short_night_enabled" boolean DEFAULT false NOT NULL;
