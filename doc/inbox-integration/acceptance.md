# 隔离候选验收记录（续接）

结果：约定的正式本地验收已完成并经独立复核 PASS；Cloudflare 预览与生产尚未准入，生产未改动。

## 来源与隔离

- 公开 fork 基线 73d846c78fb68bb5fdde0f975586c88d3c5d8caf；上游 v3.6.1 标签 cd563237f6337b06bb539a3d88419507d1db052c，已只读核对。
- 独立 CloudMail 候选保留先前护栏 a82cca8、实现 0995205、复核记录 719351b。旧升级目录和原客户端工作树均未修改，无远程推送或部署。
- 先前“客户端源码不可取”的阻塞已解除：指定计算机上的准确源码只读核对成功，三个必要文件经私有 Library 传输，在公仓外建立独立私有候选。没有用其他远程版本代替，没有向本公仓加入私仓代码、测试或业务标识。
- 两侧仅运行本地 Miniflare/D1 合成环境。专用测试密钥每次内存随机生成、不输出。Worker 出站显式阻断，Miniflare cf:false 禁用默认元数据外联。

## 实测结果

公仓回归：local-validation.txt，13/13 PASS。运行 node scripts/validate-inbox-candidate.mjs。

- 真实 Worker 外部 /api 路由；默认关闭、HTTPS、固定 25 页长、账号隔离与规范参数拒绝、no-store。
- 实际 PostalMime/exported email handler 双邮箱 MIME 模拟投递，伪造 To 不改变账号隔离；成功登录、认证收件、R2 附件、出站计数零。测试桥仅在临时 bundle。
- 完整邮件行读取前后相同，unread 不改；邮箱无写入，安全元数据单独存储。
- 16 个同 nonce 跨两个 Worker 并发仅 1 个成功；64 个不同 nonce 60 个成功、4 个限流；旧时间戳保留完整限流窗口。
- 错签/缺头/过期/未来、方法/查询/nonce 篡改拒绝；认证失败不写安全存储；±60/61 秒刀口、安全存储故障关闭和到期清理。
- SAVING 小 ID（status=6）阻塞，不跳过待入库行，报告 X-Inbox-Blocked-Reason: pending_record 且 blocked 必须 hasMore=false；完成后 25 行稳定分页，nextAfter 精确等于最后返回 ID，空页不变；连续 >25 封已软删除记录（status=0, is_del=1）在 SQL 层跳过、不阻塞新邮件；超长或含 NUL 的异常外部邮件头清洗为 null 并通过 X-Inbox-Sanitized-Headers 报告，不锁死游标。
- 字段 UTF-8 字节限制 254/998/998、NUL 拒绝、null 保留、转义 JSON；旧秒数轮询生命周期、配置注入与缺参失败、脱敏及防覆盖检查。
- Worker 完整打包/运行；前端 Vite/PWA 构建成功（frontend-build.txt，源码未改变，先前构建仍适用）；git diff --check 通过。

公仓之外的实际客户端双边合同：7/7 PASS，原始结果与源码改动仅在私有交付。

- 编译实际 mail-watch.ts 副本，签名调用点新增 128 位随机 nonce、版本头、六行 v2 HMAC；原严格 v1 解析器字节未改。
- 实际 fetchCloudMailHeaderPage 调用真实 CloudMail Worker/D1；验证 25+5+空页、nullable 字段、账号隔离、精确游标和邮件零写入。
- 实际 syncCloudMailReplies 在 pending 小 ID 前停住、空阻塞页不前移，完成后继续；认证/结构错误保留原游标。
- 单独证实旧 v1 认证拒绝、nonce 篡改不消耗元数据、严格字段/UTF-8/JSON/160 KiB 限制，响应 version 仍为数字 1。
- 正式源码/依赖闭包已补齐，合同测试已移除模块协作者替身并直接导入实际模块与正式依赖，再次 7/7 PASS。部分错误游标场景仍使用内存 store 夹具，实际存储另由下述真实 Vault 测试覆盖。

正式项目本地验收（原始结果和私有代码仅保留私有交付）：精确 Node 26.13.0 与原 lockfile；原后端/前端 typecheck PASS、build:web PASS；两份受影响原测试文件整份执行 14/14 PASS；原 Chrome 配置/保存/立即同步用户入口 1/1 PASS；真实 AES-256-GCM/SQLite Vault 的随机合成密钥保存读取签名、新进程重启恢复游标、无明文泄漏、密文篡改拒绝 1/1 PASS。原源码、测试数据、浏览器用户目录与 Vault 均隔离，未打开现役密文库或连接真实邮箱。

既有空库初始化输出一次 auto_refresh_time 的 sql skip；前端有既有 Browserslist 和 chunk 大小提示，均不影响上述通过结果。测试启动曾因 Miniflare 默认元数据 HTTPS 访问被自动审批拦截；已定位其来源并显式 cf:false 去除外联，最新结果来自去除外联后的测试。

## 独立复核与上线边界

公开接口代码保持已审版本 7fc660723788135a25a512f71079cfbaf818eca9；本轮独立只读复核确认正式本地范围 PASS，未发现阻止候选交付的未关闭问题。审查者阅读准确来源/实现和原始结果，未重复运行测试。详见 independent-review.md。私有版本及源码证据仅保留私有交付。

尚未执行且确需专门授权：隔离 Cloudflare 预览与资源创建、真实 Email Routing、相应远端端上验收、真实邮箱起始位置查询、生产发布。本轮未创建云端资源、未启用线上 Harness/游标、未触碰现有凭据或生产流水线。没有声称全部无关测试或 Mac 桌面安装通过。

唯一下一步：协调方决定是否申请无生产绑定的 Cloudflare 隔离预览授权；得到授权后完成真实 Email Routing 和端上验收，再另请负责人批准真实起点只读核对与发布。默认不从 0 扫真实邮箱。故障先关开关，必要时回退 Worker，不回退邮箱数据库。
