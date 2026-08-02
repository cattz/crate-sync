ALTER TABLE `downloads` ADD `source_meta` text;--> statement-breakpoint
UPDATE `downloads`
SET `source_meta` = json_object('username', `slskd_username`, 'filename', `slskd_filename`),
    `source_id` = COALESCE(`source_id`, 'soulseek'),
    `source_key` = COALESCE(`source_key`, `slskd_username` || ':' || `slskd_filename`)
WHERE `slskd_username` IS NOT NULL AND `slskd_filename` IS NOT NULL AND `source_meta` IS NULL;--> statement-breakpoint
UPDATE OR IGNORE `rejections` SET `context` = 'source_acquisition' WHERE `context` = 'soulseek_download';--> statement-breakpoint
DELETE FROM `rejections` WHERE `context` = 'soulseek_download';