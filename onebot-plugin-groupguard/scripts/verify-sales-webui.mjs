/** Run from plugin root after installing Playwright and Chromium as in WebUI CI. */
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { buildSync } from 'esbuild';

const { chromium } = createRequire(import.meta.url)('playwright');
import { createServer } from 'node:net';
const code = buildSync({
  stdin: {
    contents: [
      "export {startSnowLumaAdminServer} from './standalone/admin/server'",
      "export {bindSales,sales,closeSales} from './sales/hosting'",
    ].join('\n'),
    resolveDir: join(process.cwd(), 'src'),
  },
  packages: 'external',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  logLevel: 'error',
}).outputFiles[0].text;
const browser = await chromium.launch();
const dir = mkdtempSync(join(tmpdir(), 'gg-sales-webui-'));
let server, runtime;
const previous = process.cwd();
try {
  process.chdir(dir);
  const bundle = {};
  new Function('module', 'require', '__dirname', '__filename', code)(
    bundle,
    createRequire(import.meta.url),
    dir,
    join(dir, 'test.cjs'),
  );
  runtime = bundle.exports;
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  for (const key of Object.keys(process.env)) if (key.startsWith('GG_RECEIPT_')) delete process.env[key];
  const token = randomBytes(32).toString('hex');
  process.env.GG_SALES_TOKEN = randomBytes(32).toString('hex');
  process.env.GG_SALES_KEY = randomBytes(32).toString('hex');
  process.env.GG_SALES_QQ = '111111';
  const sent = [];
  runtime.bindSales(dir, '111111', {
    online: () => true,
    call: async (action, payload) => {
      sent.push({ action, payload });
      return { message_id: sent.length };
    },
  });
  const app = runtime.sales();
  server = runtime.startSnowLumaAdminServer({
    ctx: {},
    dataDir: dir,
    workDir: dir,
    host: '127.0.0.1',
    token,
    port,
  });
  const errors = [];
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (dialog) => (dialog.type() === 'confirm' ? dialog.accept() : dialog.dismiss()));
  const endpoint = server.url + '/api/sales';
  const unauthorized = await page.request.post(endpoint, { data: { action: 'state' } });
  assert.equal(unauthorized.status(), 401);
  await page.goto(server.url + '/sales.html?token=' + token);
  assert.equal(await page.locator('.gg-nav a[href="/sales.html"]').count(), 1);
  const home = await page.request.get(server.url + '/');
  assert.match(await home.text(), /id="salesLink" href="\/sales.html"/);
  const denied = await page.request.post(endpoint, {
    headers: { origin: 'https://example.invalid', 'x-sales-token': process.env.GG_SALES_TOKEN },
    data: { action: 'state' },
  });
  assert.equal(denied.status(), 403);
  assert.equal(
    (await page.request.post(server.url + '/api/sales', { data: { action: 'state' } })).status(),
    403,
  );
  const desk = page.locator('#desk');
  async function capture(name) {
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    if (process.env.GG_UI_CAPTURE) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: join(process.env.GG_UI_CAPTURE, 'sales-qa-' + name + '.png'), fullPage: true });
    }
  }
  await desk.locator('input').fill(process.env.GG_SALES_TOKEN);
  await desk.locator('button').click();
  const menu = desk.locator('.links button');
  const click = (name) => desk.getByRole('button', { name, exact: true }).click();
  const ready = () => page.waitForSelector('#desk:not([inert]) .links');
  await ready();
  assert.equal(await menu.count(), 14);
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (let i = 0; i < 14; i++) {
      const item = menu.nth(i);
      const label = await item.textContent();
      await item.click();
      await ready();
      assert.equal(await desk.locator('h2').textContent(), label);
      assert.equal(
        await page.evaluate(
          () =>
            document.body.scrollWidth <= innerWidth &&
            document.querySelector('#sales').scrollWidth <= document.querySelector('#sales').clientWidth,
        ),
        true,
        label,
      );
      if (process.env.GG_UI_CAPTURE && [0, 2].includes(i)) {
        await page.screenshot({
          path: join(process.env.GG_UI_CAPTURE, 'sales-qa-' + width + '-' + i + '.png'),
        });
      }
    }
  }
  await click('商品管理');
  await desk.getByText('新增商品', { exact: true }).click();
  for (const [name, value] of Object.entries({
    id: 'sku1',
    name: '<img src=x>',
    price: '300',
    minPrice: '300',
  })) {
    await desk.locator('[name="' + name + '"]').fill(value);
  }
  await desk.locator('[name=suffixMin]').fill('1');
  await desk.locator('[name=suffixMax]').fill('99');
  assert.match(await desk.innerText(), /单件应付 ¥3.01 ～ ¥3.99，两件合计 ¥6.01 ～ ¥6.99/);
  await capture('price');
  assert.equal(await desk.locator('[name=test]').inputValue(), 'false');
  await desk.locator('[name=test]').selectOption('true');
  await desk.locator('[name=enabled]').selectOption('true');
  await click('保存');
  await ready();
  assert.equal(await desk.locator('img').count(), 0);
  assert.equal(app.admin('products')[0].name, '<img src=x>');
  await click('编辑');
  assert.equal(await desk.locator('[name=test]').inputValue(), 'true');
  assert.equal(await desk.locator('[name=suffixMax]').inputValue(), '99');
  await desk.locator('[name=suffixMin]').fill('0');
  await desk.locator('[name=suffixMax]').fill('0');
  await desk.locator('[name=name]').fill('体验卡');
  await click('保存');
  await ready();
  assert.match(await desk.innerText(), /【测试商品】体验卡/);
  await click('库存');
  await ready();
  await desk.locator('textarea').fill('UI-TEST-ONLY-00001');
  await click('预览导入');
  await click('确认入库');
  await ready();
  assert.equal(app.admin('products')[0].stock, 1);
  assert.equal((await desk.innerText()).includes('UI-TEST-ONLY'), false);
  await click('支付管理');
  await ready();
  assert.match(await desk.innerText(), /仅发送文字收款指引/);
  assert.equal(await desk.locator('[name=sendQr]').inputValue(), 'false');
  await desk.locator('[name=mode]').selectOption('NOTICE_AUTO');
  await click('保存收款设置');
  await ready();
  assert.equal(app.admin('state').config.mode, 'NOTICE_AUTO');
  await desk.locator('[name=mode]').selectOption('MANUAL');
  await desk.locator('[name=sendQr]').selectOption('true');
  await desk.locator('[name=wechat]').fill('仅供本地测试');
  await desk.locator('[name=alipay]').fill('支付宝测试文字');
  await click('保存收款设置');
  await ready();
  assert.equal(app.admin('state').config.sendQr, true);
  assert.equal(app.admin('state').health.qr, false);
  await capture('payment');
  await click('AI 客服');
  await ready();
  assert.match(await desk.innerText(), /脱敏后的客户问题/);
  assert.match(await desk.innerText(), /预算预留/);
  assert.deepEqual(await desk.locator('[name=style] option').allTextContents(), ['简洁', '亲切']);
  await desk.locator('[name=style]').selectOption('亲切');
  await click('保存客服配置');
  await ready();
  assert.equal(app.admin('state').config.style, '亲切');
  await click('开启托管');
  await ready();
  assert.equal(app.admin('state').enabled, true);
  assert.match(await desk.innerText(), /正在接待/);
  const question = '商品可在平板上使用吗';
  await app.message({
    self_id: '111111',
    user_id: '222222',
    message_id: 1,
    post_type: 'message',
    message_type: 'private',
    message: question,
  });
  assert.equal(app.admin('sessions')[0].question, question);
  await click('客户会话');
  await ready();
  await click('整理答复');
  await desk.locator('[name=answer]').fill('请先核对系统版本');
  await click('提交待审核');
  await ready();
  const [draft] = app.admin('knowledge');
  assert.equal(draft.enabled, false);
  assert.equal(draft.answer, '请先核对系统版本');
  assert.equal(draft.question, question);
  app.admin('article', {
    title: '平板兼容性',
    question: '支持什么设备',
    aliases: ['商品可在 平板上使用吗？'],
    answer: '请核对设备清单',
    enabled: false,
  });
  app.admin('article', { title: '教程', question: '怎么下载', answer: '查看教程', enabled: false });
  await click('知识库');
  await ready();
  assert.match(await desk.innerText(), /发现 1 个跨条目重复问法/);
  await desk.getByLabel('查找问法冲突').selectOption('0');
  assert.equal(await desk.locator('tbody tr').count(), 2);
  await desk.locator('input[type=search]').fill('支持什么设备');
  assert.equal(await desk.locator('tbody tr').count(), 1);
  await click('编辑');
  assert.match(await desk.innerText(), /问法冲突 · /);
  await capture('conflict');
  await desk.locator('[name=aliases]').fill('适用设备类型');
  assert.doesNotMatch(await desk.innerText(), /问法冲突 · /);
  await click('取消编辑');
  await app.message({
    self_id: '111111',
    user_id: '333333',
    message_id: 2,
    post_type: 'message',
    message_type: 'private',
    message: '购买 sku1 1',
  });
  const [order] = app.admin('orders');
  assert.equal(order.channel, 'any');
  const reply = sent.find((x) => String(x.payload.user_id) === '333333');
  assert.equal(reply.action, 'send_private_forward_msg');
  assert.equal(reply.payload.messages.flatMap((n) => n.data.content).some((s) => s.type === 'image'), false);
  assert.match(JSON.stringify(reply.payload.messages), /仅供本地测试/);
  await click('订单管理');
  await ready();
  assert.match(await desk.innerText(), /微信或支付宝/);
  assert.match(await desk.innerText(), /【测试订单】体验卡/);
  await click('核账');
  const actual = desk.locator('[name=channel]');
  assert.equal(await actual.inputValue(), '');
  assert.equal(await actual.evaluate((el) => el.checkValidity()), false);
  await capture('reconcile');
  await actual.selectOption('alipay');
  await desk.locator('[name=reference]').fill('UI-TEST-REFERENCE-ONLY');
  await desk.locator('[name=amount]').fill(String(order.amount));
  await click('确认到账');
  await ready();
  assert.equal(app.admin('orders')[0].paidChannel, 'alipay');
  assert.match(await desk.innerText(), /实收 · 支付宝/);
  await click('营业统计');
  await ready();
  const report = app.admin('report');
  assert.equal(report.testPaid, 1);
  assert.equal(report.testAmount, order.amount);
  assert.equal(report.today, 0);
  assert.equal(report.total, 0);
  assert.equal(report.session, 0);
  assert.equal(report.paid, 0);
  assert.equal(report.sales.length, 0);
  const metric = (name) => desk.locator('.numbers > div').filter({ hasText: name }).locator('strong');
  assert.equal(await metric('测试成交单数').innerText(), '1');
  assert.equal(await metric('测试成交金额').innerText(), '¥' + Math.trunc(order.amount / 100) + '.' + String(order.amount % 100).padStart(2, '0'));
  assert.equal(await metric('累计成交').innerText(), '¥0.00');
  await capture('test-report');
  const hour = new Date().getHours();
  const time = (n) => String((hour + n) % 24).padStart(2, '0') + ':00';
  app.admin('save', { from: time(2), to: time(3) });
  await click('刷新');
  await ready();
  assert.match(await desk.innerText(), /等待接待时段/);
  await click('停止接待');
  await ready();
  assert.equal(app.admin('state').enabled, false);
  await click('锁定');
  assert.equal(await desk.locator('input[type=password]').count(), 1);
  assert.deepEqual(errors, []);
  console.log(
    'Sales WebUI passed 14 panels on desktop/mobile and product, stock, payment settings, start, AI settings, review drafts, conflict search, QR fallback settings, payment channel, test revenue exclusion, schedule, stop, lock.',
  );
} finally {
  await server?.close();
  runtime?.closeSales();
  process.chdir(previous);
  await browser.close();
  rmSync(dir, { recursive: true, force: true });
}
