ALTER TABLE `metadata` ADD `has_poster` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `metadata` ADD `rating_value` real;--> statement-breakpoint
ALTER TABLE `profiles` ADD `kids` integer DEFAULT false NOT NULL;--> statement-breakpoint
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
CREATE INDEX `playback_progress_profile_completed_media_idx` ON `playback_progress` (`profile_id`,`completed`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `subtitles_language_media_file_idx` ON `subtitles` (`language`,`media_file_id`);--> statement-breakpoint
CREATE INDEX `user_ratings_metadata_profile_rating_idx` ON `user_ratings` (`metadata_id`,`profile_id`,`rating`);