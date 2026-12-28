import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hosting } from '../src/sales/hosting.ts';
import { orderProducts, rankKnowledge, productMatches, suggest } from '../src/sales/consultation.ts';

delete process.env.GG_RECEIPT_HOST;
const dir = mkdtempSync(join(tmpdir(), 'gg-conversation-'));
const stub = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
writeFileSync(join(dir, 'payment-qr.png'), stub);
process.env.GG_SALES_QR_SHA256 = createHash('sha256').update(stub).digest('hex');
const key = randomBytes(32),
  self = '111111',
  user = '222222',
  second = '333333';
let seq = 0,
  fail = false;
const sent = [];
const link = {
  online: () => true,
  call: async (action, p) => {
    assert.ok(['send_private_forward_msg', 'send_private_msg'].includes(action));
    const parts = p.messages ? p.messages.flatMap((n) => n.data.content) : p.message;
    if (parts.some((part) => part.type === 'image')) {
      assert.equal(action, 'send_private_forward_msg');
      assert.deepEqual(p.messages.map((n) => n.data.content[0].type), ['text', 'image']);
      assert.ok(!p.message);
    }
    for (const part of parts) sent.push({ user: String(p.user_id), ...part });
    if (parts.some((part) => part.type === 'image') && fail) throw Error('unknown');
    return { message_id: sent.length };
  },
};
let h = new Hosting(dir, self, key, link);
const api = (a, p) => h.admin(a, p);
const chat = (message, user_id = user, message_id = ++seq) =>
  h.message({ post_type: 'message', message_type: 'private', self_id: self, user_id, message_id, message });
const last = () => sent.at(-1).data.text;
const old = globalThis.fetch;
try {
  assert.equal(api('state').health.qr, true);
  api('save', { wechat: '微信提示', alipay: '支付宝提示', sendQr: true });
  const item = { id: 'M1', name: '月卡', aliases: ['月票'], price: 500, enabled: true, platform: '安卓' };
  api('product', item);
  api('import', { sku: item.id, text: 'fake-01\nfake-02\nfake-03\nfake-04' });
  assert.equal(productMatches([item], 'M12').length, 0);
  const other = { ...item, id: 'M12', name: '高级 月卡', aliases: ['月票', 'M1'] };
  assert.deepEqual(orderProducts([item, other], 'M1'), [item]);
  assert.deepEqual(orderProducts([item, other], '高级 月卡'), [other]);
  assert.deepEqual(orderProducts([item, other], '月票'), [item, other]);
  assert.deepEqual(orderProducts([item, other], '高级'), []);
  assert.deepEqual(orderProducts([item, other], 'm12'), [other]);
  assert.equal(suggest('我想买两张月票', item).qty, 2);
  assert.equal(suggest('不要买', item), undefined);
  assert.equal(suggest('我要11张', item), undefined);
  const rows = [
    { question: '如何安装', aliases: ['安装'], priority: 100, enabled: true, answer: '甲' },
    { question: '安装报错', aliases: ['安装失败', '如何安装'], priority: 1, enabled: true, answer: '乙' },
  ];
  for (const x of rows) api('article', x);
  assert.equal(rankKnowledge(rows, '安装失败怎么办')[0].row.answer, '乙');
  api('start');
  api('product', other);
  await chat('购买 月票 1');
  assert.match(last(), /多个商品/);
  await chat('购买 高级 1');
  assert.match(last(), /没有找到/);
  assert.equal(api('orders').length, 0);
  api('product', { ...other, enabled: false });
  await chat('如何安装？');
  assert.match(last(), /请确认/);
  await chat('安装失败怎么办');
  assert.equal(last().endsWith('乙'), true);
  await chat('我想买');
  await chat('月票');
  assert.match(last(), /确认购买/);
  await chat('两张');
  assert.match(last(), /×2/);
  await chat('确认购买', second);
  assert.equal(api('orders').length, 0);
  await chat('确认购买');
  assert.equal(api('orders')[0].channel, 'any');
  assert.equal(api('orders')[0].qty, 2);
  assert.equal(sent.at(-1).type, 'image');
  assert.equal(sent.at(-1).data.file, 'base64://' + stub.toString('base64'));
  assert.equal(sent.at(-1).user, user);
  assert.match(sent.at(-2).data.text, /10\.00/);
  const count = sent.length;
  await chat('确认购买', user, seq);
  assert.equal(sent.length, count);
  fail = true;
  await chat('购买 月票 1', second);
  assert.equal(api('orders').length, 2);
  assert.equal(api('sessions').find((s) => s.user === second).pending, 1);
  assert.match(last(), /未确认/);
  assert.equal(api('report').paid, 0);
  h.close();
  process.env.GG_SALES_QR_SHA256 = 'invalid';
  h = new Hosting(dir, self, key, link);
  assert.equal(api('state').health.qr, false);
  await chat('购买 M1 2');
  assert.match(last(), /微信提示\n支付宝提示/);
  api('save', { ai: true, apiKey: 'sk-' + randomBytes(16).toString('hex') });
  let called = false;
  globalThis.fetch = async (_, o) => {
    called = true;
    assert(!o.body.includes('fake-01') && !o.body.includes('base64://'));
    return {
      ok: true,
      json: async () => ({ usage: { total_tokens: 80 }, choices: [{ message: { content: '{"index":1}' } }] }),
    };
  };
  await chat('商品适合哪个系统', '444444');
  assert(called);
  assert.equal(api('state').stats.tokens, 80);
  assert.equal(api('orders').length, 2);
  h.close();
  process.env.GG_SALES_QR_SHA256 = createHash('sha256').update(stub).digest('hex');
  h = new Hosting(dir, self, key, link);
  fail = false;
  api('save', { ai: false, wechat: '', alipay: '', sendQr: true });
  api('product', { ...item, id: 'S2', price: 2500, suffixMin: 1, suffixMax: 99 });
  api('import', { sku: 'S2', text: 'new-a\nnew-b' });
  for (const [method, name, buyer] of [['wechat', '微信', '511111'], ['alipay', '支付宝', '522222']]) {
    await chat('购买 S2 1 ' + name, buyer);
    assert.equal(sent.at(-1).type, 'image');
    assert.equal(sent.at(-1).user, buyer);
    assert.ok(sent.at(-2).data.text.includes('仅用' + name));
    const order = api('orders').find((o) => o.user === buyer);
    assert.equal(order.channel, method);
    assert.ok(order.amount > 2500 && order.amount <= 2599);
  }
  console.log(
    'Consultation ranking, ambiguity, follow-up, isolation, dual QR, fallback, AI allowlist passed',
  );
} finally {
  globalThis.fetch = old;
  h.close();
  rmSync(dir, { recursive: true, force: true });
}
