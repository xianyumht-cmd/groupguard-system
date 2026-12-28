# 验收记录

使用隔离数据库、虚拟商品和本地 OneBot 回环。生产侧只读。现装手机助手的两种渠道通知记录已核对。新版 APK 未覆盖安装，销售实例的真实交易由所有者另行验收。

在插件目录 npm ci 后复测。运行时测试需 ws，浏览器测试需 Playwright 和 Chromium，TLS 测试需 OpenSSL。临时测试依赖可由 NODE_PATH 指向独立工具目录。

```sh
npm test
npm run build
npx tsc -p tsconfig.lint.json --noEmit
node --experimental-strip-types --import ./scripts/register-ts-loader.mjs scripts/verify-sales-consultation.mjs
node --experimental-strip-types scripts/verify-sales-orders.mjs
node --experimental-strip-types scripts/verify-sales-device.mjs
node --experimental-strip-types --import ./scripts/register-ts-loader.mjs scripts/verify-sales-hosting.mjs
node --experimental-strip-types scripts/sales-extract.mjs --test
node scripts/verify-sales-webui.mjs
node scripts/verify-sales-runtime.mjs
```

- 本地原回归 36/36，构建通过。订单并发、故障恢复、TLS 配对、重放拒绝、模型回退、关停后履约和在线备份恢复通过。性能数字见 PERFORMANCE.md。
- 启动独立编译 worker 和模拟 WS 验证非目标无销售库、目标默认关闭、权限与跨站拒绝、下单去重、核账、私聊回执与报表。未向真实客户发消息。
- Chromium 在 1280 与 390 像素宽度验证 14 面板与创建商品、补货、启停、问答审核和锁定。使用真实本地 HTTP 服务和 SQLite，QQ 状态为模拟值。
- DeepSeek 官方模型列表与单次虚拟问题分类通过。只验证固定候选选择，不据此推断真实客服准确率或费用。
- 真实付款、待机、主号收发、人工消息识别、B 机长期资源曲线及正式升级回滚没有完成。见 IMPLEMENTATION_STATUS.md。
