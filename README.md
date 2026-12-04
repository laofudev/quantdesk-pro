# QuantDesk（开源版）

A 股集合竞价短线选股工作台开源分支。界面只保留三个入口：**今日工作台**、**选股日志**、**设置**。不含回测研究入口。

系统用于研究与留痕，不接券商、不自动下单，不预填或承诺策略收益。

## 开源版做什么

- 早上竞价快照就绪后，在工作台点「开始筛选」
- 用同一份已存 09:25 快照同时跑 **C**（合成分排序）与 **D**（九档权重排序）
- 对照区并排查看两套名单；结果不进正式账本
- 选股日志查看历史运行；设置页配置 Tushare / 扶摇凭据与基础参数

## 明确没有的功能

- 回测研究（菜单、页面、API 均不可用；源码仍保留以免拆坏选股依赖）
- 因子研究、数据健康、规则说明菜单

## 账号与认证

- 不依赖第三方 OAuth
- 首次访问时创建管理员；第一个本地账号自动获得 `admin` 角色
- 初始化后默认关闭公开注册（`ALLOW_REGISTRATION=false`）
- 密码使用 Node.js `scrypt` 加随机盐哈希

## 技术栈

- React 19、TypeScript、Vite、Tailwind CSS
- Hono、tRPC、Zod、Drizzle ORM、MySQL
- Node.js 20 或 22

## 本地启动

```bash
cp .env.example .env
# 填写 DATABASE_URL、APP_SECRET、CREDENTIAL_SECRET
npm ci
npm run db:migrate
npm run build
npm start
```

开发模式：`npm run dev`（默认端口 3000）。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run check` | TypeScript 类型检查 |
| `npm run test` | 单元测试 |
| `npm run build` | 构建前端及服务端 |
| `npm start` | 启动生产服务 |

## 安全

- 仓库不包含真实 `.env`、数据库、日志或明文 API 密钥
- 不要把 Tushare / 扶摇令牌写进 Git；在设置页加密保存
- `APP_SECRET` 与 `CREDENTIAL_SECRET` 分别用 `openssl rand -hex 32` 生成
- 部署说明见 `docs/部署说明.md` 与 `docs/Hostinger部署说明.md`
- 开源前隐私与范围说明见 `docs/OPEN-SOURCE-REPORT.md`

## 约束

- 不要改正式 09:26 的 C 钉死排序口径（`C_RANKING_PINS`）
- 开源版早上按钮写的是对照结果，不写 `runs.official`
- 单实例运行调度器；PM2 使用 fork，`instances: 1`
