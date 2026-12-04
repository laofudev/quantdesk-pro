CREATE TABLE `alerts` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`user_id` bigint unsigned NOT NULL,
	`at` bigint NOT NULL,
	`level` enum('low','medium','high') NOT NULL,
	`code` varchar(60) NOT NULL,
	`message` text NOT NULL,
	`dedup_key` varchar(150) NOT NULL,
	`acked_at` bigint,
	CONSTRAINT `alerts_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `auction_captures` (
	`date` varchar(10) NOT NULL,
	`stage` enum('live','final') NOT NULL,
	`captured_at` bigint NOT NULL,
	`expected` int NOT NULL,
	`got` int NOT NULL,
	`non_null_gap` int NOT NULL,
	`status` varchar(20) NOT NULL,
	`late` boolean NOT NULL DEFAULT false,
	`ms` int NOT NULL,
	CONSTRAINT `auction_captures_date_stage_captured_at_pk` PRIMARY KEY(`date`,`stage`,`captured_at`)
);
--> statement-breakpoint
CREATE TABLE `auction_snapshots` (
	`date` varchar(10) NOT NULL,
	`stage` enum('live','final') NOT NULL,
	`captured_at` bigint NOT NULL,
	`code` varchar(16) NOT NULL,
	`name` varchar(100),
	`gap` double,
	`price` double,
	`volume` double,
	`amount` double,
	`vol_ratio` double,
	`turnover` double,
	`float_mcap` double,
	`pre_close` double,
	`late` boolean NOT NULL DEFAULT false,
	`raw_json` longtext,
	CONSTRAINT `auction_snapshots_date_stage_captured_at_code_pk` PRIMARY KEY(`date`,`stage`,`captured_at`,`code`)
);
--> statement-breakpoint
CREATE TABLE `auth_sessions` (
	`id` varchar(36) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`token_hash` varchar(64) NOT NULL,
	`created_at` timestamp NOT NULL DEFAULT (now()),
	`last_seen_at` timestamp NOT NULL DEFAULT (now()),
	`expires_at` timestamp NOT NULL,
	CONSTRAINT `auth_sessions_id` PRIMARY KEY(`id`),
	CONSTRAINT `auth_sessions_token_hash_unique` UNIQUE(`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `backtests` (
	`run_id` varchar(40) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`strategy_id` enum('b0','q1') NOT NULL,
	`from_date` varchar(10) NOT NULL,
	`to_date` varchar(10) NOT NULL,
	`status` varchar(20) NOT NULL DEFAULT 'queued',
	`progress` double NOT NULL DEFAULT 0,
	`config` longtext NOT NULL,
	`result` longtext,
	`error` text,
	`created_at` bigint NOT NULL,
	`finished_at` bigint,
	CONSTRAINT `backtests_run_id` PRIMARY KEY(`run_id`)
);
--> statement-breakpoint
CREATE TABLE `config_history` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`user_id` bigint unsigned NOT NULL,
	`strategy_id` enum('b0','q1') NOT NULL,
	`version` varchar(20) NOT NULL,
	`hash` varchar(20) NOT NULL,
	`note` text NOT NULL,
	`json` longtext NOT NULL,
	`at` bigint NOT NULL,
	CONSTRAINT `config_history_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_config_version` UNIQUE(`user_id`,`strategy_id`,`version`)
);
--> statement-breakpoint
CREATE TABLE `provider_credentials` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`userId` bigint unsigned NOT NULL,
	`ciphertext` text NOT NULL,
	`iv` varchar(64) NOT NULL,
	`authTag` varchar(64) NOT NULL,
	`masked` varchar(80) NOT NULL,
	`allowBackground` boolean NOT NULL DEFAULT false,
	`updatedAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `provider_credentials_id` PRIMARY KEY(`id`),
	CONSTRAINT `provider_credentials_userId_unique` UNIQUE(`userId`)
);
--> statement-breakpoint
CREATE TABLE `daily_bars` (
	`code` varchar(16) NOT NULL,
	`date` varchar(10) NOT NULL,
	`open` double NOT NULL,
	`high` double NOT NULL,
	`low` double NOT NULL,
	`close` double NOT NULL,
	`pre_close` double,
	`volume` double NOT NULL,
	`amount` double,
	`adj_factor` double NOT NULL DEFAULT 1,
	`suspended` boolean NOT NULL DEFAULT false,
	`adjust` varchar(12) NOT NULL DEFAULT 'raw',
	CONSTRAINT `daily_bars_code_date_adjust_pk` PRIMARY KEY(`code`,`date`,`adjust`)
);
--> statement-breakpoint
CREATE TABLE `events` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`at` bigint NOT NULL,
	`type` varchar(60) NOT NULL,
	`payload` text NOT NULL,
	CONSTRAINT `events_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `job_log` (
	`job` varchar(40) NOT NULL,
	`date` varchar(10) NOT NULL,
	`slot` varchar(40) NOT NULL,
	`started_at` bigint NOT NULL,
	`finished_at` bigint,
	`status` varchar(20) NOT NULL,
	`detail` text,
	CONSTRAINT `job_log_job_date_slot_pk` PRIMARY KEY(`job`,`date`,`slot`)
);
--> statement-breakpoint
CREATE TABLE `picks` (
	`run_id` varchar(40) NOT NULL,
	`rank` int NOT NULL,
	`code` varchar(16) NOT NULL,
	`score` double NOT NULL,
	`weight` double NOT NULL,
	`explain` longtext NOT NULL,
	CONSTRAINT `picks_run_id_code_pk` PRIMARY KEY(`run_id`,`code`)
);
--> statement-breakpoint
CREATE TABLE `provider_metrics` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`at` bigint NOT NULL,
	`path` varchar(180) NOT NULL,
	`ms` int NOT NULL,
	`ok` boolean NOT NULL,
	`rate_limited` boolean NOT NULL DEFAULT false,
	CONSTRAINT `provider_metrics_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`run_id` varchar(40) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`kind` varchar(20) NOT NULL DEFAULT 'pipeline',
	`date` varchar(10) NOT NULL,
	`as_of` bigint NOT NULL,
	`started_at` bigint NOT NULL,
	`finished_at` bigint,
	`status` varchar(20) NOT NULL,
	`official` boolean NOT NULL DEFAULT false,
	`official_key` varchar(40),
	`late` boolean NOT NULL DEFAULT false,
	`strategy_id` enum('b0','q1') NOT NULL,
	`strategy_version` varchar(20) NOT NULL,
	`config_hash` varchar(20) NOT NULL,
	`exposure` double NOT NULL DEFAULT 1,
	`diagnostics` longtext NOT NULL,
	CONSTRAINT `runs_run_id` PRIMARY KEY(`run_id`),
	CONSTRAINT `uq_official` UNIQUE(`official_key`)
);
--> statement-breakpoint
CREATE TABLE `securities` (
	`code` varchar(16) NOT NULL,
	`name` varchar(100) NOT NULL,
	`exchange` varchar(8),
	`board` varchar(20) NOT NULL,
	`industry` varchar(100) NOT NULL DEFAULT '未知',
	`list_date` varchar(10),
	`delist_date` varchar(10),
	`updated_at` bigint NOT NULL,
	CONSTRAINT `securities_code` PRIMARY KEY(`code`)
);
--> statement-breakpoint
CREATE TABLE `trading_days` (
	`date` varchar(10) NOT NULL,
	CONSTRAINT `trading_days_date` PRIMARY KEY(`date`)
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`unionId` varchar(255) NOT NULL,
	`name` varchar(255),
	`email` varchar(320),
	`avatar` text,
	`username` varchar(64),
	`password_hash` text,
	`role` enum('user','admin') NOT NULL DEFAULT 'user',
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()),
	`lastSignInAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `users_unionId_unique` UNIQUE(`unionId`),
	CONSTRAINT `users_username_unique` UNIQUE(`username`)
);
--> statement-breakpoint
ALTER TABLE `auth_sessions` ADD CONSTRAINT `auth_sessions_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `idx_alert_dedup` ON `alerts` (`dedup_key`,`at`);--> statement-breakpoint
CREATE INDEX `idx_auction_lookup` ON `auction_snapshots` (`date`,`stage`,`captured_at`);--> statement-breakpoint
CREATE INDEX `idx_auth_sessions_user` ON `auth_sessions` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_auth_sessions_expiry` ON `auth_sessions` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_backtests_user` ON `backtests` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_bars_date` ON `daily_bars` (`date`);--> statement-breakpoint
CREATE INDEX `idx_provider_metrics` ON `provider_metrics` (`path`,`at`);--> statement-breakpoint
CREATE INDEX `idx_runs_user_date` ON `runs` (`user_id`,`date`);--> statement-breakpoint
CREATE INDEX `idx_securities_name` ON `securities` (`name`);