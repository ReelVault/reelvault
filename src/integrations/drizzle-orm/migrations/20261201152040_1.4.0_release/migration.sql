CREATE TABLE `download_pins` (
	`download_id` text PRIMARY KEY,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_download_pins_download_id_downloads_id_fk` FOREIGN KEY (`download_id`) REFERENCES `downloads`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `library_delete_operations` (
	`id` text PRIMARY KEY,
	`library_id` text NOT NULL UNIQUE,
	`cursor` text,
	`state` text DEFAULT 'deleting' NOT NULL,
	`candidate_metadata_ids` text NOT NULL,
	`processed_pages` integer DEFAULT 0 NOT NULL,
	`processed_media_files` integer DEFAULT 0 NOT NULL,
	`pending_cleanup` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_library_delete_operations_library_id_libraries_id_fk` FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `media_chapters` (
	`id` text PRIMARY KEY,
	`media_file_id` text NOT NULL,
	`title` text,
	`start_seconds` real NOT NULL,
	`end_seconds` real NOT NULL,
	`chapter_index` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_media_chapters_media_file_id_media_files_id_fk` FOREIGN KEY (`media_file_id`) REFERENCES `media_files`(`id`) ON DELETE CASCADE,
	CONSTRAINT "media_chapters_range_check" CHECK("start_seconds" >= 0 AND "end_seconds" >= "start_seconds"),
	CONSTRAINT "media_chapters_index_check" CHECK("chapter_index" >= 0)
);
--> statement-breakpoint
CREATE TABLE `catalog_metadata_stats` (
	`id` integer PRIMARY KEY,
	`total_count` integer DEFAULT 0 NOT NULL,
	`movies_count` integer DEFAULT 0 NOT NULL,
	`tv_shows_count` integer DEFAULT 0 NOT NULL,
	`low_confidence_count` integer DEFAULT 0 NOT NULL,
	`missing_translation_count` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE `plugin_grants` (
	`plugin_id` text PRIMARY KEY,
	`capabilities` text NOT NULL,
	`permissions_hash` text NOT NULL,
	`approved_at` integer NOT NULL,
	`approved_by` text NOT NULL,
	`legacy` integer DEFAULT false NOT NULL,
	`revoked_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `scan_blocked_paths` (
	`library_id` text NOT NULL,
	`path` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `scan_blocked_paths_pk` PRIMARY KEY(`library_id`, `path`),
	CONSTRAINT `fk_scan_blocked_paths_library_id_libraries_id_fk` FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `users` ADD `sessionLifetimeSeconds` integer;--> statement-breakpoint
ALTER TABLE `users` ADD `sessionIdleSeconds` integer;--> statement-breakpoint
ALTER TABLE `libraries` ADD `trickplay_storage_mode` text;--> statement-breakpoint
ALTER TABLE `libraries` ADD `trickplay_auto_on_refresh` integer;--> statement-breakpoint
ALTER TABLE `libraries` ADD `subtitle_storage_mode` text;--> statement-breakpoint
ALTER TABLE `libraries` ADD `downloads_policy` text;--> statement-breakpoint
ALTER TABLE `libraries` ADD `metadata_refresh_policy` text;--> statement-breakpoint
ALTER TABLE `libraries` ADD `recognition_strategy` text;--> statement-breakpoint
ALTER TABLE `libraries` ADD `artwork_policy` text;--> statement-breakpoint
ALTER TABLE `libraries` ADD `scan_ignore_patterns` text;--> statement-breakpoint
ALTER TABLE `libraries` ADD `scan_max_depth` integer;--> statement-breakpoint
ALTER TABLE `libraries` ADD `nfo_lookup_depth` integer;--> statement-breakpoint
ALTER TABLE `libraries` ADD `nfo_case_insensitive` integer;--> statement-breakpoint
ALTER TABLE `libraries` ADD `scan_timeout_minutes` integer;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `trickplay_storage_mode` text;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `trickplay_auto_on_refresh` integer;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `subtitle_storage_mode` text;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `downloads_policy` text;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `metadata_refresh_policy` text;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `recognition_strategy` text;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `artwork_policy` text;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `scan_ignore_patterns` text;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `scan_max_depth` integer;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `nfo_lookup_depth` integer;--> statement-breakpoint
ALTER TABLE `library_paths` ADD `nfo_case_insensitive` integer;--> statement-breakpoint
ALTER TABLE `media_file_audio_streams` ADD `is_visual_impaired` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `media_file_video_streams` ADD `color_range` text;--> statement-breakpoint
ALTER TABLE `metadata` ADD `content_rating` text;--> statement-breakpoint
ALTER TABLE `metadata` ADD `has_poster` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `metadata` ADD `rating_value` real;--> statement-breakpoint
ALTER TABLE `profiles` ADD `kids` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `profiles` ADD `rating_ceiling` text;--> statement-breakpoint
ALTER TABLE `profiles` ADD `block_playback` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `profiles` ADD `block_profile_creation` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `scan_findings` ADD `source` text DEFAULT 'scan' NOT NULL;--> statement-breakpoint
ALTER TABLE `scan_findings` ADD `media_file_id` text REFERENCES media_files(id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE `scan_findings` ADD `detail` text;--> statement-breakpoint
ALTER TABLE `subtitles` ADD `machine_translated` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `subtitles` ADD `foreign_parts_only` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `subtitles` ADD `fps` real;--> statement-breakpoint
ALTER TABLE `user_ratings` ADD `rating_value` real;--> statement-breakpoint
ALTER TABLE `watched_history` ADD `is_manual` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `worker_operations` ADD `scan_phase` text;--> statement-breakpoint
ALTER TABLE `worker_operations` ADD `total_files` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `worker_operations` ADD `analyzed_files` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `worker_operations` ADD `changed_files` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `worker_operations` ADD `skipped_files` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `worker_operations` ADD `failed_files` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_libraries` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`metadata_storage_mode` text DEFAULT 'database' NOT NULL,
	`sidecar_flavor` text DEFAULT 'reelvault' NOT NULL,
	`trickplay_storage_mode` text,
	`trickplay_auto_on_refresh` integer,
	`subtitle_storage_mode` text,
	`downloads_policy` text,
	`metadata_refresh_policy` text,
	`recognition_strategy` text,
	`artwork_policy` text,
	`scan_ignore_patterns` text,
	`scan_max_depth` integer,
	`nfo_lookup_depth` integer,
	`nfo_case_insensitive` integer,
	`metadata_language` text,
	`scan_timeout_minutes` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "libraries_type_check" CHECK("type" IN ('movies', 'tv_shows', 'local_videos')),
	CONSTRAINT "libraries_metadata_storage_mode_check" CHECK("metadata_storage_mode" IN ('database', 'sidecar', 'database_and_sidecar')),
	CONSTRAINT "libraries_sidecar_flavor_check" CHECK("sidecar_flavor" IN ('reelvault', 'kodi')),
	CONSTRAINT "libraries_trickplay_storage_mode_check" CHECK("trickplay_storage_mode" IS NULL OR "trickplay_storage_mode" IN ('global', 'sidecar')),
	CONSTRAINT "libraries_subtitle_storage_mode_check" CHECK("subtitle_storage_mode" IS NULL OR "subtitle_storage_mode" IN ('global', 'sidecar')),
	CONSTRAINT "libraries_downloads_policy_check" CHECK("downloads_policy" IS NULL OR "downloads_policy" IN ('inherit', 'enabled', 'disabled')),
	CONSTRAINT "libraries_metadata_refresh_policy_check" CHECK("metadata_refresh_policy" IS NULL OR "metadata_refresh_policy" IN ('inherit', 'auto', 'manual', 'never')),
	CONSTRAINT "libraries_recognition_strategy_check" CHECK("recognition_strategy" IS NULL OR "recognition_strategy" IN ('inherit', 'auto', 'movies_first', 'series_first', 'name_only')),
	CONSTRAINT "libraries_artwork_policy_check" CHECK("artwork_policy" IS NULL OR "artwork_policy" IN ('inherit', 'download', 'local_only', 'none')),
	CONSTRAINT "libraries_scan_max_depth_check" CHECK("scan_max_depth" IS NULL OR ("scan_max_depth" >= 1 AND "scan_max_depth" <= 64)),
	CONSTRAINT "libraries_nfo_lookup_depth_check" CHECK("nfo_lookup_depth" IS NULL OR ("nfo_lookup_depth" >= 1 AND "nfo_lookup_depth" <= 10)),
	CONSTRAINT "libraries_scan_timeout_minutes_check" CHECK("scan_timeout_minutes" IS NULL OR ("scan_timeout_minutes" >= 0 AND "scan_timeout_minutes" <= 1440))
);
--> statement-breakpoint
INSERT INTO `__new_libraries`(`id`, `name`, `type`, `metadata_storage_mode`, `sidecar_flavor`, `metadata_language`, `created_at`, `updated_at`) SELECT `id`, `name`, `type`, `metadata_storage_mode`, `sidecar_flavor`, `metadata_language`, `created_at`, `updated_at` FROM `libraries`;--> statement-breakpoint
DROP TABLE `libraries`;--> statement-breakpoint
ALTER TABLE `__new_libraries` RENAME TO `libraries`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_library_paths` (
	`id` text PRIMARY KEY,
	`library_id` text NOT NULL,
	`stable_key` text NOT NULL,
	`path` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`metadata_storage_mode` text,
	`trickplay_storage_mode` text,
	`trickplay_auto_on_refresh` integer,
	`subtitle_storage_mode` text,
	`downloads_policy` text,
	`metadata_refresh_policy` text,
	`recognition_strategy` text,
	`artwork_policy` text,
	`scan_ignore_patterns` text,
	`scan_max_depth` integer,
	`nfo_lookup_depth` integer,
	`nfo_case_insensitive` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_library_paths_library_id_libraries_id_fk` FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON DELETE CASCADE,
	CONSTRAINT "library_paths_metadata_storage_mode_check" CHECK("metadata_storage_mode" IS NULL OR "metadata_storage_mode" IN ('database', 'sidecar', 'database_and_sidecar')),
	CONSTRAINT "library_paths_trickplay_storage_mode_check" CHECK("trickplay_storage_mode" IS NULL OR "trickplay_storage_mode" IN ('global', 'sidecar')),
	CONSTRAINT "library_paths_subtitle_storage_mode_check" CHECK("subtitle_storage_mode" IS NULL OR "subtitle_storage_mode" IN ('global', 'sidecar')),
	CONSTRAINT "library_paths_downloads_policy_check" CHECK("downloads_policy" IS NULL OR "downloads_policy" IN ('inherit', 'enabled', 'disabled')),
	CONSTRAINT "library_paths_metadata_refresh_policy_check" CHECK("metadata_refresh_policy" IS NULL OR "metadata_refresh_policy" IN ('inherit', 'auto', 'manual', 'never')),
	CONSTRAINT "library_paths_recognition_strategy_check" CHECK("recognition_strategy" IS NULL OR "recognition_strategy" IN ('inherit', 'auto', 'movies_first', 'series_first', 'name_only')),
	CONSTRAINT "library_paths_artwork_policy_check" CHECK("artwork_policy" IS NULL OR "artwork_policy" IN ('inherit', 'download', 'local_only', 'none')),
	CONSTRAINT "library_paths_scan_max_depth_check" CHECK("scan_max_depth" IS NULL OR ("scan_max_depth" >= 1 AND "scan_max_depth" <= 64)),
	CONSTRAINT "library_paths_nfo_lookup_depth_check" CHECK("nfo_lookup_depth" IS NULL OR ("nfo_lookup_depth" >= 1 AND "nfo_lookup_depth" <= 10))
);
--> statement-breakpoint
INSERT INTO `__new_library_paths`(`id`, `library_id`, `stable_key`, `path`, `is_active`, `metadata_storage_mode`, `created_at`, `updated_at`) SELECT `id`, `library_id`, `stable_key`, `path`, `is_active`, `metadata_storage_mode`, `created_at`, `updated_at` FROM `library_paths`;--> statement-breakpoint
DROP TABLE `library_paths`;--> statement-breakpoint
ALTER TABLE `__new_library_paths` RENAME TO `library_paths`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_profiles` (
	`id` text PRIMARY KEY,
	`userId` text NOT NULL,
	`name` text NOT NULL,
	`avatar_url` text,
	`pin` text,
	`kids` integer DEFAULT false NOT NULL,
	`rating_ceiling` text,
	`block_playback` integer DEFAULT false NOT NULL,
	`block_profile_creation` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_profiles_userId_users_id_fk` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE,
	CONSTRAINT "profiles_rating_ceiling_check" CHECK("rating_ceiling" IS NULL OR "rating_ceiling" IN ('G', 'PG', 'PG-13', 'R', 'NC-17', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA', 'unrestricted'))
);
--> statement-breakpoint
INSERT INTO `__new_profiles`(`id`, `userId`, `name`, `avatar_url`, `pin`, `created_at`, `updated_at`) SELECT `id`, `userId`, `name`, `avatar_url`, `pin`, `created_at`, `updated_at` FROM `profiles`;--> statement-breakpoint
DROP TABLE `profiles`;--> statement-breakpoint
ALTER TABLE `__new_profiles` RENAME TO `profiles`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_scan_findings` (
	`library_id` text NOT NULL,
	`file_path` text NOT NULL,
	`file_name` text NOT NULL,
	`source` text DEFAULT 'scan' NOT NULL,
	`reason` text NOT NULL,
	`media_file_id` text,
	`detail` text,
	`ignored_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `scan_findings_pk` PRIMARY KEY(`library_id`, `file_path`, `source`),
	CONSTRAINT `fk_scan_findings_library_id_libraries_id_fk` FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_scan_findings_media_file_id_media_files_id_fk` FOREIGN KEY (`media_file_id`) REFERENCES `media_files`(`id`) ON DELETE CASCADE,
	CONSTRAINT "scan_findings_source_check" CHECK("source" IN ('scan', 'audit', 'decode')),
	CONSTRAINT "scan_findings_reason_check" CHECK("reason" IN ('recognition_failed', 'type_mismatch', 'no_metadata_match', 'probe_failed', 'suspect_match', 'decode_errors'))
);
--> statement-breakpoint
INSERT INTO `__new_scan_findings`(`library_id`, `file_path`, `file_name`, `reason`, `ignored_at`, `created_at`, `updated_at`) SELECT `library_id`, `file_path`, `file_name`, `reason`, `ignored_at`, `created_at`, `updated_at` FROM `scan_findings`;--> statement-breakpoint
DROP TABLE `scan_findings`;--> statement-breakpoint
ALTER TABLE `__new_scan_findings` RENAME TO `scan_findings`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
DROP INDEX IF EXISTS `media_files_created_at_idx`;--> statement-breakpoint
DROP INDEX IF EXISTS `media_files_file_name_idx`;--> statement-breakpoint
DROP INDEX IF EXISTS `metadata_type_created_idx`;--> statement-breakpoint
DROP INDEX IF EXISTS `metadata_type_title_idx`;--> statement-breakpoint
DROP INDEX IF EXISTS `subtitles_media_file_idx`;--> statement-breakpoint
DROP INDEX IF EXISTS `worker_jobs_created_at_idx`;--> statement-breakpoint
DROP INDEX IF EXISTS `people_name_idx`;--> statement-breakpoint
CREATE UNIQUE INDEX `libraries_unique` ON `libraries` (`name`,`type`);--> statement-breakpoint
CREATE UNIQUE INDEX `library_paths_unique` ON `library_paths` (`path`);--> statement-breakpoint
CREATE INDEX `library_paths_library_idx` ON `library_paths` (`library_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `library_paths_stable_key_idx` ON `library_paths` (`stable_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `profiles_unique` ON `profiles` (`name`,`userId`);--> statement-breakpoint
CREATE INDEX `profiles_user_idx` ON `profiles` (`userId`);--> statement-breakpoint
CREATE INDEX `scan_findings_media_file_idx` ON `scan_findings` (`media_file_id`);--> statement-breakpoint
CREATE INDEX `scan_findings_source_idx` ON `scan_findings` (`source`,`ignored_at`);--> statement-breakpoint
CREATE INDEX `library_delete_operations_state_updated_idx` ON `library_delete_operations` (`state`,`updated_at`);--> statement-breakpoint
CREATE INDEX `media_chapters_media_file_start_idx` ON `media_chapters` (`media_file_id`,`start_seconds`);--> statement-breakpoint
CREATE INDEX `media_chapters_media_file_index_idx` ON `media_chapters` (`media_file_id`,`chapter_index`);--> statement-breakpoint
CREATE INDEX `media_file_audio_streams_codec_file_idx` ON `media_file_audio_streams` (`codec_name`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `media_file_audio_streams_language_file_idx` ON `media_file_audio_streams` (`language`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `media_file_video_streams_codec_file_idx` ON `media_file_video_streams` (`codec_name`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `media_file_video_streams_height_file_idx` ON `media_file_video_streams` (`height`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `media_file_video_streams_color_transfer_file_idx` ON `media_file_video_streams` (`color_transfer`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `media_files_metadata_duration_id_idx` ON `media_files` (`metadata_id`,`duration`,`id`);--> statement-breakpoint
CREATE INDEX `media_files_metadata_library_id_idx` ON `media_files` (`metadata_id`,`library_id`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_has_poster_type_title_id_idx` ON `metadata` (`has_poster`,`type`,`title`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_rating_value_id_idx` ON `metadata` (`rating_value`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_type_release_date_title_id_idx` ON `metadata` (`type`,`release_date`,`title`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_release_date_title_id_idx` ON `metadata` (`release_date`,`title`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_type_latest_media_title_id_idx` ON `metadata` (`type`,`latest_media_created_at`,`title`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_latest_media_title_id_idx` ON `metadata` (`latest_media_created_at`,`title`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_crew_job_person_metadata_idx` ON `metadata_crew` (`job`,`person_id`,`metadata_id`);--> statement-breakpoint
CREATE INDEX `movies_created_id_idx` ON `movies` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `playback_events_profile_created_idx` ON `playback_events` (`profile_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `playback_events_metadata_created_idx` ON `playback_events` (`metadata_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `playback_events_media_file_idx` ON `playback_events` (`media_file_id`);--> statement-breakpoint
CREATE INDEX `playback_events_created_idx` ON `playback_events` (`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `playback_events_session_terminal_uidx` ON `playback_events` (`session_id`) WHERE "playback_events"."event_kind" in ('stop', 'complete');--> statement-breakpoint
CREATE INDEX `playback_progress_profile_completed_media_idx` ON `playback_progress` (`profile_id`,`completed`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `scan_blocked_paths_library_path_idx` ON `scan_blocked_paths` (`library_id`,`path`);--> statement-breakpoint
CREATE INDEX `subtitles_language_media_file_idx` ON `subtitles` (`language`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `user_ratings_metadata_profile_rating_idx` ON `user_ratings` (`metadata_id`,`profile_id`,`rating`);--> statement-breakpoint
CREATE UNIQUE INDEX `history_profile_media_day_manual_uidx` ON `watched_history` (`profile_id`,`media_file_id`,date("watched_at", 'unixepoch')) WHERE "watched_history"."is_manual" = 1 AND "watched_history"."media_file_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `worker_jobs_created_at_id_idx` ON `worker_jobs` (`created_at`,`id`);