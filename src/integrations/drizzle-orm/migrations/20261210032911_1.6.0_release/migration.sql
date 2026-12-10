ALTER TABLE `libraries` ADD `icon` text;--> statement-breakpoint
CREATE UNIQUE INDEX `downloads_profile_media_active_unique` ON `downloads` (`profile_id`,`media_file_id`) WHERE "downloads"."status" IN ('pending', 'processing');--> statement-breakpoint
CREATE UNIQUE INDEX `downloads_media_quality_active_unique` ON `downloads` (`media_file_id`,`quality`) WHERE "downloads"."status" IN ('pending', 'processing');--> statement-breakpoint
CREATE UNIQUE INDEX `playlist_items_playlist_metadata_unique` ON `playlist_items` (`playlist_id`,`metadata_id`);