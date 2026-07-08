ALTER TABLE `downloads` ADD `verify_status` text;--> statement-breakpoint
ALTER TABLE `downloads` ADD `verify_score` real;--> statement-breakpoint
ALTER TABLE `downloads` ADD `verify_method` text;--> statement-breakpoint
ALTER TABLE `downloads` ADD `verify_detail` text;--> statement-breakpoint
ALTER TABLE `downloads` ADD `verified_at` integer;