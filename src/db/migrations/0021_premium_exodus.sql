CREATE TABLE `artist_aliases` (
	`id` text PRIMARY KEY NOT NULL,
	`alias` text NOT NULL,
	`canonical` text NOT NULL,
	`note` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artist_aliases_alias_unique` ON `artist_aliases` (`alias`);--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'OMD', 'Orchestral Manoeuvres In The Dark', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'Cansei De Ser Sexy', 'CSS', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'Terence Trent D''Arby', 'Sananda Maitreya', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'Santogold', 'Santigold', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'A3', 'Alabama 3', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'Carter USM', 'Carter The Unstoppable Sex Machine', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'Jackson Five', 'The Jackson 5', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'Katerine', 'Philippe Katerine', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
--> statement-breakpoint
INSERT INTO `artist_aliases` (`id`, `alias`, `canonical`, `note`, `created_at`) VALUES (lower(hex(randomblob(16))), 'St Etienne', 'Saint Etienne', 'seed: Vado legacy tags (bg84)', CAST(strftime('%s','now') AS INTEGER) * 1000);
