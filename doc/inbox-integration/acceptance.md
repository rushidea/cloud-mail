# 隔离候选验收记录

结果：本地实现与合成验收完成；Harness 真实合同与端上预览未验证，因此未达到上线准入。生产未改动。

## 版本与隔离

- 公开 fork HEAD/main 两次只读比对均为 73d846c78fb68bb5fdde0f975586c88d3c5d8caf。
- 已通过 git ls-remote 核对 maillab/cloud-mail 的 v3.6.1 标签为 cd563237f6337b06bb539a3d88419507d1db052c。
- 全新目录 cloudmail-inbox-candidate，本地分支 candidate/inbox-headers-v2；没有修改旧升级工作目录或 Mac 工作树，没有推送任何远程引用。
- 护栏先独立提交 a82cca8，随后实现/合同/测试提交。所有新增配置值仅本地合成；专用测试密钥每次运行内存生成，未写入产物。
- Miniflare 使用完整实际 Worker bundle，两个 Worker 共享本地 D1 安全表；另一个隔离本地数据库用于成功登录与真实收件 handler。D1/KV/R2 均由测试程序以合成名称创建，本地出站 service 显式阻断。未读取生产邮箱、生产 D1 或现有凭据，未创建 Cloudflare 资源。

## 实测 PASS

原始结果见 local-validation.txt：13 tests / 13 pass / 0 fail。运行命令：node scripts/validate-inbox-candidate.mjs。

- 真正 Worker fetch 外部 /api 路径，不绕过原始入口；默认关闭、HTTPS、方法与参数限制、账号映射校验、拒绝跨邮箱、no-store。
- 真实 PostalMime/收件 handler 模拟两次 MIME 投递，信封目标为两个合成账号，To 故意伪造；接口只返回配置账号。使用测试桥调用 exported email handler，测试桥仅存在临时 bundle，不进入生产源码。没有发真实 SMTP 邮件，尚未验证 Cloudflare 边缘 Email Routing。
- 本地成功登录、认证收件列表、实际 R2 附件读取；本次运行出站请求计数为 0。
- 多次读取前后完整邮件行相同，包含 unread；只允许安全元数据写入。
- 跨两个 Worker 实例同时重放同一 nonce 16 次，仅 1 次成功，15 次拒绝；64 个不同 nonce 同时请求，60 次成功、4 次限流。
- 签名缺失/错误/版本不符/nonce 改动、过期和过远未来、查询篡改拒绝；认证失败不新增安全记录。独立 Node HMAC 向量验证外部路径与六行明文，不只依赖共用签名函数。
- 确定性时钟检查 ±60 秒接受到存储阶段，±61 秒在认证阶段拒绝；旧时间戳元数据仍保留接收后的完整 61 秒限流窗口；过期清理不清有效边界。安全绑定缺失、表丢失、存储异常失败关闭且无内部错误详情。
- SAVING 较小 ID 阻塞水位、完成后逐页 id ASC、稳定分页、不会跨过未完成/已删/异常行；阻塞原因通过无业务数据的响应头报告。
- 引号、反斜线和换行 escaped JSON 单次严格解析，额外字段/错误结构拒绝。
- 旧秒数轮询避免重入、启停、原设置、生命周期 hooks；配置注入成功、缺参失败并移除旧生成配置；常见敏感字面量检测与定制文件锁定通过。
- 前端 Vite/PWA 构建成功，原始输出 frontend-build.txt；Worker 整体 esbuild 打包并由 workerd 实际运行成功。git diff --check 通过。

现有初始化代码对不存在的 auto_refresh_time 列输出 sql skip；该条是本地空库初始化的既有容错日志，13 项用例仍通过。前端存在既有 Browserslist 数据过旧与 bundle 大小提示，构建 exit 0；本轮不扩大范围升级依赖。

## 独立审查

已请求独立只读 reviewer（未参与实现）。初审发现 CI 漏前端 paths 和旧时间戳过早清理影响限流，两项已修复并补测试。最终提交 09952056b276c33a486735dd5ab61f797ed079a8 安全代码复核 PASS（限候选范围）；整体上线 NOT_READY。详见 independent-review.md，作者自测不替代独立复核。

## NOT_VERIFIED / BLOCKED

- 私仓连接器确认仓库存在，但指定提交、指定分支均 404，harness 分支分页检索也未发现指定工作树对应远程分支。未读取其他版本代替，也未把私仓内容或业务标识带入公仓。
- v1 schema 的准确类型（version、blocked、emailId 等）未从指定 Harness 源码核实；当前客户端是独立协议候选，不是实际 Harness 改动。原界面、密文库、每 60 秒轮询和游标持久化未联调，不能标兼容通过。
- 未创建/部署隔离云端预览；浏览器端登录、收件、附件、自动刷新与真实 Cloudflare Email Routing 端到端验收未做。本地 API、handler、构建与合成时钟测试不能替代端上证据。
- 未查询真实邮箱起始游标，未上线、未启用 Harness、未修改已有凭据、Webhook、登录签名密钥、安全设置或线上流水线。候选 GitHub workflow 只作为文件交付，未触发远程 CI。

## 继续路径

协调方获取准确可读取的 Harness ref 或必要三个文件 → 建独立 Harness 候选并补双边合同测试 → 复核准确提交 → 经专门授权准备无生产绑定的云端预览并做端上验收 → 另请 Peter 批准上线与起点只读核对。保留旧 Worker，故障先关开关，必要时回退 Worker；不回退邮箱数据库。缺少源码/预览授权期间，保持当前候选可审，不启用生产。
