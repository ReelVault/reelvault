ALTER TABLE `metadata` ADD `has_poster` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `metadata_has_poster_type_title_id_idx` ON `metadata` (`has_poster`,`type`,`title`,`id`);--> statement-breakpoint
CREATE INDEX `metadata_crew_job_person_metadata_idx` ON `metadata_crew` (`job`,`person_id`,`metadata_id`);