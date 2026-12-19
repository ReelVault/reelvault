CREATE TABLE `notification_deliveries` (
	`id` text PRIMARY KEY,
	`notification_id` text NOT NULL,
	`channel` text NOT NULL,
	`target` text NOT NULL,
	`payload` text,
	`attempt` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`last_error_code` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_notification_deliveries_notification_id_notifications_id_fk` FOREIGN KEY (`notification_id`) REFERENCES `notifications`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `metadata` ADD `title_key` text;--> statement-breakpoint
ALTER TABLE `metadata` ADD `sort_title_key` text;--> statement-breakpoint
ALTER TABLE `metadata` ADD `folder_path` text;--> statement-breakpoint
ALTER TABLE `push_devices` ADD `session_id` text REFERENCES session(id) ON DELETE CASCADE;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_people` (
	`id` text PRIMARY KEY,
	`stable_key` text NOT NULL,
	`image_id` text,
	`name` text NOT NULL,
	`biography` text,
	`gender` text,
	`birthday` text,
	`known_credits` integer,
	`popularity` real DEFAULT 0 NOT NULL,
	`provider_name` text,
	`provider_external_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_people_image_id_images_id_fk` FOREIGN KEY (`image_id`) REFERENCES `images`(`id`) ON DELETE SET NULL,
	CONSTRAINT "people_gender_check" CHECK("gender" IS NULL OR "gender" IN ('male', 'female', 'other')),
	CONSTRAINT "people_numeric_values_check" CHECK(("known_credits" IS NULL OR "known_credits" >= 0)
					AND "popularity" >= 0),
	CONSTRAINT "people_provider_check" CHECK(("provider_name" IS NULL AND "provider_external_id" IS NULL)
					OR ("provider_name" IS NOT NULL AND "provider_external_id" IS NOT NULL))
);
--> statement-breakpoint
INSERT INTO `__new_people`(`id`, `stable_key`, `image_id`, `name`, `biography`, `gender`, `birthday`, `known_credits`, `popularity`, `created_at`, `updated_at`) SELECT `id`, `stable_key`, `image_id`, `name`, `biography`, `gender`, `birthday`, `known_credits`, `popularity`, `created_at`, `updated_at` FROM `people`;--> statement-breakpoint
DROP TABLE `people`;--> statement-breakpoint
ALTER TABLE `__new_people` RENAME TO `people`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_playlists` (
	`id` text PRIMARY KEY,
	`profile_id` text NOT NULL,
	`kind` text DEFAULT 'custom' NOT NULL,
	`name` text,
	`description` text,
	`auto_remove_watched` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_playlists_profile_id_profiles_id_fk` FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO `__new_playlists`(`id`, `profile_id`, `name`, `description`, `created_at`, `updated_at`) SELECT `id`, `profile_id`, `name`, `description`, `created_at`, `updated_at` FROM `playlists`;--> statement-breakpoint
DROP TABLE `playlists`;--> statement-breakpoint
ALTER TABLE `__new_playlists` RENAME TO `playlists`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_media_files` (
	`id` text PRIMARY KEY,
	`library_id` text NOT NULL,
	`metadata_id` text NOT NULL,
	`movie_id` text,
	`episode_id` text,
	`file_path` text NOT NULL,
	`file_name` text NOT NULL,
	`format_name` text,
	`duration` integer,
	`file_size` integer,
	`source_mtime_ms` integer,
	`bit_rate` integer,
	`default_video_height` integer DEFAULT 0 NOT NULL,
	`source` text,
	`edition` text,
	`quality_tag` text,
	`is_default` integer DEFAULT false NOT NULL,
	`is_enabled` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `fk_media_files_library_id_libraries_id_fk` FOREIGN KEY (`library_id`) REFERENCES `libraries`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_media_files_metadata_id_metadata_id_fk` FOREIGN KEY (`metadata_id`) REFERENCES `metadata`(`id`),
	CONSTRAINT `fk_media_files_movie_id_movies_id_fk` FOREIGN KEY (`movie_id`) REFERENCES `movies`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_media_files_episode_id_episodes_id_fk` FOREIGN KEY (`episode_id`) REFERENCES `episodes`(`id`) ON DELETE CASCADE,
	CONSTRAINT "media_files_single_target_check" CHECK(("movie_id" IS NULL) <> ("episode_id" IS NULL)),
	CONSTRAINT "media_files_numeric_values_check" CHECK(("duration" IS NULL OR "duration" >= 0)
					AND ("file_size" IS NULL OR "file_size" >= 0)
					AND ("source_mtime_ms" IS NULL OR "source_mtime_ms" >= 0)
					AND ("bit_rate" IS NULL OR "bit_rate" >= 0)
					AND "default_video_height" >= 0)
);
--> statement-breakpoint
INSERT INTO `__new_media_files`(`id`, `library_id`, `metadata_id`, `movie_id`, `episode_id`, `file_path`, `file_name`, `format_name`, `duration`, `file_size`, `source_mtime_ms`, `bit_rate`, `source`, `edition`, `quality_tag`, `is_default`, `is_enabled`, `created_at`, `updated_at`) SELECT `id`, `library_id`, `metadata_id`, `movie_id`, `episode_id`, `file_path`, `file_name`, `format_name`, `duration`, `file_size`, `source_mtime_ms`, `bit_rate`, `source`, `edition`, `quality_tag`, `is_default`, `is_enabled`, `created_at`, `updated_at` FROM `media_files`;--> statement-breakpoint
DROP TABLE `media_files`;--> statement-breakpoint
ALTER TABLE `__new_media_files` RENAME TO `media_files`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
UPDATE `metadata` SET `folder_path` = (SELECT min(`library_paths`.`path`) FROM `media_files` INNER JOIN `library_paths` ON `library_paths`.`library_id` = `media_files`.`library_id` WHERE `media_files`.`metadata_id` = `metadata`.`id`);--> statement-breakpoint
DROP INDEX IF EXISTS `people_popularity_idx`;--> statement-breakpoint
DROP INDEX `person_providers_provider_idx`;--> statement-breakpoint
DROP INDEX `downloads_profile_status_idx`;--> statement-breakpoint
DROP INDEX `metadata_type_sort_title_nocase_id_idx`;--> statement-breakpoint
DROP INDEX `metadata_title_key_id_latest_media_idx`;--> statement-breakpoint
DROP INDEX `metadata_sort_title_nocase_id_idx`;--> statement-breakpoint
DROP INDEX `metadata_type_title_id_latest_media_idx`;--> statement-breakpoint
DROP INDEX `metadata_has_poster_type_title_id_idx`;--> statement-breakpoint
DROP INDEX `metadata_has_poster_title_id_idx`;--> statement-breakpoint
DROP INDEX `metadata_status_title_id_idx`;--> statement-breakpoint
DROP INDEX `metadata_origin_country_title_id_idx`;--> statement-breakpoint
CREATE INDEX `people_name_id_idx` ON `people` (`name`,`id`);--> statement-breakpoint
CREATE INDEX `people_created_id_idx` ON `people` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `people_updated_id_idx` ON `people` (`updated_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `people_stable_key_idx` ON `people` (`stable_key`);--> statement-breakpoint
CREATE INDEX `people_image_idx` ON `people` (`image_id`);--> statement-breakpoint
CREATE INDEX `playlists_profile_created_idx` ON `playlists` (`profile_id`,`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `playlists_profile_default_unique` ON `playlists` (`profile_id`) WHERE "playlists"."kind" = 'watchlist';--> statement-breakpoint
CREATE UNIQUE INDEX `media_files_path_unlinked_unique` ON `media_files` (`file_path`) WHERE "media_files"."episode_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `media_files_path_episode_unique` ON `media_files` (`file_path`,`episode_id`) WHERE "media_files"."episode_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `media_files_file_path_idx` ON `media_files` (`file_path`);--> statement-breakpoint
CREATE UNIQUE INDEX `media_files_movie_default_unique` ON `media_files` (`movie_id`) WHERE "media_files"."movie_id" IS NOT NULL AND "media_files"."is_default" = 1;--> statement-breakpoint
CREATE UNIQUE INDEX `media_files_episode_default_unique` ON `media_files` (`episode_id`) WHERE "media_files"."episode_id" IS NOT NULL AND "media_files"."is_default" = 1;--> statement-breakpoint
CREATE INDEX `media_files_library_created_idx` ON `media_files` (`library_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `media_files_library_size_idx` ON `media_files` (`library_id`,`file_size`);--> statement-breakpoint
CREATE INDEX `media_files_admin_stats_idx` ON `media_files` (`file_size`,`movie_id`,`episode_id`,`quality_tag`);--> statement-breakpoint
CREATE INDEX `media_files_library_id_idx` ON `media_files` (`library_id`,`id`);--> statement-breakpoint
CREATE INDEX `media_files_metadata_created_idx` ON `media_files` (`metadata_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `media_files_movie_idx` ON `media_files` (`movie_id`);--> statement-breakpoint
CREATE INDEX `media_files_episode_idx` ON `media_files` (`episode_id`);--> statement-breakpoint
CREATE INDEX `media_files_updated_at_idx` ON `media_files` (`updated_at`);--> statement-breakpoint
CREATE INDEX `media_files_created_at_id_idx` ON `media_files` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `media_files_file_name_id_idx` ON `media_files` (`file_name`,`id`);--> statement-breakpoint
CREATE INDEX `media_files_default_video_height_id_idx` ON `media_files` (`default_video_height`,`id`);--> statement-breakpoint
CREATE INDEX `media_files_default_created_idx` ON `media_files` (`created_at`,`id`) WHERE "media_files"."is_default" = 1;--> statement-breakpoint
CREATE INDEX `media_files_disabled_created_idx` ON `media_files` (`created_at`,`id`) WHERE "media_files"."is_enabled" = 0;--> statement-breakpoint
CREATE INDEX `media_files_metadata_duration_id_idx` ON `media_files` (`metadata_id`,`duration`,`id`);--> statement-breakpoint
CREATE INDEX `media_files_metadata_library_id_idx` ON `media_files` (`metadata_id`,`library_id`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_folders_first_expr_idx` ON `metadata` (coalesce("folder_path", zeroblob(1)),`title_key`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `notification_deliveries_channel_unique` ON `notification_deliveries` (`notification_id`,`channel`,`target`);--> statement-breakpoint
CREATE INDEX `notification_deliveries_status_next_idx` ON `notification_deliveries` (`status`,`next_attempt_at`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `notification_deliveries_channel_target_idx` ON `notification_deliveries` (`channel`,`target`,`status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `push_devices_session_idx` ON `push_devices` (`session_id`);--> statement-breakpoint
CREATE INDEX `subtitles_created_id_idx` ON `subtitles` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `downloads_profile_status_idx` ON `downloads` (`profile_id`,`status`,`size_bytes`);--> statement-breakpoint
CREATE INDEX `metadata_type_sort_title_nocase_id_idx` ON `metadata` (`type`,`sort_title_key`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_title_key_id_latest_media_idx` ON `metadata` (`title_key`,`id`,`latest_media_created_at`);--> statement-breakpoint
CREATE INDEX `metadata_sort_title_nocase_id_idx` ON `metadata` (`sort_title_key`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_type_title_id_latest_media_idx` ON `metadata` (`type`,`title_key`,`id`,`latest_media_created_at`);--> statement-breakpoint
CREATE INDEX `metadata_has_poster_type_title_id_idx` ON `metadata` (`has_poster`,`type`,`title_key`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_has_poster_title_id_idx` ON `metadata` (`has_poster`,`title_key`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_status_title_id_idx` ON `metadata` (`status`,`title_key`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_origin_country_title_id_idx` ON `metadata` (`origin_country`,`title_key`,`id`);--> statement-breakpoint
UPDATE `people` SET `provider_name` = `pr`.`name`, `provider_external_id` = `pr`.`external_id` FROM `person_providers` AS `pp` INNER JOIN `providers` AS `pr` ON `pr`.`id` = `pp`.`provider_id` WHERE `pp`.`personId` = `people`.`id`;--> statement-breakpoint
DELETE FROM `providers` WHERE `entity_type` = 'person';--> statement-breakpoint
DROP TABLE `person_providers`;--> statement-breakpoint
ALTER TABLE `user_ratings` DROP COLUMN `rating_value`;--> statement-breakpoint
ALTER TABLE `update_history` ADD `backup_file_name` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_admin_audit_logs` (
	`id` text PRIMARY KEY,
	`actor_user_id` text,
	`actor_email` text,
	`actor_name` text,
	`action` text NOT NULL,
	`resource_type` text NOT NULL,
	`resource_id` text,
	`resource_name` text,
	`summary` text,
	`before_json` text,
	`after_json` text,
	`request_id` text,
	`ip_address` text,
	`user_agent` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_admin_audit_logs`(`id`, `actor_user_id`, `action`, `resource_type`, `resource_id`, `resource_name`, `summary`, `before_json`, `after_json`, `request_id`, `ip_address`, `user_agent`, `created_at`, `updated_at`) SELECT `id`, `actor_user_id`, `action`, `resource_type`, `resource_id`, `resource_name`, `summary`, `before_json`, `after_json`, `request_id`, `ip_address`, `user_agent`, `created_at`, `updated_at` FROM `admin_audit_logs`;--> statement-breakpoint
DROP TABLE `admin_audit_logs`;--> statement-breakpoint
ALTER TABLE `__new_admin_audit_logs` RENAME TO `admin_audit_logs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `admin_audit_actor_created_idx` ON `admin_audit_logs` (`actor_user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `admin_audit_action_created_idx` ON `admin_audit_logs` (`action`,`created_at`);--> statement-breakpoint
CREATE INDEX `admin_audit_resource_created_idx` ON `admin_audit_logs` (`resource_type`,`resource_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `admin_audit_created_id_idx` ON `admin_audit_logs` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `admin_audit_request_idx` ON `admin_audit_logs` (`request_id`);--> statement-breakpoint
CREATE INDEX `admin_audit_ip_idx` ON `admin_audit_logs` (`ip_address`);