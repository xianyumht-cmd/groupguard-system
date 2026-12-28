import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { Orders } from '../src/sales/orders.ts';

function connect(file, key) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000');
  return [db, new Orders(db, key, '10000')];
}
if (!isMainThread) {
  const { file, key, user, sku } = workerData;
  const [db, o] = connect(file, Buffer.from(key));
  try {
    parentPort.postMessage(o.create(user, sku, 1, workerData.method, 'm'));
  } catch (e) {
    parentPort.postMessage({ error: e.message });
  } finally {
    db.close();
  }
} else {
  const dir = mkdtempSync(join(tmpdir(), 'gg-order-'));
  const file = join(dir, 'test.sqlite');
  const key = randomBytes(32);
  let [db, o] = connect(file, key);
  const admin = (a, p) => o.admin(a, p);
  const product = (id, opts = {}) =>
    admin('product', { id, name: id, price: 300, minPrice: 295, discount: 5, enabled: true, ...opts });
  const stock = (sku, text) => admin('import', { sku, text });
  const race = (user, sku, method = 'wechat') =>
    new Promise((resolve, reject) => {
      let result;
      const worker = new Worker(new URL(import.meta.url), { workerData: { file, key, user, sku, method } });
      worker.on('message', (r) => (result = r));
      worker.on('error', reject);
      worker.on('exit', (code) => (code ? reject(Error('worker')) : resolve(result)));
    });
  try {
    assert.throws(() => new Orders(db, randomBytes(32), '10000'));
    assert.throws(() => new Orders(db, key, '10001'));
    product('A');
    product('B');
    product('C', { parts: ['A', 'B'] });
    assert.throws(() => product('D', { parts: ['C'] }));
    assert.throws(() => product('A', { parts: ['B'] }));
    assert.throws(() => product('D', { discount: 6 }));
    const card = randomBytes(16).toString('hex');
    const text = card + '\r\n  \n ' + card + ' \n\x00';
    assert.equal(admin('preview', { sku: 'A', text }).duplicates, 1);
    assert.equal(admin('cards', { sku: 'A' }).length, 0);
    assert.deepEqual(stock('A', text).errors, [4]);
    assert.throws(() => o.create('1', 'C', 1, 'wechat', '1'), /库存/);
    assert.equal(o.catalog()[0].stock, 1);
    stock('B', 'second');
    const results = await Promise.all([race('1', 'C'), race('2', 'C')]);
    assert.equal(results.filter((x) => x.error === '库存不足').length, 1);
    const order = results.find((x) => x.id);
    const { id, user, amount, channel } = order;
    assert.ok(amount >= 295 && amount <= 300);
    assert.equal(o.create(user, 'C', 1, channel, 'm').id, id);
    assert.equal(o.create(user, 'C', 1, channel, 'm2').id, id);
    assert.throws(() => o.cancel('other', id));
    assert.equal(o.mine('other').length, 0);
    product('C', { parts: ['A', 'B'], price: 500 });
    assert.equal(o.mine(user)[0].standard, 300);
    const event = { eventId: 'one', time: Date.now(), amount, channel };
    assert.equal(admin('notify', event).orderId, id);
    admin('notify', event);
    assert.equal(admin('payments').length, 1);
    assert.throws(() => o.cancel(user, id));
    const payment = { id, amount, reference: 'transaction' };
    assert.equal(admin('confirm', { ...payment, amount: amount + 1 }).status, 'PAYMENT_PENDING_REVIEW');
    db.prepare('UPDATE so_order SET expires=0 WHERE id=?').run(id);
    assert.equal(o.expire().expired, 0);
    assert.equal(admin('report').total, 0);
    for (let i = 0; i < 2; i++) assert.equal(admin('confirm', payment).status, 'PAID');
    assert.equal(admin('report').total, amount);
    assert.equal(o.create(user, 'C', 1, channel, 'm2').id, id);
    assert.equal(stock('A', card).duplicates, 1);
    db.close();
    assert.ok(!readFileSync(file).includes(Buffer.from(card)));
    [db, o] = connect(file, key);
    let attempts = 0;
    let delivery;
    await o.deliver(async (to, s) => {
      attempts++;
      delivery = s;
      throw Error('timeout');
    });
    assert.ok(delivery.includes(card) && delivery.includes('second'));
    assert.equal(o.mine(user)[0].status, 'MANUAL_REVIEW');
    admin('resend', { id });
    assert.throws(() => admin('resend', { id }));
    db.exec("UPDATE so_order SET status='FULFILLING'");
    db.close();
    [db, o] = connect(file, key);
    assert.equal(o.mine(user)[0].status, 'MANUAL_REVIEW');
    admin('resend', { id });
    const send = async (to, s) => {
      attempts++;
      return to === user && s === delivery ? 'receipt' : '';
    };
    await Promise.all([o.deliver(send), o.deliver(send)]);
    assert.equal(attempts, 2);
    assert.equal(o.mine(user)[0].status, 'DELIVERED');
    assert.equal(admin('report').delivered, 1);
    stock('A', 'NEW1\nNEW2');
    const pair = await Promise.all([race('3', 'A'), race('4', 'A')]);
    assert.ok(pair.every((x) => x.id));
    assert.notEqual(pair[0].amount, pair[1].amount);
    assert.throws(() => admin('confirm', { ...payment, id: pair[0].id, amount: pair[0].amount }), /流水/);
    o.cancel('3', pair[0].id);
    db.prepare('UPDATE so_order SET expires=? WHERE id=?').run(Date.now() - 1, pair[1].id);
    assert.equal(o.expire().expired, 1);
    assert.throws(() => admin('confirm', { ...pair[1], reference: 'late' }));
    const late = admin('notify', { ...event, amount: pair[1].amount, eventId: 'late', time: Date.now() });
    assert.equal(late.orderId, pair[1].id);
    assert.equal(o.mine('4')[0].status, 'EXPIRED');
    admin('refund', { id });
    assert.equal(admin('report').total, 0);
    assert.equal(stock('A', card).duplicates, 1);
    assert.ok(
      !JSON.stringify([admin('orders'), admin('cards', { sku: 'A' }), admin('audit'), o.catalog()]).includes(
        card,
      ),
    );
    product('fixed', { price: 1, minPrice: 1, discount: 0 });
    stock('fixed', 'fixed-1\nfixed-2\nfixed-3');
    const fixed = o.create('5', 'fixed', 1, 'wechat', 'fixed');
    assert.throws(() => o.create('6', 'fixed', 1, 'wechat', 'fixed'), /同额/);
    assert.throws(() => o.claim('6', fixed.id));
    assert.equal(o.claim('5', fixed.id).status, 'PAYMENT_PENDING_REVIEW');
    const other = o.create('6', 'fixed', 1, 'alipay', 'fixed');
    db.prepare("UPDATE so_order SET expires=? WHERE sku='fixed'").run(Date.now() - 1);
    assert.equal(
      admin('notify', { eventId: 'lag', amount: 1, channel: 'alipay', time: Date.now() }).status,
      '逾期待复核',
    );
    assert.equal(o.expire().expired, 0);
    assert.equal(admin('report').review, 2);
    assert.equal(admin('report').paid, 0);
    admin('reject', { id: other.id });
    assert.throws(() => o.create('7', 'fixed', 1, 'alipay', 'fixed'), /同额/);
    const first = admin('cards', { sku: 'fixed' }).find((x) => x.status === 'AVAILABLE');
    admin('disable', { id: first.id });
    assert.throws(() => admin('disable', { id: first.id }));
    assert.equal(o.catalog().find((p) => p.id === 'fixed').stock, 1);
    db.exec(
      "CREATE TRIGGER fail_payment BEFORE UPDATE OF reference ON so_order BEGIN SELECT RAISE(ABORT,'fault'); END",
    );
    const final = { id: fixed.id, amount: 1, reference: 'ref2' };
    assert.throws(() => admin('confirm', final), /fault/);
    assert.equal(admin('cards', { sku: 'fixed' }).filter((c) => c.status === 'RESERVED').length, 1);
    db.exec('DROP TRIGGER fail_payment');
    admin('confirm', final);
    db.exec("UPDATE so_card SET sealed=zeroblob(50) WHERE status='SOLD'");
    let sends = 0;
    await o.deliver(async () => {
      sends++;
      return 'unexpected';
    });
    assert.equal(sends, 0);
    assert.equal(o.mine('5')[0].status, 'MANUAL_REVIEW');
    // Reopen a pre-dual-channel database with existing sales and inventory.
    db.exec('ALTER TABLE so_order DROP COLUMN paidChannel');
    db.close();
    [db, o] = connect(file, key);
    assert.equal(o.mine('5')[0].paidChannel, 'wechat');
    assert.equal(o.mine('6')[0].paidChannel, null);
    const fixedPrice = { price: 499, minPrice: 499, discount: 0 };
    product('single', { ...fixedPrice, channels: ['wechat'] });
    assert.throws(() => o.create('8', 'single', 1, 'any', '8'), /渠道/);
    product('dual', fixedPrice);
    stock('dual', 'dual-a\ndual-b\ndual-c\ndual-d');
    const dual = o.create('8', 'dual', 1, 'any', '8');
    assert.equal(dual.paidChannel, null);
    assert.equal(dual.channel, 'any');
    for (const method of ['wechat', 'alipay', 'any']) {
      assert.throws(() => o.create('9', 'dual', 1, method, '9'), /同额/);
    }
    const dualEvent = { amount: 499, time: Date.now(), eventId: 'dual', channel: 'alipay' };
    assert.throws(() => admin('notify', { ...dualEvent, channel: 'any' }), /渠道/);
    assert.equal(admin('notify', dualEvent).orderId, dual.id);
    assert.equal(admin('notify', { ...dualEvent, eventId: 'dual-w', channel: 'wechat' }).orderId, dual.id);
    const dualPayment = { id: dual.id, amount: 499, reference: 'dual-receipt' };
    assert.throws(() => admin('confirm', dualPayment), /渠道/);
    assert.throws(() => admin('confirm', { ...dualPayment, channel: 'any' }), /渠道/);
    assert.equal(o.mine('8')[0].status, 'PAYMENT_PENDING_REVIEW');
    await o.deliver(async () => { sends++; return 'unexpected'; });
    assert.equal(sends, 0);
    admin('confirm', { ...dualPayment, channel: 'alipay' });
    assert.throws(() => admin('confirm', { ...dualPayment, channel: 'wechat' }), /渠道/);
    assert.match(admin('payments').find((x) => x.eventId === 'dual-w').status, /渠道不符/);
    db.close();
    [db, o] = connect(file, key);
    assert.equal(admin('orders', { q: dual.id })[0].paidChannel, 'alipay');
    assert.equal(o.mine('8')[0].channel, 'any');
    await o.deliver(async (to, body) => {
      sends++;
      return to === '8' && body.includes('dual-a') ? 'ok' : '';
    });
    assert.equal(sends, 1);
    assert.equal(o.mine('8')[0].status, 'DELIVERED');
    assert.throws(() => o.create('9', 'dual', 1, 'wechat', '9'), /同额/);
    const oldTime = Date.now() - 3600000;
    db.prepare('UPDATE so_order SET created=?,expires=? WHERE id=?').run(oldTime - 5000, oldTime, dual.id);
    const active = o.create('9', 'dual', 1, 'wechat', '9');
    assert.throws(() => o.create('10', 'dual', 1, 'any', '10'), /同额/);
    assert.throws(() => admin('confirm', { ...dualPayment, id: active.id, channel: 'alipay' }), /渠道/);
    const delayed = { ...dualEvent, eventId: 'delayed', channel: 'wechat', time: oldTime + 500 };
    assert.equal(admin('notify', delayed).orderId, dual.id);
    assert.equal(o.mine('9')[0].status, 'AWAITING_PAYMENT');
    // Legacy data with overlapping windows must never auto-select one order.
    db.prepare('UPDATE so_order SET expires=? WHERE id=?').run(Date.now() + 5000, dual.id);
    const ambiguous = admin('notify', { ...delayed, eventId: 'ambiguous', time: Date.now() });
    assert.equal(ambiguous.orderId, null);
    assert.match(ambiguous.status, /多笔候选/);
    assert.equal(o.mine('9')[0].status, 'PAYMENT_PENDING_REVIEW');
    product('race', { price: 800, minPrice: 800, discount: 0 });
    stock('race', 'race-a\nrace-b');
    const collision = await Promise.all([race('11', 'race', 'alipay'), race('12', 'race', 'any')]);
    assert.equal(collision.filter((x) => x.id).length, 1);
    assert.ok(collision.some((x) => x.error?.includes('同额')));
    assert.equal(o.catalog().find((p) => p.id === 'race').stock, 1);
    const before = admin('report');
    assert.equal(before.testPaid, 0);
    db.exec("UPDATE so_order SET snapshot=json_remove(snapshot,'$.test'); UPDATE so_product SET data=json_remove(data,'$.test')");
    assert.deepEqual(admin('report'), before);
    assert.equal(admin('products').find((p) => p.id === 'dual').test, false);
    assert.equal(admin('orders', { q: dual.id })[0].test, false);
    assert.throws(() => product('sandbox', { test: 'true' }), /布尔/);
    product('sandbox', { test: true, price: 1234 });
    stock('sandbox', 'isolated-test');
    const sample = o.create('13', 'sandbox', 1, 'wechat', 'sample');
    product('sandbox', { test: false, price: 1234 });
    db.close();
    [db, o] = connect(file, key);
    assert.equal(admin('orders', { q: sample.id })[0].test, true);
    assert.deepEqual(admin('report'), before);
    admin('confirm', { id: sample.id, amount: sample.amount, reference: 'sample-only' });
    await o.deliver(async () => 'test');
    assert.equal(o.mine('13')[0].status, 'DELIVERED');
    assert.deepEqual(admin('report'), { ...before, testPaid: 1, testAmount: sample.amount });
    admin('refund', { id: sample.id });
    assert.deepEqual(admin('report'), before);
    product('test1', { test: true, price: 4200, discount: 0 });
    stock('test1', 'TEST-CARD-001\nTEST-CARD-002\nTEST-CARD-003\nTEST-CARD-004\nunrelated');
    let autoSends = 0;
    for (let i = 0; i < 5; i++) {
      product('test1', { test: i !== 3, price: 4200 + i, discount: 0 });
      const user = String(500 + i);
      const order = o.create(user, 'test1', 1, 'any', 'auto' + i);
      const ev = {
        id: 'device' + i,
        time: Date.now(),
        amount: order.amount,
        channel: 'wechat',
      };
      if (i === 2) db.prepare('UPDATE so_order SET expires=? WHERE id=?').run(ev.time, order.id);
      if (i === 3) o.claim(user, order.id);
      const receipt = o.pairedReceipt(ev, i !== 1);
      assert.deepEqual(o.pairedReceipt(ev, true), receipt);
      if (i === 1) {
        assert.equal(o.mine(user)[0].status, 'PAYMENT_PENDING_REVIEW');
        o.releaseMatchedTest(order.id);
        assert.throws(() => o.releaseMatchedTest(order.id));
      }
      assert.equal(o.mine(user)[0].status, i === 2 ? 'PAYMENT_PENDING_REVIEW' : 'PAID');
      await o.deliver(async (to, message) => {
        assert.equal(to, user);
        assert.ok(message.includes(i === 4 ? 'unrelated' : 'TEST-CARD-00' + (i + 1)));
        autoSends++;
        return 'ok';
      });
      assert.equal(autoSends, i < 2 ? i + 1 : i);
      assert.equal(o.mine('500')[0].status, 'DELIVERED');
    }
    const pricing = { price: 2500, minPrice: 2500, discount: 0, suffixMin: 1, suffixMax: 2 };
    assert.throws(() => product('plus', { ...pricing, suffixMax: 100 }));
    assert.throws(() => product('plus', { ...pricing, suffixMin: 3 }));
    assert.throws(() => product('plus', { ...pricing, minPrice: 2499, discount: 1 }));
    product('plus', pricing);
    stock('plus', 'plus-a\nplus-b\nplus-c\nplus-d\nplus-e\nplus-f');
    const plusFirst = o.create('600', 'plus', 2, 'any', 'plus1');
    const plusNext = o.create('601', 'plus', 2, 'wechat', 'plus2');
    assert.equal(plusFirst.standard, 5000);
    assert.deepEqual([plusFirst.amount, plusNext.amount].sort(), [5001, 5002]);
    assert.equal(o.create('600', 'plus', 2, 'any', 'plus1').amount, plusFirst.amount);
    assert.throws(() => o.create('602', 'plus', 2, 'wechat', 'plus3'), /同额/);
    assert.equal(o.catalog().find((x) => x.id === 'plus').stock, 2);
    product('timer', { price: 1900, minPrice: 1900, discount: 0, suffixMax: 9 });
    stock('timer', 'one-reservation');
    const clock = Date.now;
    try {
      const original = o.create('700', 'timer', 1, 'any', 'timer-1');
      assert.equal(original.expires - original.created, 300000);
      Date.now = () => original.expires - 1;
      const repeat = o.create('700', 'timer', 1, 'any', 'timer-2');
      assert.equal(repeat.id, original.id);
      assert.equal(repeat.expires, original.expires);
      Date.now = () => original.expires;
      const renewed = o.create('700', 'timer', 1, 'any', 'timer-3');
      assert.notEqual(renewed.id, original.id);
      assert.notEqual(renewed.amount, original.amount);
      assert.equal(renewed.expires, original.expires + 300000);
      assert.equal(o.create('700', 'timer', 1, 'any', 'timer-1').status, 'EXPIRED');
      o.pairedReceipt({id:'late-timer',channel:'alipay',time:Date.now(),amount:original.amount},true);
      assert.equal(o.mine('700')[0].status, 'AWAITING_PAYMENT');
    } finally {
      Date.now = clock;
    }
    const broken = new DatabaseSync(':memory:');
    broken.exec('CREATE TABLE so_order (id TEXT PRIMARY KEY)');
    assert.throws(() => new Orders(broken, key, '10000'));
    assert.equal(broken.prepare("SELECT count(*) n FROM sqlite_master WHERE name='so_card'").get().n, 0);
    broken.close();
    console.log('sales orders: transactions, concurrent workers, manual verification and recovery passed');
  } finally {
    if (db.isOpen) db.close();
    rmSync(dir, { force: true, recursive: true });
  }
}
