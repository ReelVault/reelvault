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
CREATE INDEX `library_delete_operations_state_updated_idx` ON `library_delete_operations` (`state`,`updated_at`);