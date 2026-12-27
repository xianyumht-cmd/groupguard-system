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
    parentPort.postMessage(o.create(user, sku, 1, 'wechat', 'm'));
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
  const race = (user, sku) =>
    new Promise((resolve, reject) => {
      let result;
      const worker = new Worker(new URL(import.meta.url), { workerData: { file, key, user, sku } });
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
