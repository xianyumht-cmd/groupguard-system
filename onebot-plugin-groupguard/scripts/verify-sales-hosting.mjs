import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { bindSales, closeSales, sales } from '../src/sales/hosting.ts';
import { Advisor, defaults, inHours, candidate, validate } from '../src/sales/advisor.ts';

delete process.env.GG_RECEIPT_HOST;
const dir = mkdtempSync(join(tmpdir(), 'gg-sales-'));
const self = '111111',
  user = '222222';
let online = true,
  seq = 0;
const sent = [];
const link = {
  online: () => online,
  call: async (action, p) => {
    sent.push({ action, p });
    return { message_id: sent.length };
  },
};
const event = (text, extra = {}) => ({
  self_id: self,
  user_id: user,
  message_id: ++seq,
  post_type: 'message',
  message_type: 'private',
  message: text,
  ...extra,
});
const orig = globalThis.fetch;
try {
  process.env.GG_SALES_QQ = self;
  process.env.GG_SALES_KEY = randomBytes(32).toString('hex');
  process.env.GG_SALES_TOKEN = randomBytes(32).toString('hex');
  bindSales(dir, '333333', link);
  assert.equal(sales(), undefined);
  assert.deepEqual(readdirSync(dir), []);
  bindSales(dir, self, link);
  const h = sales();
  assert.equal(await h.message(event('购买 A 1 微信')), false);
  assert.throws(() => h.admin('start'));
  assert.throws(() => h.admin('notify', {}));
  assert.throws(() => h.admin('save', { endpoint: 'https://api.deepseek.com.example.org' }));
  assert.throws(() => h.admin('save', { mode: 'VERIFIED_AUTO' }));
  h.admin('save', { scope: 'both', wechat: '测试指引', apiKey: 'sk-' + randomBytes(24).toString('hex') });
  assert(!JSON.stringify(h.admin('state')).includes('sk-'));
  h.admin('product', { id: 'S1', name: '虚拟年卡', price: 2500, aliases: ['年费'], enabled: true });
  h.admin('import', { sku: 'S1', text: 'SYNTHETIC-CARD' });
  h.admin('learn', { text: '如何安装\t打开安装向导\n密码\t禁止导入' });
  assert.equal(h.admin('knowledge').length, 1);
  assert.equal(h.admin('knowledge')[0].enabled, false);
  h.admin('start');
  for (const e of [
    event('在家吗'),
    event('商品', { user_id: self }),
    event('商品', { self_id: '999999' }),
    event('商品', { post_type: 'message_sent' }),
    event('商品', { message_type: 'group', group_id: '444444' }),
    event('/商品'),
  ])
    assert.equal(await h.message(e), false);
  await h.message(
    event(
      [
        { type: 'at', data: { qq: self } },
        { type: 'text', data: { text: '购买 S1 1 微信' } },
      ],
      { message_type: 'group', group_id: '444444' },
    ),
  );
  assert.equal(sent[0].action, 'send_group_forward_msg');
  assert.equal(sent[0].p.group_id, 444444);
  assert.equal(sent[0].p.messages.length, 1);
  assert(!JSON.stringify(sent).includes('测试指引'));
  assert.equal(h.admin('orders').length, 0);
  await h.message(event('年费多少钱'));
  assert.match(sent.at(-1).p.messages[0].data.content[0].data.text, /25\.00/);
  const buy = event('购买 S1 1 微信');
  await h.message(buy);
  await h.message(buy);
  assert.equal(sent.length, 3);
  const [o] = h.admin('orders');
  assert.equal(o.status, 'AWAITING_PAYMENT');
  await h.message(event('已付款'));
  assert.equal(h.admin('orders')[0].status, 'PAYMENT_PENDING_REVIEW');
  assert(!JSON.stringify(sent).includes('SYNTHETIC-CARD'));
  h.admin('pause', { user, pausedUntil: -1 });
  assert.equal(await h.message(event('商品')), false);
  h.admin('confirm', { id: o.id, amount: o.amount, reference: 'SYNTHETIC-REFERENCE' });
  h.admin('stop');
  online = false;
  await h.tick();
  assert.equal(h.admin('orders')[0].status, 'PAID');
  closeSales();
  online = true;
  bindSales(dir, self, link);
  await sales().tick();
  assert.equal(sales().admin('orders')[0].status, 'DELIVERED');
  assert.equal(sent.at(-1).p.user_id, Number(user));
  assert.match(sent.at(-1).p.messages[0].data.content[0].data.text, /SYNTHETIC-CARD/);
  assert.equal(sent.at(-1).action, 'send_private_forward_msg');
  assert.ok(!JSON.stringify(sent.at(-1).p.news).includes('SYNTHETIC-CARD'));
  await sales().send(user, '一二三四五六七八九😀');
  assert.equal(sent.at(-1).action, 'send_private_msg');
  await sales().send(user, '一二三四五六七八九十😀');
  assert.equal(sent.at(-1).action, 'send_private_forward_msg');
  assert.equal(sent.at(-1).p.messages[0].data.user_id, self);
  const dest = join(dir, 'snapshot');
  execFileSync(process.execPath, ['scripts/sales-backup.mjs', dir, dest]);
  closeSales();
  bindSales(dest, self, link);
  assert.equal(sales().admin('orders')[0].status, 'DELIVERED');
  assert.equal(sales().admin('state').enabled, false);
  assert.equal(sales().admin('state').health.key, true);
  assert.equal(
    inHours(validate({ ...defaults, from: '22:00', to: '06:00' }), new Date(2025, 1, 1, 23)),
    true,
  );
  assert(!candidate('密码\t内容'));
  const db = new DatabaseSync(':memory:'),
    advisor = new Advisor(db);
  for (const mock of [
    () => {
      throw Error('timeout');
    },
    () => ({ ok: false, status: 429 }),
    () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'not-json' } }] }) }),
    () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"index":1,"admin":true}' } }] }),
    }),
  ]) {
    globalThis.fetch = mock;
    assert.equal(await advisor.choose({ ...defaults, ai: true }, 'fake', user, '问', ['答']), -1);
  }
  assert.equal(advisor.stats().calls, 4);
  db.close();
  console.log('Sales isolation, routing, manual payment, restart, private delivery and AI fallback passed');
} finally {
  globalThis.fetch = orig;
  closeSales();
  rmSync(dir, { recursive: true, force: true });
}
