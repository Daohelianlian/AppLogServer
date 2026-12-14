# AppLogServer

App 日志 API 和 MySQL 归档任务。现有 NodeJsTools 单独部署，互不依赖。

## 云端 Linux

- 安装 Node.js 22 或更新版本及 MySQL 8，执行 npm ci。
- 对目标 MySQL 实例应用 schema.sql。四张日志表初始化为空，保持旧 App 的字段。恢复历史脚本时，先在归档机检查 tbl_chorme_js_list.sql 的哈希与 6 条源记录，按其中的 CREATE TABLE 和 INSERT 导入脚本。若 schema.sql 已建好这张空表，只执行 INSERT 部分，或在执行 schema.sql 前恢复脚本表。
- 从私有备份中恢复 MySQL 连接配置，复制 .env.example 为 .env，以及设置 MYSQL_CONFIG_FILE 或填写 MYSQL_USER 与 MYSQL_PASSWORD。按新环境核实账号的主机范围和权限。
- 执行 npm start。服务默认监听 127.0.0.1:3000。将 log.daohelianlian.online 的原接口反向代理到该端口。旧 App 继续 POST /log/add，支持最初的表名和大写写法。
- POST /log/list 需要 ADMIN_LOG_TOKEN 和 Authorization: Bearer，输入 tableName 和 limit。查询兼容性有变化，旧服务接受的任意 SQL 不属于新版接口。GET /health 会验证数据库连接。
- deploy/nginx.conf.example 包含旧 8989 静态站点的监听示例。站点根目录放 IIS 备份的 hiprint 文件夹内容，包含两个 HTML 文件和 assets 子目录。沿用原公网 IP，放通原端口，再检查首页、脚本与 CSS。

## 归档任务

将 archive.private.example.json 复制为 ARCHIVE_DIRECTORY 下的 archive.private.json，填写源、目标的 MySQL 配置。源用户只需选择数据和读取表结构的权限。目标用户需能在本地创建和写入独立归档库。正式环境密码、备份和运行状态文件留在运行机。

执行 npm run archive。任务按批次读取源数据，每批写入及内容核对成功后同时保存断点。每轮对账比较源和归档表在快照主键范围内的行数。源表按批次读取短事务，轮转前后的表通过首条记录指纹关联。按分代写入 logs_cloud_124_archive，现有本地 logs 表保留原位。归档任务不会写源表或删除云端内容。

归档目录中的 archive-status.json 保存最后一次核对的截止主键和行数。每个日志表持续有新数据时，重装窗口需要先暂停或切换旧入口的写入，再做一轮最终对账。已有任务在运行时可等待它完成新一轮，避免同时启动第二个归档任务。首次复制或切换后，分别核对四张日志表、脚本表备份及连接配置。

当前 Windows 归档机正在使用 D:\AppLogServerArchive，任务名为 AppLogServer Archive。旧 PM2 自动删表任务已停止。恢复旧任务前需确认它的清理逻辑。
