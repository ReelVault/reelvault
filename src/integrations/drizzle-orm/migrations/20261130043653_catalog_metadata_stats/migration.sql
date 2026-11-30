CREATE TABLE `catalog_metadata_stats` (
	`id` integer PRIMARY KEY,
	`total_count` integer DEFAULT 0 NOT NULL,
	`movies_count` integer DEFAULT 0 NOT NULL,
	`tv_shows_count` integer DEFAULT 0 NOT NULL,
	`low_confidence_count` integer DEFAULT 0 NOT NULL,
	`missing_translation_count` integer DEFAULT 0 NOT NULL
);
