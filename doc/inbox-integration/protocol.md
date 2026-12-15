# 邮件头协议候选与交付边界

状态：真实客户端源文件已在原计算机只读核实；实际客户端的独立私有副本已接入 v2 nonce。严格 v1 响应解析器未修改，双边合同测试通过。私仓源码、测试、业务标识与来源证据仅保留于公仓之外的私有交付，公仓只记录通用协议与合成验收。本地合同测试不等于完整 Harness 应用或端上验收。

## 认证版本 inbox-hmac-v2

GET /api/integrations/inbox-headers，HTTPS，原始外部路径必须保留 /api；旧入口剥前缀之前处理。仅接受 after、limit、mailbox，各出现至多一次。after 必填，为不小于对应邮箱运行时起点的非负安全整数；limit 可省略（25），指定时只能为 25，以满足 v1 固定页长合同。单邮箱配置时 mailbox 可省略（指定时必须匹配）；多邮箱白名单配置（`INBOX_HEADERS_MAILBOXES`）时 mailbox 必填且必须在白名单内，每个绑定严格按服务端 `account_id` 隔离，无法越权访问未授权账号。其他参数拒绝。

规范查询：按 ASCII 参数名排序，键和值 RFC3986 编码（空格 %20，保留字符大写百分号编码），以 & 连接。请求原查询必须与规范串完全相等，拒绝重复键、非规范数字、换序与其他编码变体。

四个请求头：X-Inbox-Version=inbox-hmac-v2、X-Inbox-Timestamp（Unix 秒十进制）、X-Inbox-Nonce（至少 128 位随机，22..64 个 base64url 字符，无填充）、X-Inbox-Signature（小写 hex HMAC-SHA256）。密钥为 32 字节随机值的小写 hex 表示，HMAC 使用 hex 解码后的原始字节。密钥只存 Worker Secret / Harness AES-256-GCM 密文库；本地测试每次新生成、不输出，不能使用生产密钥。

签名明文是以下六行 UTF-8，以 LF 连接，末尾无 LF：

```
inbox-hmac-v2
GET
/api/integrations/inbox-headers
<canonical query without ?>
<timestamp>
<nonce>
```

时间有效条件 abs(serverUnixSeconds-timestamp)<=60；固定长度验签交给 WebCrypto verify，无 JavaScript 字符逐一提前退出比较。验签成功之前不写任何存储。每次重试都生成新 nonce，禁止重用签名请求。

## 共享原子防重放

新增 inbox_security_db：必须单独隔离的 D1 安全元数据数据库，不得绑定邮箱 db。迁移只包含 nonce hash、接收秒数、过期秒数及索引，不含邮箱信息。可通过部署构建变量 INBOX_SECURITY_D1_NAME 与 INBOX_SECURITY_D1_ID 注入到 `mail-worker/scripts/render-deploy-config.mjs` 生成独立 `inbox_security_db` 绑定（脚本会在两库同名或同 ID 时直接失败退出）；部署前仍须人工核对两个 binding 指向不同数据库，运行时对象不等检查不能替代数据库 ID 核对。

读使用 first-primary session；唯一主键和单条 INSERT..SELECT..ON CONFLICT..RETURNING 原子占用 nonce，并将同一全局凭据的滚动 60 秒窗口限制为最多 60 次。不是 KV 读后写，也不是进程内集合。过期时间=max(接收时间,签名时间)+61 秒，覆盖未来偏差和旧时间戳的完整限流窗口；清理只删 expires_at<=now。每个通过认证的请求驱动清理；无请求时到期行可暂存，下次认证请求清理。不使用定时任务或改已有 cron。元数据不可用即 503；占用冲突或限流统一 429，不返回 nonce/签名。请求通过后邮箱读取失败，nonce 仍被占用，客户端换新 nonce 重试。

## 只读游标及响应候选

响应合同：version 必须数字 1；mailbox 为绑定邮箱；nextAfter 为安全整数；blocked/hasMore 为布尔；emails 最多 25 行；每行只有 emailId（递增正安全整数）、sendEmail/messageId/inReplyTo（各为字符串或 null）。字节上限分别 254/998/998，禁止 NUL。null 原样保留。nextAfter 必须等于最后返回 ID；空页等于请求 after。hasMore 为 true 时必须非 blocked 且恰好 25 行。认证 v2 不改变响应 version=1。真实客户端采用致命 UTF-8 解码、单次 JSON.parse、160 KiB 大小限制和严格字段校验，不 eval、不 unescape、不二次解析。实际解析器已核实且保持原样。

查询绑定私有配置的 account_id，校验账号当前正常、未删除且邮箱规范化后匹配配置；绝不从可伪造的 To 头判定隔离。只选 type=0 且处于活跃收件（status=0 AND is_del=0）或正在落盘写入中（status=6）的记录，id ASC，limit+1 单次快照。先看到 in-flight SAVING（status=6）行时停住，不越过；nextAfter 仅推进到最后已返回行，blocked=true 且 hasMore=false，响应头 X-Inbox-Blocked-Reason 返回 pending_record，等待下次正常周期重试，若异常持续则由客户端显示阻塞告警供人工核对。已完成并由用户软删除的旧邮件（status=0 AND is_del!=0）及非收件记录（如 status=7）在 SQL 层直接跳过，不会阻塞后续邮件；外部超长或含 NUL 的异常邮件头字段在服务端清洗为 null（并通过响应头 X-Inbox-Sanitized-Headers 报告数量），严格维持 v1 六键响应与字节上限，避免异常外信造成永久游标死锁。

安全前提：原收件流程先原子分配自增 ID、SAVING 行随后完成；数据库读取使用 primary；不允许导入较小主键、事后改 account_id/type 或恢复已越过的历史行。常规新插入获得更大 ID。若后续上游改变这些前提，先停用并重审；只读游标不可能推断尚未分配 ID 的未来记录。外部 SMTP 到达时刻不用于游标。

运行时私有键：INBOX_HEADERS_ENABLED（必须字符串 true，默认关闭）、INBOX_HEADERS_SECRET，以及多邮箱 JSON 白名单 `INBOX_HEADERS_MAILBOXES`（1..20 条 `{ accountId, mailbox, minAfter }`，不可重复 `accountId` 或 `mailbox`；亦向下兼容单邮箱键 INBOX_HEADERS_ACCOUNT_ID / INBOX_HEADERS_MAILBOX / INBOX_HEADERS_MIN_AFTER）。不得将真实值写进公仓配置或前端。部署模板保持原样，未注入新真实绑定。错误无 SQL/数据详情，全部响应 no-store；接口不写邮件、不改已读、不触发出站，不使用登录密钥或 Webhook 密钥。按凭据限流发生在认证后，未认证流量仍需要入口平台的基础抗滥用能力；本轮不改线上安全设置。

## 上线前动作与回退

1. 已完成准确源码核对、真实请求接入、正式依赖/Node 下原项目类型检查与前端构建、受影响原测试、真实加密 Vault 重启回归及本地浏览器入口；独立复核本地范围 PASS。原始私有证据另包保留，不向公仓加入私有源码或业务信息。
2. 经专门授权后才创建无生产绑定的隔离候选预览，核对 D1/KV/R2/Secret 与生产全隔离，在端上完成登录、收件、附件、自动刷新和接口验收。本次端上预览未执行。
3. 独立审查绑定准确提交，关闭 findings。另请负责人批准生产发布。
4. 仅获批后只读确认用户选择的起始位置，核对是否有未完成的较小 ID；不默认从 0 扫真实邮箱。本轮 MIN_AFTER=0 仅用于合成投递实例。
5. 保留旧 Worker。故障先关开关；必要时回退 Worker，不回退邮箱数据库，不擅自改线上 Harness 或游标。
