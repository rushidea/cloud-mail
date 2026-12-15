# 隔离候选验收记录（续接）

结果：CloudMail 及实际 Harness 请求副本已完成本地合同对接；整体仍 NOT_READY，生产未改动。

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
- SAVING 小 ID 阻塞，不跳过待入库行；blocked 必须 hasMore=false；完成后 25 行稳定分页，nextAfter 精确等于最后返回 ID，空页不变；异常/已删记录停住并报告通用原因。
- 字段 UTF-8 字节限制 254/998/998、NUL 拒绝、null 保留、转义 JSON；旧秒数轮询生命周期、配置注入与缺参失败、脱敏及防覆盖检查。
- Worker 完整打包/运行；前端 Vite/PWA 构建成功（frontend-build.txt，源码未改变，先前构建仍适用）；git diff --check 通过。

公仓之外的实际客户端双边合同：7/7 PASS，原始结果与源码改动仅在私有交付。

- 编译实际 mail-watch.ts 副本，签名调用点新增 128 位随机 nonce、版本头、六行 v2 HMAC；原严格 v1 解析器字节未改。
- 实际 fetchCloudMailHeaderPage 调用真实 CloudMail Worker/D1；验证 25+5+空页、nullable 字段、账号隔离、精确游标和邮件零写入。
- 实际 syncCloudMailReplies 在 pending 小 ID 前停住、空阻塞页不前移，完成后继续；认证/结构错误保留原游标。
- 单独证实旧 v1 认证拒绝、nonce 篡改不消耗元数据、严格字段/UTF-8/JSON/160 KiB 限制，响应 version 仍为数字 1。
- 测试使用明确替身提供无关的隐私清理、错误类、公网地址判断，以及内存 vault/store；没有运行完整原应用、通知业务或真实密文库。原采购与浏览器测试中的相关签名断言已更新，但原整套测试未执行。

既有空库初始化输出一次 auto_refresh_time 的 sql skip；前端有既有 Browserslist 和 chunk 大小提示，均不影响上述通过结果。测试启动曾因 Miniflare 默认元数据 HTTPS 访问被自动审批拦截；已定位其来源并显式 cf:false 去除外联，最新结果来自去除外联后的测试。

## 独立复核与上线边界

本轮独立只读复核绑定准确公开提交 7fc660723788135a25a512f71079cfbaf818eca9：候选安全代码 PASS，整体上线 NOT_READY；13/13 与私有侧 7/7 原始证据已经审阅，审查者未重复运行测试。详见 independent-review.md。

尚未完成：完整 Harness 在其正式依赖/Node 组合的类型检查与原测试、真实 vault 集成；隔离云端预览、浏览器端联调、真实 Cloudflare Email Routing。本轮未创建云端资源、未查询真实起点、未启用线上 Harness/游标、未触碰现有凭据或生产流水线。

唯一下一步：独立复核当前两侧候选 → 在独立完整 Harness 候选完成正式运行环境回归 → 专门授权后做无生产绑定的云端预览与端上验收 → 另请 Peter 批准发布及起点只读确认。默认不从 0 扫真实邮箱。故障先关开关，必要时回退 Worker，不回退邮箱数据库。
