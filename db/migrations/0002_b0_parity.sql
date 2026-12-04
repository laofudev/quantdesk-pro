CREATE TABLE `daily_basics` (
	`code` varchar(16) NOT NULL,
	`date` varchar(10) NOT NULL,
	`pe` double,
	`pe_ttm` double,
	`pb` double,
	`src` varchar(20) NOT NULL DEFAULT 'tushare',
	`fetched_at` bigint NOT NULL,
	CONSTRAINT `daily_basics_code_date_pk` PRIMARY KEY(`code`,`date`)
);
--> statement-breakpoint
CREATE INDEX `idx_daily_basics_date` ON `daily_basics` (`date`);
--> statement-breakpoint
CREATE TABLE `limit_events` (
	`code` varchar(16) NOT NULL,
	`date` varchar(10) NOT NULL,
	`kind` varchar(8) NOT NULL,
	`limit_times` int,
	`src` varchar(20) NOT NULL DEFAULT 'tushare',
	`fetched_at` bigint NOT NULL,
	CONSTRAINT `limit_events_code_date_kind_pk` PRIMARY KEY(`code`,`date`,`kind`)
);
--> statement-breakpoint
CREATE INDEX `idx_limit_events_date` ON `limit_events` (`date`);
--> statement-breakpoint
CREATE TABLE `announcements` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`code` varchar(16) NOT NULL,
	`ann_date` varchar(10) NOT NULL,
	`source` varchar(30) NOT NULL,
	`title` varchar(180) NOT NULL,
	`title_key` varchar(40) NOT NULL,
	`fetched_at` bigint NOT NULL,
	CONSTRAINT `announcements_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_announcement` UNIQUE(`code`,`ann_date`,`source`,`title_key`)
);
--> statement-breakpoint
CREATE INDEX `idx_announcements_date` ON `announcements` (`ann_date`);
