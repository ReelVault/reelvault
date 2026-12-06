ALTER TABLE `libraries` ADD `icon` text;--> statement-breakpoint
CREATE UNIQUE INDEX `playlist_items_playlist_metadata_unique` ON `playlist_items` (`playlist_id`,`metadata_id`);