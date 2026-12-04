CREATE TABLE `playlist_items` (
	`id` text PRIMARY KEY,
	`playlist_id` text NOT NULL,
	`metadata_id` text NOT NULL,
	`position` integer NOT NULL,
	`added_at` integer NOT NULL,
	CONSTRAINT `fk_playlist_items_playlist_id_playlists_id_fk` FOREIGN KEY (`playlist_id`) REFERENCES `playlists`(`id`) ON DELETE CASCADE,
	CONSTRAINT "playlist_items_position_check" CHECK("position" >= 0)
);
--> statement-breakpoint
CREATE TABLE `playlists` (
	`id` text PRIMARY KEY,
	`profile_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_playlists_profile_id_profiles_id_fk` FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `push_devices` (
	`id` text PRIMARY KEY,
	`user_id` text NOT NULL,
	`profile_id` text,
	`platform` text NOT NULL,
	`token` text NOT NULL,
	`app_version` text,
	`device_name` text,
	`failure_count` integer DEFAULT 0 NOT NULL,
	`last_failure_at` integer,
	`last_seen_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_push_devices_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_push_devices_profile_id_profiles_id_fk` FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON DELETE SET NULL
);
--> statement-breakpoint
ALTER TABLE `libraries` ADD `sort_order` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `update_history` ADD `components` text;--> statement-breakpoint
CREATE UNIQUE INDEX `playlist_items_playlist_position_unique` ON `playlist_items` (`playlist_id`,`position`);--> statement-breakpoint
CREATE INDEX `playlists_profile_created_idx` ON `playlists` (`profile_id`,`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `push_devices_token_unique` ON `push_devices` (`token`);--> statement-breakpoint
CREATE INDEX `push_devices_user_idx` ON `push_devices` (`user_id`);--> statement-breakpoint
CREATE INDEX `push_devices_profile_idx` ON `push_devices` (`profile_id`);