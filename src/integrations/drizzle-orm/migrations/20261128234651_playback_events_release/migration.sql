CREATE TABLE `playback_events` (
	`id` text PRIMARY KEY,
	`profile_id` text NOT NULL,
	`media_file_id` text NOT NULL,
	`metadata_id` text NOT NULL,
	`session_id` text NOT NULL,
	`event_kind` text NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`duration` integer DEFAULT 0 NOT NULL,
	`is_automated` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_playback_events_profile_id_profiles_id_fk` FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_playback_events_media_file_id_media_files_id_fk` FOREIGN KEY (`media_file_id`) REFERENCES `media_files`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_playback_events_metadata_id_metadata_id_fk` FOREIGN KEY (`metadata_id`) REFERENCES `metadata`(`id`) ON DELETE CASCADE,
	CONSTRAINT "playback_events_values_check" CHECK("position" >= 0 AND "duration" >= 0),
	CONSTRAINT "playback_events_kind_check" CHECK("event_kind" in ('start', 'pause', 'resume', 'stop', 'complete'))
);
--> statement-breakpoint
CREATE INDEX `playback_events_profile_created_idx` ON `playback_events` (`profile_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `playback_events_metadata_created_idx` ON `playback_events` (`metadata_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `playback_events_media_file_idx` ON `playback_events` (`media_file_id`);--> statement-breakpoint
CREATE INDEX `playback_events_created_idx` ON `playback_events` (`created_at`);