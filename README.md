# AppLogServer

App 日志 API 和 MySQL 归档任务。NodeJsTools 单独部署在 `150.158.166.169`。

## 生产部署

`124.221.98.52` 运行 Ubuntu 24.04。`app-log-server.service` 使用 Node.js 22，代码在 `/opt/app-stack/app-log-server`，监听 `127.0.0.1:3000`。Caddy 通过 `/etc/caddy/Caddyfile` 提供以下 HTTP 入口。

| 用途 | 入口 |
| --- | --- |
| App 上传日志 | `POST http://124.221.98.52/log/add` 或 `POST http://log.daohelianlian.online/log/add` |
| 健康检查 | `GET http://124.221.98.52/health`，数据库可用时返回 `{"success":true}` |
| HiPrint | `http://124.221.98.52:8989/`，站点文件在 `/srv/legacy/hiprint` |

`POST /log/add` 接受旧 App 的表名和大写写法。`POST /log/list` 读取 `tableName` 和 `limit`，需要 `Authorization: Bearer <ADMIN_LOG_TOKEN>`。查询范围为四张日志表，传入旧版的 `sql` 字段会返回 400。Chrome 脚本通过 MySQL 查询 `logs.tbl_chorme_js_list`，请求 `/log/list` 查询这张表会返回 400。

`mysql.service` 运行 MySQL 8，监听本机 `127.0.0.1:3306`。应用配置在 `/etc/app-log-server/server.env` 和 `/etc/app-log-server/mysql.json`。凭据保存在运行机和归档机的受限目录。

## 恢复部署

- 安装 Node.js 22 或更新版本及 MySQL 8，执行 `npm ci`。
- 应用 [`schema.sql`](schema.sql) 创建日志库和表。四张日志表从空表开始。需要恢复 Chrome 脚本时，校验归档机上的 `tbl_chorme_js_list.sql`，确认包含表结构和 6 条记录。可以先还原完整脚本表，再应用 `schema.sql`。如果脚本表已经建好且为空，导入备份中的 `INSERT` 即可。
- 从归档机恢复连接配置。可以复制 [`.env.example`](.env.example) 设置 `MYSQL_CONFIG_FILE`，也可以填写 `MYSQL_USER` 和 `MYSQL_PASSWORD`。检查账号的主机范围和权限后运行 `npm start`。
- 配置反向代理和 HiPrint 站点。将 IIS 备份中的 `hiprint` 目录恢复到 `/srv/legacy/hiprint`，检查两个首页和引用的脚本、样式。Nginx 环境可参考 [代理配置示例](deploy/nginx.conf.example)。

## 大机箱归档

Windows 归档机使用两个计划任务。`AppLogServer Archive Tunnel` 将归档机的 `127.0.0.1:13306` 转发到 124 的 MySQL。`AppLogServer Archive` 从隧道读取云端日志，并将每个日志表周期写入本机 `logs_cloud_124_archive`。操作日志独立归档，原有本地 `logs` 库保留原表。旧 PM2 清理任务处于停用状态。

当前任务以 `D:\AppLogServerArchive\linux` 为 `ARCHIVE_DIRECTORY`，其中的 `archive.private.json` 保存源和目标配置，`archive-status.json` 记录最近一次对账的截止主键和行数。首次配置可从 [`archive.private.example.json`](archive.private.example.json) 建立连接文件。源账号需要读取数据和表结构的权限，目标账号需要在本机创建和写入独立归档库的权限。

`npm run archive` 按批读取源数据，写入并校验批次内容后保存断点。每轮按快照主键范围核对行数，表轮转前后的记录通过首条记录指纹关联。重装或切换时，先暂停旧入口写入或切到新入口，等当前任务完成最后一轮对账。

2026 年 12 月 15 日重装前，四类历史日志共 669,943 条在大机箱完成对账。最终验收记录在 `D:\AppLogServerArchive\cutover-final-check.json`，Chrome 脚本的独立 SQL 备份和核验清单也保存在该目录。
