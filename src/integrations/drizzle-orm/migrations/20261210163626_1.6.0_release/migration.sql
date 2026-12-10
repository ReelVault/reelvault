ALTER TABLE `libraries` ADD `icon` text;--> statement-breakpoint
DROP INDEX `worker_operations_created_idx`;--> statement-breakpoint
DROP INDEX `worker_operations_reference_idx`;--> statement-breakpoint
DROP INDEX `media_file_audio_streams_codec_file_idx`;--> statement-breakpoint
DROP INDEX `media_file_audio_streams_language_file_idx`;--> statement-breakpoint
DROP INDEX `media_file_video_streams_codec_file_idx`;--> statement-breakpoint
DROP INDEX `media_file_video_streams_height_file_idx`;--> statement-breakpoint
DROP INDEX `media_file_video_streams_color_transfer_file_idx`;--> statement-breakpoint
DROP INDEX `metadata_popularity_created_idx`;--> statement-breakpoint
DROP INDEX `metadata_type_release_date_idx`;--> statement-breakpoint
DROP INDEX `resource_metrics_pressure_idx`;--> statement-breakpoint
DROP INDEX `scan_blocked_paths_library_path_idx`;--> statement-breakpoint
DROP INDEX `subtitles_language_media_file_idx`;--> statement-breakpoint
DROP INDEX `user_ratings_metadata_idx`;--> statement-breakpoint
CREATE INDEX `downloads_created_id_idx` ON `downloads` (`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `downloads_profile_media_active_unique` ON `downloads` (`profile_id`,`media_file_id`) WHERE "downloads"."status" IN ('pending', 'processing');--> statement-breakpoint
CREATE UNIQUE INDEX `downloads_media_quality_active_unique` ON `downloads` (`media_file_id`,`quality`) WHERE "downloads"."status" IN ('pending', 'processing');--> statement-breakpoint
CREATE INDEX `notifications_created_id_idx` ON `notifications` (`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `playlist_items_playlist_metadata_unique` ON `playlist_items` (`playlist_id`,`metadata_id`);--> statement-breakpoint
CREATE INDEX `worker_operations_created_id_idx` ON `worker_operations` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `worker_operations_reference_type_status_created_idx` ON `worker_operations` (`reference_type`,`reference_id`,`type`,`status`,`created_at`,`id`);