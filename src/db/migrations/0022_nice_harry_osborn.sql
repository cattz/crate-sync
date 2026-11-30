ALTER TABLE `downloads` ADD `upgrade` text;--> statement-breakpoint
ALTER TABLE `downloads` ADD `upgrade_retries` integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE `downloads` ADD `upgrade_next_at` integer;--> statement-breakpoint
ALTER TABLE `downloads` ADD `upgrade_detail` text;