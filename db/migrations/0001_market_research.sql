CREATE TABLE `finance` (
	`code` varchar(16) NOT NULL,
	`report` varchar(10) NOT NULL,
	`ann_date` varchar(10) NOT NULL,
	`ann_date_exact` boolean NOT NULL DEFAULT true,
	`roe` double,
	`yoy_profit` double,
	`yoy_revenue` double,
	`net_margin` double,
	`debt_ratio` double,
	`fetched_at` bigint NOT NULL,
	CONSTRAINT `finance_code_report_pk` PRIMARY KEY(`code`,`report`)
);
--> statement-breakpoint
CREATE TABLE `iteration_logs` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`user_id` bigint unsigned NOT NULL,
	`at` bigint NOT NULL,
	`kind` varchar(40) NOT NULL,
	`detail` text NOT NULL,
	CONSTRAINT `iteration_logs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `name_history` (
	`code` varchar(16) NOT NULL,
	`name` varchar(100) NOT NULL,
	`valid_from` varchar(10) NOT NULL,
	CONSTRAINT `name_history_code_valid_from_pk` PRIMARY KEY(`code`,`valid_from`)
);
--> statement-breakpoint
CREATE TABLE `provider_cache` (
	`cache_key` varchar(64) NOT NULL,
	`provider` varchar(20) NOT NULL,
	`api_name` varchar(60) NOT NULL,
	`payload` longtext NOT NULL,
	`stored_at` bigint NOT NULL,
	`expires_at` bigint NOT NULL,
	CONSTRAINT `provider_cache_cache_key` PRIMARY KEY(`cache_key`)
);
--> statement-breakpoint
CREATE TABLE `provider_capabilities` (
	`user_id` bigint unsigned NOT NULL,
	`provider` varchar(20) NOT NULL,
	`capability` varchar(40) NOT NULL,
	`ok` boolean NOT NULL,
	`detail` varchar(255),
	`checked_at` bigint NOT NULL,
	CONSTRAINT `provider_capabilities_user_id_provider_capability_pk` PRIMARY KEY(`user_id`,`provider`,`capability`)
);
--> statement-breakpoint
CREATE TABLE `research_settings` (
	`user_id` bigint unsigned NOT NULL,
	`active_strategy` enum('b0','q1') NOT NULL DEFAULT 'b0',
	`auto_promote` boolean NOT NULL DEFAULT false,
	`max_drawdown_limit` double NOT NULL DEFAULT -0.2,
	`min_oos_trades` int NOT NULL DEFAULT 20,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `research_settings_user_id` PRIMARY KEY(`user_id`)
);
--> statement-breakpoint
CREATE TABLE `settlements` (
	`run_id` varchar(40) NOT NULL,
	`code` varchar(16) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`trade_date` varchar(10) NOT NULL,
	`status` varchar(20) NOT NULL,
	`no_buy_reason` varchar(40),
	`buy_px` double,
	`sell_px` double,
	`sell_date` varchar(10),
	`delayed_days` int NOT NULL DEFAULT 0,
	`shares` int,
	`notional` double,
	`gross_ret` double,
	`net_ret` double,
	`cost_buy` double,
	`cost_sell` double,
	`detail` text,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `settlements_run_id_code_pk` PRIMARY KEY(`run_id`,`code`)
);
--> statement-breakpoint
CREATE TABLE `strategy_proposals` (
	`id` bigint unsigned NOT NULL AUTO_INCREMENT,
	`user_id` bigint unsigned NOT NULL,
	`strategy_id` enum('b0','q1') NOT NULL,
	`status` varchar(32) NOT NULL,
	`base_version` varchar(20),
	`proposed_version` varchar(20),
	`config_json` longtext,
	`summary_json` longtext NOT NULL,
	`created_at` bigint NOT NULL,
	`decided_at` bigint,
	`decision_note` text,
	CONSTRAINT `strategy_proposals_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `provider_credentials` DROP INDEX `provider_credentials_userId_unique`;--> statement-breakpoint
ALTER TABLE `auction_snapshots` ADD `src` varchar(20) DEFAULT 'fuyao' NOT NULL;--> statement-breakpoint
ALTER TABLE `provider_credentials` ADD `provider` varchar(20) DEFAULT 'fuyao' NOT NULL;--> statement-breakpoint
ALTER TABLE `daily_bars` ADD `complete` boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `daily_bars` SET `complete` = 1;--> statement-breakpoint
ALTER TABLE `daily_bars` ADD `src` varchar(20) DEFAULT 'fuyao' NOT NULL;--> statement-breakpoint
ALTER TABLE `provider_credentials` ADD CONSTRAINT `uq_provider_credential` UNIQUE(`userId`,`provider`);--> statement-breakpoint
CREATE INDEX `idx_finance_ann` ON `finance` (`ann_date`);--> statement-breakpoint
CREATE INDEX `idx_iteration_user` ON `iteration_logs` (`user_id`,`at`);--> statement-breakpoint
CREATE INDEX `idx_provider_cache_exp` ON `provider_cache` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_settlements_user` ON `settlements` (`user_id`,`trade_date`);--> statement-breakpoint
CREATE INDEX `idx_proposals_user` ON `strategy_proposals` (`user_id`,`created_at`);