import type { DatabaseSync } from 'node:sqlite';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
} from 'node:crypto';

function check(ok: unknown, msg = '参数错误'): asserts ok {
  if (!ok) throw new Error(msg);
}
function integer(n: number, min = 0, max = 100000000) {
  check(Number.isSafeInteger(n) && n >= min && n <= max);
  return n;
}
function value(s: string, max = 100, required = true) {
  check(typeof s === 'string' && s.length <= max && (!required || s.trim()) && !/\x00|\[CQ:/i.test(s));
  return s.trim();
}
function list(a: string[], max = 20) {
  check(Array.isArray(a) && a.length <= max);
  return a.map((x) => value(x));
}
function channel(s: string) {
  check(s === 'wechat' || s === 'alipay', '付款渠道无效');
  return s;
}
const initialColumns = 'id,user,sku,name,qty,channel,amount,standard,created,expires,status';
const columns = initialColumns + ',paidChannel';
// Only an explicit JSON boolean true is a test. Historical snapshots have no such field.
const testFlag = "(json_type(snapshot,'$.test') IS 'true')";
const cooldown = 30 * 60000;
const pending = "('AWAITING_PAYMENT','PAYMENT_PENDING_REVIEW')";
const day = 86400000;
type Row = Record<string, any>;
export interface PaymentProvider {
  mode: 'MANUAL' | 'ASSISTED' | 'VERIFIED_AUTO';
  record(input: Row): unknown;
}

// A separate database per QQ. All balance and inventory changes share a write lock.
// No network call or await inside a transaction.
export class Orders {
  private db: DatabaseSync;
  private key: Buffer;
  private self: string;
  private manual: PaymentProvider;
  private android: PaymentProvider;

  constructor(db: DatabaseSync, key: Buffer, self: string) {
    check(key.length === 32 && self);
    this.db = db;
    this.key = createHmac('sha256', key)
      .update('orders:v1:' + self)
      .digest();
    this.self = self;
    this.manual = { mode: 'MANUAL', record: (p) => this.confirm(p) };
    this.android = { mode: 'ASSISTED', record: (p) => this.notify(p) };
    this.tx(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS so_identity (version INTEGER PRIMARY KEY, self TEXT, proof TEXT);
        CREATE TABLE IF NOT EXISTS so_product (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS so_card (
          id INTEGER PRIMARY KEY, sku TEXT NOT NULL, batch TEXT NOT NULL,
          digest TEXT NOT NULL UNIQUE, sealed BLOB NOT NULL, status TEXT NOT NULL, orderId TEXT);
        CREATE INDEX IF NOT EXISTS so_stock ON so_card(sku,status);
        CREATE INDEX IF NOT EXISTS so_available ON so_card(sku) WHERE status='AVAILABLE';
        CREATE INDEX IF NOT EXISTS so_link ON so_card(orderId);
        CREATE TABLE IF NOT EXISTS so_order (
          id TEXT PRIMARY KEY, self TEXT, user TEXT, sku TEXT, name TEXT, snapshot TEXT, qty INTEGER,
          channel TEXT, amount INTEGER, standard INTEGER, created INTEGER, expires INTEGER,
          status TEXT, message TEXT, paidAt INTEGER, reference TEXT UNIQUE,
          note TEXT DEFAULT '', reason TEXT DEFAULT '', attempts INTEGER DEFAULT 0, sendingAt INTEGER,
          deliveredMessage TEXT, UNIQUE(user,message));
        CREATE INDEX IF NOT EXISTS so_customer ON so_order(user,created);
        CREATE TABLE IF NOT EXISTS so_repeat (user TEXT, message TEXT, orderId TEXT, time INTEGER, PRIMARY KEY(user,message));
        CREATE INDEX IF NOT EXISTS so_repeat_time ON so_repeat(time);
        CREATE INDEX IF NOT EXISTS so_offer ON so_order(channel,amount,expires);
        CREATE INDEX IF NOT EXISTS so_queue ON so_order(status,expires);
        CREATE INDEX IF NOT EXISTS so_paid ON so_order(paidAt);
        CREATE INDEX IF NOT EXISTS so_recent ON so_order(created);
        CREATE TABLE IF NOT EXISTS so_payment (eventId TEXT PRIMARY KEY, time INTEGER, channel TEXT, amount INTEGER, orderId TEXT, status TEXT);
        CREATE INDEX IF NOT EXISTS so_events ON so_payment(time);
        CREATE INDEX IF NOT EXISTS so_payment_order ON so_payment(orderId);
        CREATE TABLE IF NOT EXISTS so_audit (time INTEGER, action TEXT, target TEXT);
        CREATE INDEX IF NOT EXISTS so_log ON so_audit(time);
      `);
      const proof = this.digest('identity:' + self);
      this.run('INSERT OR IGNORE INTO so_identity VALUES (1,?,?)', self, proof);
      check(
        this.get('SELECT * FROM so_identity ORDER BY version DESC LIMIT 1')?.proof === proof,
        '实例、版本或库存密钥不匹配',
      );
      // Keep the quoted channel immutable for retries and both cooldown windows.
      if (!this.get("SELECT 1 FROM pragma_table_info('so_order') WHERE name='paidChannel'")) {
        db.exec(`
          ALTER TABLE so_order ADD COLUMN paidChannel TEXT CHECK (paidChannel IN ('wechat','alipay'));
          UPDATE so_order SET paidChannel=channel WHERE paidAt IS NOT NULL AND channel IN ('wechat','alipay');
        `);
      }
      this.run(
        "UPDATE so_order SET status='MANUAL_REVIEW',reason='发货时中断，请核对后补发' WHERE status='FULFILLING'",
      );
    });
  }
  private run(sql: string, ...args: any[]) {
    return this.db.prepare(sql).run(...args);
  }
  private get(sql: string, ...args: any[]): Row | undefined {
    return this.db.prepare(sql).get(...args);
  }
  private all(sql: string, ...args: any[]): Row[] {
    return this.db.prepare(sql).all(...args);
  }
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  private log(action: string, target: string) {
    this.run('INSERT INTO so_audit VALUES(?,?,?)', Date.now(), action, target);
  }
  private digest(s: string) {
    return createHmac('sha256', this.key).update(s).digest('hex');
  }
  private seal(s: string, aad: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad));
    const data = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }
  private open(c: Row) {
    const b = Buffer.from(c.sealed);
    const cipher = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    cipher.setAuthTag(b.subarray(12, 28));
    cipher.setAAD(Buffer.from(c.sku + ':' + c.digest));
    return Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString();
  }
  private product(id: string): Row {
    const row = this.get('SELECT data FROM so_product WHERE id=?', value(id));
    check(row, '商品不存在');
    return { test: false, ...JSON.parse(row.data) };
  }
  private save(p: Row) {
    const id = value(p.id, 48);
    check(p.test === undefined || typeof p.test === 'boolean', '测试标记必须是布尔值');
    check(/^[\p{L}\p{N}_-]+$/u.test(id), '商品编号格式错误');
    const price = integer(p.price, 1);
    const minPrice = integer(p.minPrice ?? price, 1, price);
    const suffixMax = integer(p.suffixMax ?? 0, 0, 99);
    const suffixMin = integer(p.suffixMin ?? 0, 0, suffixMax);
    check(!suffixMax || !p.discount, '随机加价与优惠不能同时启用');
    integer(price + suffixMax, 1);
    const parts = list(p.parts ?? [], 10);
    const channels = list(p.channels ?? ['wechat', 'alipay'], 2).map(channel);
    check(channels.length && !parts.includes(id));
    for (const part of parts) check(!this.product(part).parts.length, '不支持嵌套套餐');
    if (parts.length) {
      check(!this.get('SELECT 1 FROM so_card WHERE sku=? LIMIT 1', id), '已有库存的商品不能转为套餐');
      check(
        !this.get("SELECT 1 FROM so_product,json_each(data,'$.parts') j WHERE j.value=? LIMIT 1", id),
        '套餐组件不能转为套餐',
      );
    }
    check(
      this.get('SELECT count(*) n FROM so_product')!.n < 500 ||
        this.get('SELECT 1 FROM so_product WHERE id=?', id),
      '商品数量已达上限',
    );
    const item: Row = {
      id,
      name: value(p.name),
      price,
      minPrice,
      suffixMin,
      suffixMax,
      discount: integer(p.discount ?? 0, 0, Math.min(999, price - minPrice)),
      parts,
      channels,
      aliases: list(p.aliases ?? []),
      enabled: p.enabled === true,
      test: p.test === true,
      negotiable: p.negotiable === true,
      threshold: integer(p.threshold ?? 0),
      limit: integer(p.limit ?? 0),
    };
    for (const k of [
      'description',
      'tutorial',
      'download',
      'afterSale',
      'image',
      'template',
      'category',
      'platform',
      'duration',
      'usage',
      'intro',
    ]) {
      item[k] = value(p[k] ?? '', 1500, false);
    }
    this.run(
      'INSERT INTO so_product VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      id,
      JSON.stringify(item),
    );
    this.log('保存商品', id);
    return item;
  }
  private needs(item: Row, qty = 1) {
    const map = new Map<string, number>();
    for (const id of item.parts.length ? item.parts : [item.id]) map.set(id, (map.get(id) ?? 0) + qty);
    return map;
  }
  private products(): Row[] {
    const stock = new Map(
      this.all("SELECT sku,count(*) n FROM so_card WHERE status='AVAILABLE' GROUP BY sku").map((r) => [
        r.sku,
        r.n,
      ]),
    );
    return this.all('SELECT data FROM so_product ORDER BY id LIMIT 500').map((row) => {
      const p = JSON.parse(row.data);
      return {
        test: false,
        ...p,
        stock: Math.min(...Array.from(this.needs(p), ([id, n]) => Math.floor((stock.get(id) ?? 0) / n))),
      };
    });
  }
  catalog() {
    return this.products()
      .filter((p) => p.enabled)
      .map(
        ({
          id,
          name,
          price,
          suffixMin = 0,
          suffixMax = 0,
          discount = 0,
          stock,
          aliases,
          channels,
          description,
          tutorial,
          download,
          afterSale,
          usage,
          platform,
          duration,
          test,
          intro,
        }) => ({
          id,
          name,
          price,
          suffixMin,
          suffixMax,
          discount,
          stock,
          aliases,
          channels,
          description,
          tutorial,
          download,
          afterSale,
          usage,
          platform,
          duration,
          test,
          intro,
        }),
      );
  }
  private stock(p: Row, write: boolean) {
    const item = this.product(p.sku);
    check(!item.parts.length, '请对套餐组件分别补货');
    check(typeof p.text === 'string' && Buffer.byteLength(p.text) <= 512000);
    const lines = p.text.split(/\r?\n/);
    check(lines.length <= 5000 || (lines.length === 5001 && !lines[5000].trim()), '每次最多 5000 行');
    const batch = randomUUID();
    const seen = new Set<string>();
    const errors: number[] = [];
    let duplicates = 0;
    const lookup = this.db.prepare('SELECT 1 FROM so_card WHERE digest=?');
    const insert = this.db.prepare(
      "INSERT INTO so_card(sku,batch,digest,sealed,status) VALUES(?,?,?,?,'AVAILABLE')",
    );
    lines.forEach((line: string, i: number) => {
      const s = line.trim();
      if (!s) return;
      if (s.length > 256 || /[\x00-\x1f\uFFFD]|\[CQ:/i.test(s)) {
        errors.push(i + 1);
        return;
      }
      const digest = this.digest('card:' + s);
      if (seen.has(digest) || lookup.get(digest)) {
        duplicates++;
        return;
      }
      seen.add(digest);
      if (write) insert.run(item.id, batch, digest, this.seal(s, item.id + ':' + digest));
    });
    if (write) this.log('补货', item.id + ' ×' + seen.size + ' ' + batch);
    return { added: seen.size, duplicates, errors, batch: write ? batch : undefined };
  }

  create(user: string, sku: string, qty: number, method: string, messageId: string) {
    value(user);
    value(messageId, 160);
    integer(qty, 1, 10);
    // A new purchase can arrive before the periodic expiry sweep.
    this.expireUnpaid(user);
    const methods = method === 'any' ? ['wechat', 'alipay'] : [channel(method)];
    return this.tx(() => {
      const replay =
        this.get('SELECT ' + columns + ' FROM so_order WHERE user=? AND message=?', user, messageId) ??
        this.get(
          'SELECT ' +
            columns +
            ' FROM so_order WHERE id=(SELECT orderId FROM so_repeat WHERE user=? AND message=?)',
          user,
          messageId,
        );
      if (replay) return replay;
      const item = this.product(sku);
      check(item.enabled && methods.every((m) => item.channels.includes(m)), '商品或渠道不可用');
      integer(item.price * qty + (item.suffixMax ?? 0), 1);
      const previous = this.get(
        'SELECT ' + columns + ' FROM so_order WHERE user=? AND status IN ' + pending + ' LIMIT 1',
        user,
      );
      if (previous) {
        check(
          previous.sku === sku && previous.qty === qty && previous.channel === method,
          '请先处理已有订单',
        );
        this.run('INSERT INTO so_repeat VALUES(?,?,?,?)', user, messageId, previous.id, Date.now());
        return previous;
      }
      if (item.limit) {
        const sold = this.get(
          "SELECT sum(qty) n FROM so_order WHERE user=? AND sku=? AND status NOT IN ('CANCELLED','EXPIRED','REFUNDED')",
          user,
          sku,
        );
        check((sold?.n ?? 0) + qty <= item.limit, '超过限购数量');
      }
      const id = randomUUID();
      for (const [part, n] of this.needs(item, qty)) {
        const reserve = this.run(
          `UPDATE so_card SET status='RESERVED',orderId=? WHERE id IN
          (SELECT id FROM so_card WHERE sku=? AND status='AVAILABLE' LIMIT ?)`,
          id,
          part,
          n,
        );
        check(reserve.changes === n, '库存不足');
      }
      const now = Date.now();
      let amount = 0;
      const extra = item.suffixMax ?? 0;
      const low = item.suffixMin ?? 0;
      const slots = extra ? extra - low + 1 : item.discount + 1;
      const start = randomInt(slots);
      for (let n = 0; n < slots; n++) {
        const offset = (start + n) % slots;
        const candidate = item.price * qty + (extra ? low + offset : -offset);
        if (
          !this.get(
            "SELECT 1 FROM so_order WHERE channel IN ('any',?,?) AND amount=? AND (expires>? OR status IN " +
              pending +
              ') LIMIT 1',
            methods[0],
            methods[1] ?? methods[0],
            candidate,
            now - cooldown,
          )
        ) {
          amount = candidate;
          break;
        }
      }
      check(amount, '当前同额订单较多，请换付款渠道或稍后再试');
      this.run(
        'INSERT INTO so_order(' +
          initialColumns +
          ",message,snapshot,self) VALUES(?,?,?,?,?,?,?,?,?,?,'AWAITING_PAYMENT',?,?,?)",
        id,
        user,
        sku,
        item.name,
        qty,
        method,
        amount,
        item.price * qty,
        now,
        now + 5 * 60000,
        messageId,
        JSON.stringify(item),
        this.self,
      );
      this.log('创建订单', id);
      return this.get('SELECT ' + columns + ' FROM so_order WHERE id=?', id)!;
    });
  }
  mine(user: string) {
    return this.all(
      'SELECT ' + columns + ' FROM so_order WHERE user=? ORDER BY created DESC LIMIT 20',
      value(user),
    );
  }
  private order(id: string) {
    const o = this.get('SELECT * FROM so_order WHERE id=?', value(id));
    check(o, '订单不存在');
    return o;
  }
  private release(id: string, status: string) {
    this.run('UPDATE so_order SET status=? WHERE id=?', status, id);
    this.run("UPDATE so_card SET status='AVAILABLE',orderId=NULL WHERE orderId=? AND status='RESERVED'", id);
    this.log(status, id);
    return this.get('SELECT ' + columns + ' FROM so_order WHERE id=?', id)!;
  }
  cancel(user: string, id: string) {
    return this.tx(() => {
      const o = this.order(id);
      check(o.user === user && o.status === 'AWAITING_PAYMENT', '不能取消此订单');
      return this.release(id, 'CANCELLED');
    });
  }
  claim(user: string, id: string) {
    return this.tx(() => {
      const o = this.order(id);
      check(
        o.user === user && ['AWAITING_PAYMENT', 'PAYMENT_PENDING_REVIEW'].includes(o.status),
        '订单无法申报，请联系人工',
      );
      if (o.status === 'AWAITING_PAYMENT') this.review(o.id, '客户申报付款，请核查官方账单');
      return this.get('SELECT ' + columns + ' FROM so_order WHERE id=?', id)!;
    });
  }
  expireUnpaid(user: string) {
    this.tx(() => {
      const rows = this.all(
        "SELECT id FROM so_order WHERE user=? AND status='AWAITING_PAYMENT' AND expires<=?",
        user, Date.now(),
      );
      for (const row of rows) this.release(row.id, 'EXPIRED');
    });
  }
  expire() {
    const now = Date.now();
    return this.tx(() => {
      const expired = this.all(
        "SELECT id FROM so_order WHERE status='AWAITING_PAYMENT' AND expires<=? LIMIT 50",
        now,
      );
      for (const o of expired) this.release(o.id, 'EXPIRED');
      const cleaned = this.run(
        'DELETE FROM so_audit WHERE rowid IN (SELECT rowid FROM so_audit WHERE time<? LIMIT 100)',
        now - 180 * day,
      );
      const repeats = this.run(
        'DELETE FROM so_repeat WHERE rowid IN (SELECT rowid FROM so_repeat WHERE time<? LIMIT 100)',
        now - 7 * day,
      );
      return { expired: expired.length, cleaned: Number(cleaned.changes) + Number(repeats.changes) };
    });
  }
  releaseMatchedTest(id: string) {
    return this.tx(() => {
      const o = this.order(id);
      const receipts = this.all('SELECT * FROM so_payment WHERE orderId=?', id);
      const e = receipts[0];
      check(
        o.status === 'PAYMENT_PENDING_REVIEW' && o.reason === '待核账，请核实账单' && !o.attempts &&
        JSON.parse(o.snapshot).test === true && receipts.length === 1 && e.status === '待核账' &&
        e.eventId.startsWith('android:') && e.time >= o.created && e.time < o.expires &&
        e.amount === o.amount && (o.channel === 'any' || o.channel === e.channel) &&
        this.verifyCards(o, 'RESERVED').every((c) => /^TEST-CARD-[0-9]+$/.test(this.open(c))),
        '仅可处理已唯一匹配的虚拟测试单',
      );
      const status = this.releaseReceipt(o, channel(e.channel), e.eventId);
      this.run('UPDATE so_payment SET status=? WHERE eventId=?', status, e.eventId);
      return { status: 'PAID' };
    });
  }
  private releaseReceipt(o: Row, method: string, event: string) {
    this.settle(o, method, this.digest('receipt:' + event));
    const status = '通知匹配放行，未核验流水';
    this.log(status, o.id);
    return status;
  }
  pairedReceipt(p: Row, auto: boolean) {
    return this.tx(() => this.notify({ ...p, eventId: 'android:' + value(p.id, 140) }, auto));
  }
  private notify(p: Row, auto = false) {
    const event = value(p.eventId, 160);
    const old = this.get('SELECT * FROM so_payment WHERE eventId=?', event);
    if (old) return old;
    const t = integer(p.time, 1, Date.now() + 60000);
    const method = channel(p.channel);
    const amount = integer(p.amount, 1, 1e9);
    // Include the cooldown period. A delayed notification may arrive after release:
    // link it for reconciliation only, never reclaim cards held by another order.
    const window = "channel IN (?, 'any') AND amount=? AND created<=? AND expires>?";
    const params = [method, amount, t, t - cooldown];
    const matches = this.all('SELECT id,expires,status,reason FROM so_order WHERE ' + window + ' LIMIT 2', ...params);
    const order = matches.length === 1 ? matches[0] : undefined;
    let status = '未匹配';
    if (matches.length > 1) {
      status = '多笔候选，请人工复查';
      this.run(
        "UPDATE so_order SET status='PAYMENT_PENDING_REVIEW',reason=? WHERE " + window + ' AND status IN ' + pending,
        status,
        ...params,
      );
    } else if (order && ['AWAITING_PAYMENT', 'PAYMENT_PENDING_REVIEW'].includes(order.status)) {
      status = order.expires <= t ? '逾期待复核' : '待核账';
      if (auto && status === '待核账' && Date.now() < order.expires &&
          (order.status === 'AWAITING_PAYMENT' || order.reason === '客户申报付款，请核查官方账单') &&
          !this.get('SELECT 1 FROM so_payment WHERE orderId=?', order.id)) {
        status = this.releaseReceipt(this.order(order.id), method, event);
      } else this.review(order.id, status + '，请核实账单');
    } else if (order) {
      status = '订单已关闭或已核销，请人工复查';
    }
    this.run(
      'INSERT INTO so_payment VALUES(?,?,?,?,?,?)',
      event,
      t,
      method,
      amount,
      order?.id ?? null,
      status,
    );
    this.log('收款通知', order?.id ?? status);
    return this.get('SELECT * FROM so_payment WHERE eventId=?', event)!;
  }
  private review(id: string, reason: string) {
    this.run("UPDATE so_order SET status='PAYMENT_PENDING_REVIEW',reason=? WHERE id=?", reason, id);
    this.log(reason, id);
  }
  private verifyCards(o: Row, status: string) {
    const cards = this.all('SELECT * FROM so_card WHERE orderId=? ORDER BY id', o.id);
    const expected = this.needs(JSON.parse(o.snapshot), o.qty);
    check(
      cards.every((c) => c.status === status && expected.has(c.sku)) &&
        Array.from(expected).every(([k, n]) => cards.filter((c) => c.sku === k).length === n),
      '库存关联异常',
    );
    return cards;
  }
  private confirm(p: Row) {
    const o = this.order(p.id);
    const actual = channel(p.channel === undefined ? o.channel : p.channel);
    check(o.channel === 'any' || o.channel === actual, '到账渠道与订单不符');
    check(!o.paidChannel || o.paidChannel === actual, '已核销渠道不符');
    const ref = this.digest('reference:' + value(p.reference, 128).normalize('NFKC').toUpperCase());
    integer(p.amount, 1, 1e9);
    if (o.reference === ref && o.amount === p.amount) return { status: o.status };
    check(
      ['AWAITING_PAYMENT', 'PAYMENT_PENDING_REVIEW'].includes(o.status),
      '该订单不可核账，过期付款需人工处理',
    );
    check(!this.get('SELECT id FROM so_order WHERE reference=?', ref), '流水已关联其他订单');
    if (o.amount !== p.amount || (o.expires <= Date.now() && o.status === 'AWAITING_PAYMENT')) {
      this.review(o.id, '金额不符或已超时，请复核账单');
      return { status: 'PAYMENT_PENDING_REVIEW' };
    }
    this.settle(o, actual, ref);
    this.run(
      "UPDATE so_payment SET status=CASE WHEN channel=? THEN '订单已人工核账' ELSE '渠道不符，请人工复查' END WHERE orderId=?",
      actual,
      o.id,
    );
    this.log('人工确认到账', o.id);
    return { status: 'PAID' };
  }
  private settle(o: Row, actual: string, ref: string) {
    this.verifyCards(o, 'RESERVED');
    this.run("UPDATE so_card SET status='SOLD' WHERE orderId=?", o.id);
    this.run(
      "UPDATE so_order SET status='PAID',reason='',reference=?,paidAt=?,paidChannel=? WHERE id=?",
      ref,
      Date.now(),
      actual,
      o.id,
    );
  }
  // PAID is the durable outbox. Unknown send results require explicit operator review.
  async deliver(send: (user: string, text: string) => Promise<string>): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const o = this.tx(() => {
        const row = this.get("SELECT * FROM so_order WHERE status='PAID' LIMIT 1");
        if (row)
          this.run(
            "UPDATE so_order SET status='FULFILLING',attempts=attempts+1,sendingAt=? WHERE id=?",
            Date.now(),
            row.id,
          );
        return row;
      });
      if (!o) return;
      let receipt = '';
      try {
        const cards = this.verifyCards(o, 'SOLD')
          .map((c) => this.open(c))
          .join('\n');
        const item = JSON.parse(o.snapshot);
        const format = item.template.includes('{cards}') ? item.template : item.template + '\n{cards}';
        receipt = value(
          await send(o.user, o.name + ' · ' + o.id + '\n' + format.replace('{cards}', () => cards)),
          160,
        );
      } catch {
        /* Never propagate sender errors containing the delivery payload. */
      }
      this.tx(() => {
        const status = receipt ? 'DELIVERED' : 'MANUAL_REVIEW';
        this.run(
          "UPDATE so_order SET status=?,reason=?,deliveredMessage=? WHERE id=? AND status='FULFILLING'",
          status,
          receipt ? '' : '交付未确认，请检查私聊记录',
          receipt,
          o.id,
        );
        this.log(status, o.id);
      });
    }
  }

  private report(since: number) {
    const midnight = Math.floor((Date.now() + 8 * 3600000) / day) * day - 8 * 3600000;
    const totals = this.get(`SELECT count(*) created, count(*) FILTER(WHERE status='CANCELLED') cancelled,
      count(*) FILTER(WHERE status IN ('MANUAL_REVIEW','PAYMENT_PENDING_REVIEW')) review,
      count(*) FILTER(WHERE status='DELIVERED') delivered FROM so_order WHERE NOT ${testFlag}`);
    const settled = " FROM so_order WHERE paidAt IS NOT NULL AND status!='REFUNDED'";
    const valid = settled + ' AND NOT ' + testFlag;
    const tests = this.get(
      'SELECT count(*) testPaid,coalesce(sum(amount),0) testAmount' + settled + ' AND ' + testFlag,
    );
    const paid = this.get(
      `SELECT count(*) paid,coalesce(sum(amount),0) total,
      coalesce(sum(amount) FILTER(WHERE paidAt>=?),0) today,
      coalesce(sum(amount) FILTER(WHERE paidAt>=?),0) session` + valid,
      midnight,
      integer(since, 0, Number.MAX_SAFE_INTEGER),
    );
    const sales = this.all(
      'SELECT sku,sum(qty) qty,sum(amount) amount' + valid + ' GROUP BY sku ORDER BY amount DESC',
    );
    return { ...totals, ...paid, ...tests, sales };
  }
  admin(action: string, p: Row = {}): any {
    const offset = () => (integer(p.page ?? 1, 1, 1000000) - 1) * 30;
    switch (action) {
      case 'products':
        return this.products();
      case 'preview':
        return this.stock(p, false);
      case 'report':
        return this.report(p.since ?? 0);
      case 'payments':
        return this.all('SELECT * FROM so_payment ORDER BY time DESC LIMIT 100');
      case 'audit':
        return this.all('SELECT * FROM so_audit ORDER BY time DESC LIMIT 100');
      case 'cards':
        return this.all(
          'SELECT id,sku,batch,status FROM so_card WHERE sku=? ORDER BY id DESC LIMIT 30 OFFSET ?',
          value(p.sku),
          offset(),
        );
      case 'orders': {
        const filter = [];
        const params: string[] = [];
        if (p.status) {
          filter.push('status=?');
          params.push(value(p.status));
        }
        if (p.q) {
          filter.push('(id=? OR user=? OR sku=?)');
          params.push(...Array(3).fill(value(p.q)));
        }
        return this.all(
          'SELECT ' +
            columns +
            ',reason,note,attempts,paidAt,' + testFlag + ' AS test FROM so_order ' +
            (filter.length ? 'WHERE ' + filter.join(' AND ') : '') +
            ' ORDER BY created DESC LIMIT 30 OFFSET ?',
          ...params,
          offset(),
        ).map((row) => ({ ...row, test: Boolean(row.test) }));
      }
    }
    return this.tx(() => {
      switch (action) {
        case 'product':
          return this.save(p);
        case 'import':
          return this.stock(p, true);
        case 'notify':
          return this.android.record(p);
        case 'confirm':
          return this.manual.record(p);
        case 'disable':
          check(
            this.run(
              "UPDATE so_card SET status='DISABLED' WHERE id=? AND status='AVAILABLE'",
              integer(p.id, 1),
            ).changes,
            '无法停用',
          );
          this.log('停用库存', String(p.id));
          return { ok: true };
        case 'reject':
          check(
            ['AWAITING_PAYMENT', 'PAYMENT_PENDING_REVIEW'].includes(this.order(p.id).status),
            '仅限未核销订单',
          );
          return this.release(p.id, 'CANCELLED');
        case 'note':
          check(
            this.run('UPDATE so_order SET note=? WHERE id=?', value(p.note, 500, false), value(p.id)).changes,
          );
          this.log('备注', p.id);
          return { ok: true };
        case 'resend':
        case 'refund': {
          const o = this.order(p.id);
          check(
            o.paidAt &&
              (['DELIVERED', 'MANUAL_REVIEW'].includes(o.status) ||
                (action === 'refund' && o.status === 'PAID')),
            '订单状态不允许此操作',
          );
          this.run(
            "UPDATE so_order SET status=?,reason='' WHERE id=?",
            action === 'refund' ? 'REFUNDED' : 'PAID',
            p.id,
          );
          this.log(action === 'refund' ? '标记已退款' : '申请原卡补发', p.id);
          return { ok: true };
        }
        default:
          throw new Error('未知订单操作');
      }
    });
  }
}
