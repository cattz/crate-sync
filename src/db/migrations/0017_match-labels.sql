CREATE TABLE `match_labels` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`context` text,
	`track_id` text,
	`expected` text NOT NULL,
	`candidate` text NOT NULL,
	`score` real,
	`breakdown` text,
	`threshold` real,
	`strictness` text,
	`method` text,
	`source` text NOT NULL,
	`match_id` text,
	`download_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `matches` ADD `breakdown` text;