CREATE TABLE `contrast_runs` (
	`run_id` varchar(40) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`date` varchar(10) NOT NULL,
	`path` varchar(4) NOT NULL,
	`as_of` bigint NOT NULL,
	`started_at` bigint NOT NULL,
	`status` varchar(20) NOT NULL,
	`strategy_version` varchar(20) NOT NULL,
	`config_hash` varchar(20) NOT NULL,
	`diagnostics` longtext NOT NULL,
	CONSTRAINT `contrast_runs_run_id` PRIMARY KEY(`run_id`),
	CONSTRAINT `uq_contrast_day` UNIQUE(`user_id`,`date`,`path`)
);--> statement-breakpoint
CREATE INDEX `idx_contrast_date` ON `contrast_runs` (`date`);--> statement-breakpoint
CREATE TABLE `contrast_picks` (
	`run_id` varchar(40) NOT NULL,
	`rank` int NOT NULL,
	`code` varchar(16) NOT NULL,
	`score` double NOT NULL,
	`weight` double NOT NULL,
	`explain` longtext NOT NULL,
	CONSTRAINT `contrast_picks_run_id_code_pk` PRIMARY KEY(`run_id`,`code`)
);--> statement-breakpoint
CREATE TABLE `sector_lists` (
	`date` varchar(10) NOT NULL,
	`source` varchar(20) NOT NULL,
	`keywords` longtext NOT NULL,
	`fetched_at` bigint NOT NULL,
	CONSTRAINT `sector_lists_date` PRIMARY KEY(`date`)
);
