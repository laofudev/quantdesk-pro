# QuantDesk Pro · Hostinger 部署说明

本文适用于 Hostinger 支持 Node.js Web App 的 Business／Cloud 套餐，使用本项目提供的 ZIP 源码包直接部署。应用采用自有账号密码登录，不需要 Kimi、Google 或其他 OAuth 服务。

## 一、部署前准备

请准备：

1. 一个已添加到 Hostinger 的域名，或使用 Hostinger 临时域名。
2. 一个全新的 Hostinger MySQL 数据库及对应数据库用户。
3. 两个独立生成的随机密钥，分别用于 `APP_SECRET` 和 `CREDENTIAL_SECRET`。
4. 本项目最新的 `QuantDesk-Pro-Hostinger-自有登录源码包.zip`。

可在自己的电脑终端生成随机密钥：

```bash
openssl rand -hex 32
openssl rand -hex 32
```

两次输出必须不同。请把结果保存在安全的密码管理器中，不要发到聊天、提交到 Git 或写入源码。

> 本说明的 `npm run deploy` 首次安装流程面向**空数据库**。如果目标库已有 QuantDesk Pro 或其他业务表，请先完整备份，不要直接执行包含建表语句的初始迁移，也不要清空数据库。已有库应根据实际结构制作增量迁移后再上线。

## 二、创建 MySQL 数据库

1. 打开 Hostinger 控制面板，进入对应网站的数据库管理页面。
2. 创建 MySQL 数据库、数据库用户和强密码，并确认该用户已关联到此数据库。
3. 记录数据库名、用户名、密码和端口。Node.js 应用连接 Hostinger MySQL 时使用：
   - 主机：`127.0.0.1`
   - 端口：`3306`
4. 不要使用 `localhost`，也不要把仅供外部远程连接的主机名填到应用内。

数据库连接串格式：

```text
mysql://数据库用户:数据库密码@127.0.0.1:3306/数据库名
```

如果用户名或密码含 `@`、`:`、`/`、`#`、`%` 等 URL 特殊字符，必须先做 URL 百分号编码，再填入连接串。

## 三、上传 ZIP 并创建 Web App

1. 在 Hostinger 控制面板进入 **Websites**。
2. 点击 **Create site**，选择 **Web App**。
3. 选择域名并进入下一步。
4. 在代码来源中选择 **Upload your files**。
5. 上传 `QuantDesk-Pro-Hostinger-自有登录源码包.zip`。

ZIP 根目录应直接包含 `package.json`、`api/`、`src/`、`db/` 等文件，不要再多套一层文件夹。

## 四、填写构建设置

在 **Build and output settings** 中填写：

| 设置项 | 填写值 |
| --- | --- |
| Framework preset | 优先选择 `Hono`；若列表中没有，选择 `Other` |
| Node version | `20` 或 `22` |
| Root directory | 留空或 `/`，即 ZIP 根目录 |
| Package manager | `npm` |
| Build command | `npm run deploy` |
| Entry file | `dist/boot.js` |
| Output directory | `dist/public` |

`npm run deploy` 会依次执行：

```bash
npm run build
npm run db:migrate
```

因此 `DATABASE_URL` 必须在部署构建期间就可用。应用启动入口为 `dist/boot.js`，前端静态文件输出到 `dist/public`。

## 五、配置环境变量

在部署页面的 **Environment Variables** 中添加以下变量：

```dotenv
NODE_ENV=production
PORT=3000
DATABASE_URL=mysql://database_user:database_password@127.0.0.1:3306/database_name
APP_SECRET=请替换为第一个随机密钥
CREDENTIAL_SECRET=请替换为第二个随机密钥
ALLOW_REGISTRATION=false
```

逐项说明：

| 变量 | 是否必填 | 用途与注意事项 |
| --- | --- | --- |
| `NODE_ENV` | 是 | 固定为 `production` |
| `PORT` | 建议填写 | 默认 `3000`；如 Hostinger 注入其他端口，应用会读取对应值 |
| `DATABASE_URL` | 是 | MySQL 连接串；主机使用 `127.0.0.1` |
| `APP_SECRET` | 是 | 应用服务端安全配置；使用独立随机值 |
| `CREDENTIAL_SECRET` | 是 | 加密扶摇 Key；必须长期稳定并单独备份 |
| `ALLOW_REGISTRATION` | 是 | 默认 `false`；仅确需公开开户时临时改为 `true` |

不要把真实环境变量写入 `.env.example`、源码或 ZIP。后续修改环境变量后，按 Hostinger 页面提示重新部署或重启应用。

### 关于 `CREDENTIAL_SECRET`

它不是扶摇 API Key，而是系统用来加密扶摇 API Key 的本地密钥。丢失或更换它后，数据库中已加密的扶摇 Key 将无法解密，只能重新录入。数据库备份不能替代该密钥的备份。

## 六、执行首次部署

1. 核对构建设置和全部环境变量。
2. 点击继续并启动部署。
3. 在 **Deployments** 中查看本次部署状态与 **Build logs**。
4. 只有最新部署显示成功后，再打开网站域名。
5. 部署成功后立即完成管理员初始化；在初始化完成前，不要把访问地址发给他人。

首次部署会创建应用数据表。以后使用同一套迁移目录重新部署时，Drizzle 会跳过已经应用的迁移，只执行新增迁移。

如果构建失败，原已成功上线的版本通常会继续保留。请根据构建日志修复后重新部署，不要通过删表来绕过错误。

## 七、首次创建管理员

1. 打开 `https://你的域名/login`。
2. 空系统会显示“创建管理员账号”。
3. 填写账号、密码和可选显示名称。
4. 点击“创建账号并进入”。

账号规则：

- 3～64 个字符。
- 可包含字母、数字、`@`、`.`、`_`、`-`。
- 首尾空格会被去除，字母统一转小写。

密码规则：

- 10～128 个字符。
- 至少包含一个英文字母和一个数字。

第一个本地账号自动成为管理员。创建成功后，系统默认不再开放公开注册；请妥善保管账号和密码。

## 八、登录、退出与修改密码

- 登录：打开网站或 `/login`，输入账号和密码。
- 会话：有效期 7 天，过期后需要重新登录。
- 退出：桌面端点击顶栏退出按钮；手机端打开左侧导航后点击“退出登录”。
- 修改密码：进入“系统设置”→“账号与安全”，填写当前密码和新密码。
- 修改成功后，当前设备保持登录，其他设备的会话会被撤销。

如果同一 IP＋账号在 15 分钟内连续输错 5 次，会触发临时登录限流。请等待 15 分钟后再试；不要用批量请求持续尝试。

如确需允许他人自行注册，可临时把 `ALLOW_REGISTRATION` 改为 `true` 并重启／重新部署。使用完毕后应立即改回 `false`。后续自助注册的账号为普通 `user`，不是管理员。

## 九、配置扶摇数据源

1. 使用管理员账号登录。
2. 进入“系统设置”→“扶摇数据源”。
3. 粘贴真实扶摇／同花顺 API Key，并点击“验证并加密保存”。
4. 需要后台自动采集时，开启“允许调度器在后台使用此 Key”。
5. 按页面顺序同步交易日历和证券列表。

扶摇 Key 只在服务端用于请求数据源。API 和前端只显示掩码，不应出现在日志、缓存文件名、错误信息或前端构建产物中。

## 十、单实例与自动采集注意事项

QuantDesk Pro 的调度器运行在 Node 应用进程内：

- 只运行一个应用实例，不要启用多副本或 PM2 集群。
- 应用进程必须持续运行，服务器停机期间不会自动补做 Official 任务。
- 服务器时间必须准确，并能正确判断上海时区的交易时段。
- Official 只接受自动、准时的 final 竞价窗口运行。
- 手动运行和迟到补采只形成 Shadow／Late 研究记录，不进入 Official 统计。
- 回测缺失数据时记为 `nodata`，不会生成替代收益。

## 十一、后续更新与备份

### 更新应用

1. 先备份 MySQL 数据库，并确认 `CREDENTIAL_SECRET` 已有独立备份。
2. 保留原有环境变量，尤其是 `CREDENTIAL_SECRET`。
3. 在应用部署设置中选择重新上传新 ZIP，或使用 Hostinger 提供的重新部署入口。
4. 检查新的部署状态、构建日志和登录流程。

不要直接在 File Manager 中修改部署系统管理的文件；这些修改可能在下次部署时被覆盖。配置变化应通过环境变量完成，代码变化应通过新源码包完成。

### 备份内容

至少备份：

- MySQL 全部业务表。
- `CREDENTIAL_SECRET`。
- `APP_SECRET`。
- 自己维护的源码与迁移文件。

备份中可能包含敏感信息，应加密保存并限制访问。

## 十二、常见问题

### 构建时提示 `DATABASE_URL is required`

环境变量未配置或名称不一致。添加 `DATABASE_URL` 后重新部署；迁移在构建阶段执行，不能等应用启动后再补。

### 提示 `Access denied for user …@'::1'`

连接主机写成了 `localhost`。把 `DATABASE_URL` 主机改为 `127.0.0.1`，然后重启或重新部署。

### 提示无法连接 MySQL

检查：

- 主机是否为 `127.0.0.1`。
- 端口是否为 `3306`。
- 数据库用户是否已关联到目标数据库。
- 用户名、数据库名和密码是否正确。
- 密码中的 URL 特殊字符是否已编码。

### 部署成功但网站仍显示旧内容

到 **Deployments** 确认最新部署是否真正成功。ZIP 部署在源码变化后需要重新上传新包；仅查看 File Manager 的修改时间不能判断当前线上版本。

### 页面提示无法连接认证服务

优先检查应用运行日志和 MySQL 连接。也可在 File Manager 查看当前应用目录中的 `stderr.log`，定位启动或运行时错误。

### 忘记管理员密码

当前版本没有邮箱自助找回功能。请提前做好密码管理，不要通过删除用户表或清空数据库处理。需要在保留数据的前提下增加受控的管理员恢复流程。

## 官方参考

- [Hostinger：添加 Node.js Web App](https://www.hostinger.com/support/how-to-deploy-a-nodejs-website-in-hostinger/)
- [Hostinger：连接 MySQL 与 Node.js 应用](https://www.hostinger.com/support/connecting-a-hostinger-mysql-database-to-a-node-js-application/)
- [Hostinger：排查 Node.js 部署日志](https://www.hostinger.com/support/how-to-troubleshoot-a-failed-node-js-deployment-using-build-logs/)
