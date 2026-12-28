# 销售托管边界

独立 SnowLuma 服务在登录身份匹配后加载 Hosting。其 SQLite 位于 GROUPGUARD_DATA_DIR，按 QQ 独立命名，使用 WAL、FULL 同步。迁移入口为 src/sales/orders.ts 的 Orders 构造事务与 hosting.ts 的幂等建表。so_identity 记录版本与密钥校验，旧群管库不变。凭据不符时拒绝打开。新库从关闭、人工核账开始。

- 入口只接收有消息 ID 的入站消息。群要求显式 @，私聊使用客户自身身份。账号连接、登录代次、定期 get_status 和名单共同限制应答。最多 8 位客户同时处理，各自最多排队 4 条短消息，过载丢弃。相同消息 ID 去重。OneBot 消息编号保留符号，正负同值是两条不同消息，撤回沿用原编号。账号和群号继续独立校验。交付采用 OneBot 原始 text 段，避开翻译与模板修改卡密，间隔至少 950ms，要求返回 message_id。
- 托管配置、知识候选、暂存商品上下文与用量同库持久化。普通对话不保存全文。待补充问题只保留脱敏短句。AI 只能给出公开候选的序号，拒绝其他字段。提示词见 src/sales/advisor.ts 的 prompt。模型不能调用操作接口。超时和异常保留预算占用，实际返回的 Token 分开统计。
- 每十秒检查待履约和过期订单，每十分钟分批清理过期会话、消息索引、审计与用量。交易、支付和已售库存不随普通清理删除。磁盘剩余低于 128 MiB 拒绝新单。待人工事项、交易数据和备份需要运营维护。
- 后台 POST /api/sales 使用已有管理员身份和 X-Sales-Token，JSON 为 {action,p}，返回 {success,data} 或 {success:false,error}。同源检查、600000 字节上限，每分钟最多 180 次。state/save/start/stop/emergency 管理接待，products/product、preview/import、cards/disable 管理商品和库存，orders/confirm/reject/note/refund/resend 管理履约，report/audit/payments 查看报告，sessions/pause、knowledge/article/learn/draft 管理会话知识。device.status/pair/revoke 对应操作名都以 device. 开头。通知入口仅在独立 TLS 服务。
- 支付事务和例外见 PAYMENT_VERIFICATION.md。原群管命令与游戏查询协议未扩展。
