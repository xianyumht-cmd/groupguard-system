// Local benchmark only. All data is generated in a disposable, isolated SQLite database.
import { performance } from 'node:perf_hooks';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { Orders } from '../src/sales/orders.ts';
import { mkdtempSync, statSync, rmSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

function connect(file, key) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  return [db, new Orders(db, key, '10000')];
}
if (!isMainThread) {
  const { index, file, key, signal } = workerData;
  const [db, orders] = connect(file, Buffer.from(key));
  const barrier = new Int32Array(signal);
  parentPort.postMessage('ready');
  Atomics.wait(barrier, 0, 0, 30000);
  const times = [];
  let wins = 0;
  for (let n = 0; n < 50; n++) {
    const start = performance.now();
    try {
      const u = String(100000 + index * 100 + n);
      orders.create(u, 'race', 1, 'wechat', u);
      wins++;
    } catch (error) {
      if (error.message !== '库存不足') throw error;
    }
    times.push(performance.now() - start);
  }
  db.close();
  parentPort.postMessage({ wins, times });
} else {
  const dir = mkdtempSync(join(tmpdir(), 'gg-order-performance-'));
  const file = join(dir, 'test.sqlite');
  const key = randomBytes(32);
  const [db, o] = connect(file, key);
  const rows = [];
  const cpu = process.cpuUsage();
  const start = performance.now();
  const rss = () => Math.round(process.memoryUsage().rss / 1048576);
  const baseline = rss();
  const describe = (label, times, elapsed) => {
    const sorted = times.slice().sort((a, b) => a - b);
    const q = (p) => sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
    rows.push(
      ['', label, times.length, elapsed.toFixed(1), q(0.5), q(0.95), q(1), rss(), ''].join(' | ').trim(),
    );
  };
  const bench = async (label, n, fn) => {
    const times = [];
    const t = performance.now();
    for (let i = 0; i < n; i++) {
      const stamp = performance.now();
      await fn(i);
      times.push(performance.now() - stamp);
    }
    describe(label, times, performance.now() - t);
  };
  try {
    for (const id of ['regular', 'race'])
      o.admin('product', { id, name: id, price: 2500, minPrice: 2200, discount: 299, enabled: true });
    const generate = (n) => Array.from({ length: n }, () => randomBytes(16).toString('hex')).join('\n');
    const batches = Array.from({ length: 5 }, () => generate(5000));
    await bench('空闲履约检查', 100, async () => {
      o.expire();
      await o.deliver(async () => {
        throw Error();
      });
    });
    await bench('每批 5,000 张入库', 5, (i) =>
      assert.equal(o.admin('import', { sku: 'regular', text: batches[i] }).added, 5000),
    );
    await bench('读取商品目录和余量', 500, () => assert.equal(o.catalog().length, 2));
    await bench('创建、人工核销及本地交付', 100, async (i) => {
      const user = String(200000 + i);
      const { id, amount } = o.create(user, 'regular', 1, 'alipay', user);
      o.admin('confirm', { id, amount, reference: 'local-' + i });
      await o.deliver(async () => user);
    });
    assert.equal(o.admin('report').delivered, 100);
    o.admin('import', { sku: 'race', text: generate(100) });
    const signal = new SharedArrayBuffer(4);
    const barrier = new Int32Array(signal);
    let ready = 0,
      begin = 0;
    const results = await Promise.all(
      Array.from(
        { length: 4 },
        (_, index) =>
          new Promise((resolve, reject) => {
            let result;
            const worker = new Worker(new URL(import.meta.url), { workerData: { signal, index, file, key } });
            worker.on('error', reject);
            worker.on('message', (r) => {
              if (r !== 'ready') result = r;
              else if (++ready === 4) {
                begin = performance.now();
                Atomics.store(barrier, 0, 1);
                Atomics.notify(barrier, 0);
              }
            });
            worker.on('exit', (code) => (code ? reject(Error('worker')) : resolve(result)));
          }),
      ),
    );
    describe(
      '四连接竞争锁库',
      results.flatMap((x) => x.times),
      performance.now() - begin,
    );
    assert.equal(
      results.reduce((n, x) => n + x.wins, 0),
      100,
    );
    assert.equal(
      db.prepare("SELECT count(DISTINCT orderId) n FROM so_card WHERE sku='race' AND status='RESERVED'").get()
        .n,
      100,
    );
    assert.equal(o.admin('report').created, 200);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const size = statSync(file).size;
    const cost = process.cpuUsage(cpu);
    const elapsed = performance.now() - start;
    console.log('# A 机销售核心隔离基准\n');
    console.log(
      new Date().toISOString() +
        ' · Node ' +
        process.version +
        ' · ' +
        process.platform +
        ' ' +
        process.arch +
        ' · ' +
        cpus()[0].model +
        '\n',
    );
    console.log(
      '在插件目录执行 `node --experimental-strip-types scripts/benchmark-sales-orders.mjs`。使用独立临时 SQLite、WAL、同步等级 FULL 和随机虚拟卡。测试结束后移除临时数据库。所有耗时以毫秒计。\n',
    );
    console.log('| 操作 | 次数 | 合计 | P50 | P95 | 最大 | 阶段结束进程 RSS（MiB） |');
    console.log('|---|---:|---:|---:|---:|---:|---:|');
    console.log(rows.join('\n') + '\n');
    console.log(
      '起始 RSS ' +
        baseline +
        ' MiB，整轮墙钟 ' +
        elapsed.toFixed(0) +
        ' ms，进程 CPU ' +
        ((cost.user + cost.system) / 1000).toFixed(0) +
        ' ms，检查点后数据库 ' +
        size +
        ' 字节。RSS 含 Node 和测试数据，阶段值不代表峰值。并发合计从同步放行计至线程退出，含 100 次成功和 100 次库存不足。断言验证 100 张卡分别关联 100 个不同订单。\n',
    );
    console.log(
      '交付回执由本地回调产生。未连接 QQ、安卓或真实支付服务。空闲检查为连续执行的单次成本。该测试未测量 B 机负载、消息延迟、模型耗时或其他机器人资源。批量导入在主线程同步执行，营业期间建议分小批入库。',
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
