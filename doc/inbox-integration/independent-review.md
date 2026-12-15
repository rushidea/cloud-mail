# 独立只读复核

审查者：independent_review（独立 agent，未参与实现）。绑定准确提交：09952056b276c33a486735dd5ab61f797ed079a8；审查时工作树干净。

安全代码复核：PASS，限本次候选范围。未发现尚未关闭、需要阻止交付的代码问题。整体上线：NOT_READY，不构成生产发布批准。

已关闭初审发现：

1. 候选 CI paths 漏纯前端变更：已覆盖 mail-vue/**。
2. 旧时间戳 nonce 过早清理会释放限流容量：已使用 max(接收时间,签名时间)+61，补对应并发回归。

复核确认：外部路径在剥除 /api 前验签；签名覆盖版本、方法、规范查询、时间戳、nonce；验签先于元数据写入；D1 单条语句与唯一主键执行共享原子占用；账号来自服务端私有配置；未完成记录阻塞游标；邮箱读取无写入；阻塞原因头仅含通用枚举；错误不返回内部详情。

已阅读测试实现与原始结果 13/13 PASS：实际 PostalMime/exported email handler 双邮箱 MIME 模拟投递、成功登录、认证收件、R2 附件、出站计数零；测试桥仅存在临时 bundle。前端构建记录成功。审查者没有重复运行作者测试，这些是经审阅的作者测试证据。

未完成的上线条件：指定 Harness 源码不可取，真实 v1 类型及双边 nonce 合同未核实；隔离云端预览、浏览器端、真实 Email Routing 验收未做。

关键文件 SHA-256：

- mail-worker/src/integrations/inbox-headers.mjs：e5d0aba18129a78f8f3d80c9434a734a97541ac6f241b3407769f9a855431160
- .github/workflows/inbox-candidate.yml：9e8770a50e41e369d0cc6600bab68f148b1ed085f23664c50a60f85e70cbbf4a
- mail-worker/test/inbox/candidate.test.mjs：718713cc7c30410914048cae1a200af92116680198d92681167d90130a89635c

审查全程只读，未修改文件、部署资源或访问生产数据。本记录随后仅添加文档，不修改受审代码。
