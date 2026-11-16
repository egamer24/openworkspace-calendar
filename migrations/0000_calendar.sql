CREATE TABLE `calendar_booking_handles` (
	`user_id` text PRIMARY KEY NOT NULL,
	`handle` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_booking_handles_handle_unique` ON `calendar_booking_handles` (`handle`);--> statement-breakpoint
CREATE TABLE `calendar_booking_types` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`location` text DEFAULT '' NOT NULL,
	`duration_minutes` integer NOT NULL,
	`time_zone` text NOT NULL,
	`weekly_hours` text DEFAULT '[]' NOT NULL,
	`date_overrides` text DEFAULT '[]' NOT NULL,
	`buffer_before_minutes` integer DEFAULT 0 NOT NULL,
	`buffer_after_minutes` integer DEFAULT 0 NOT NULL,
	`minimum_notice_minutes` integer DEFAULT 0 NOT NULL,
	`max_days_ahead` integer DEFAULT 60 NOT NULL,
	`slot_interval_minutes` integer NOT NULL,
	`daily_cap` integer,
	`collect_notes` integer DEFAULT true NOT NULL,
	`calendar_id` text,
	`enabled` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`calendar_id`) REFERENCES `calendar_calendars`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_booking_types_slug_unique` ON `calendar_booking_types` (`user_id`,`slug`);--> statement-breakpoint
CREATE TABLE `calendar_bookings` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`booking_type_id` text NOT NULL,
	`event_id` text NOT NULL,
	`guest_name` text NOT NULL,
	`guest_email` text NOT NULL,
	`guest_time_zone` text NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`manage_token_hash` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`booking_type_id`) REFERENCES `calendar_booking_types`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `calendar_events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_bookings_event_id_unique` ON `calendar_bookings` (`event_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_bookings_manage_token_hash_unique` ON `calendar_bookings` (`manage_token_hash`);--> statement-breakpoint
CREATE INDEX `calendar_bookings_user_start_idx` ON `calendar_bookings` (`user_id`,`starts_at`);--> statement-breakpoint
CREATE INDEX `calendar_bookings_type_start_idx` ON `calendar_bookings` (`booking_type_id`,`starts_at`);--> statement-breakpoint
CREATE TABLE `calendar_calendars` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`visible` integer DEFAULT true NOT NULL,
	`feed_token_hash` text,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_calendars_feed_token_hash_unique` ON `calendar_calendars` (`feed_token_hash`);--> statement-breakpoint
CREATE INDEX `calendar_calendars_user_idx` ON `calendar_calendars` (`user_id`);--> statement-breakpoint
CREATE TABLE `calendar_events` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`calendar_id` text NOT NULL,
	`uid` text NOT NULL,
	`recurrence_id` integer,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`location` text DEFAULT '' NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	`time_zone` text NOT NULL,
	`all_day` integer DEFAULT false NOT NULL,
	`status` text DEFAULT 'confirmed' NOT NULL,
	`transparency` text DEFAULT 'busy' NOT NULL,
	`sequence` integer DEFAULT 0 NOT NULL,
	`rrule` text,
	`exdates` text DEFAULT '[]' NOT NULL,
	`reminders` text DEFAULT '[]' NOT NULL,
	`organizer` text,
	`attendees` text DEFAULT '[]' NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`calendar_id`) REFERENCES `calendar_calendars`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_events_master_uid_unique` ON `calendar_events` (`user_id`,`uid`) WHERE "calendar_events"."recurrence_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_events_override_unique` ON `calendar_events` (`user_id`,`uid`,`recurrence_id`);--> statement-breakpoint
CREATE INDEX `calendar_events_user_start_idx` ON `calendar_events` (`user_id`,`starts_at`);--> statement-breakpoint
CREATE INDEX `calendar_events_calendar_idx` ON `calendar_events` (`calendar_id`);