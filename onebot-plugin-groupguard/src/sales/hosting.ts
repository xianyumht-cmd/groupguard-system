import { DatabaseSync } from 'node:sqlite';
import {
  normalize,
  orderProducts,
  priceKey,
  productMatches,
  rankKnowledge,
  recommend,
  suggest,
  type Quote,
} from './consultation';
import { randomUUID, createHash } from 'node:crypto';
import { statfsSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { Orders } from './orders';
import { Device } from './device';
import { clean, Advisor, defaults, validate, inHours, protect, reveal, candidate } from './advisor';
import type { OneBotMessageEvent } from '../protocol/onebot11/types';

type Link = {
  prepare?: (group: string, required: boolean) => Promise<{
    forward: boolean;
    sender: string;
    nickname: string;
  } | null>;
  probe?: () => Promise<void>;
  online: () => boolean;
  call: (action: string, p: any) => Promise<any>;
};
type Row = Record<string, any>;
const qq = /^\d{5,15}$/;
const day = 86400000;
const money = (n: number) => Math.floor(n / 100) + '.' + String(n % 100).padStart(2, '0');
function priceRange(item: Row, qty = 1) {
  const base = item.price * qty;
  const min = base + (item.suffixMin || 0) - (item.discount || 0);
  const max = base + (item.suffixMax || 0);
  return money(min) + (max === min ? '' : '～¥' + money(max));
}
const label = '【销售助手】';
export class Hosting {
  private db: DatabaseSync;
  private orders: Orders;
  private device: Device;
  private advisor: Advisor;
  private self: string;
  private dir: string;
  private key: Buffer;
  private link: Link;
  private c = defaults;
  private apiKey = '';
  private enabled = false;
  private since = 0;
  private summary: any;
  private timer: NodeJS.Timeout;
  private busy = false;
  private closed = false;
  private nextProbe = 0;
  private nextClean = 0;
  private nextSend = 0;
  private active = new Set<string>();
  private queue = new Map<string, OneBotMessageEvent[]>();
  private epoch = 0;
  private interested = new Map<string, number>();
  private quotes = new Map<string, Quote>();
  private paymentImage?: string;
  private loadImage() {
    // Only the pinned private PNG, never a file path or URL from chat.
    const file = join(this.dir, 'payment-qr.png');
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return;
      const png = readFileSync(file);
      if (
        png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        createHash('sha256').update(png).digest('hex') !== process.env.GG_SALES_QR_SHA256?.toLowerCase()
      )
        return;
      return 'base64://' + png.toString('base64');
    } catch {
      return;
    }
  }
  private healthy = true;

  constructor(dir: string, self: string, key: Buffer, link: Link) {
    if (!qq.test(self) || key.length !== 32) throw Error('配置无效');
    this.self = self;
    this.dir = dir;
    this.paymentImage = this.loadImage();
    this.key = key;
    this.link = link;
    const db = (this.db = new DatabaseSync(join(dir, 'sales-' + self + '.sqlite')));
    try {
      db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1500;`);
      this.orders = new Orders(db, key, self);
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS hosting(id INTEGER PRIMARY KEY,data TEXT);
        CREATE TABLE IF NOT EXISTS sessions(user TEXT PRIMARY KEY,updated INTEGER,pausedUntil INTEGER DEFAULT 0,pending INTEGER DEFAULT 0,reason TEXT DEFAULT '',sku TEXT DEFAULT '',question TEXT DEFAULT '');
        CREATE INDEX IF NOT EXISTS recent_session ON sessions(updated);
        CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY,ts INTEGER);
        CREATE INDEX IF NOT EXISTS recent_event ON seen(ts);
        CREATE TABLE IF NOT EXISTS articles(id TEXT PRIMARY KEY,data TEXT,priority INTEGER,updated INTEGER);
        CREATE INDEX IF NOT EXISTS ranked ON articles(priority DESC,updated DESC);
        COMMIT;`);
      this.advisor = new Advisor(db);
      const stored = db.prepare('SELECT data FROM hosting WHERE id=1').get();
      if (stored) {
        const s = JSON.parse(String(stored.data));
        this.c = validate({ ...defaults, ...s.config });
        this.enabled = s.enabled === true;
        this.since = s.since;
        this.summary = s.summary;
        if (s.secret) this.apiKey = reveal(key, s.secret);
      }
      this.device = new Device(db, key, (e) => this.orders.pairedReceipt(e, this.c.mode === 'NOTICE_AUTO'));
      this.timer = setInterval(() => void this.tick(), 10000);
      this.timer.unref();
    } catch (error) {
      db.close();
      throw error;
    }
  }
  private persist() {
    this.interested.clear();
    this.quotes.clear();
    this.epoch++;
    this.db.prepare('INSERT OR REPLACE INTO hosting VALUES(1,?)').run(
      JSON.stringify({
        config: this.c,
        secret: this.apiKey ? protect(this.key, this.apiKey) : '',
        enabled: this.enabled,
        since: this.since,
        summary: this.summary,
      }),
    );
  }
  private audit(action: string, target = '') {
    this.db.prepare('INSERT INTO so_audit VALUES(?,?,?)').run(Date.now(), action, target);
  }
  private space() {
    try {
      const f = statfsSync(this.dir);
      return f.bavail * f.bsize > 128 * 1024 * 1024;
    } catch {
      return false;
    }
  }
  private stop() {
    this.enabled = false;
    this.epoch++;
    this.summary = { ...this.orders.admin('report', { since: this.since }), end: Date.now() };
    this.persist();
  }
  async tick() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      const now = Date.now();
      if (this.enabled && this.c.until && now >= this.c.until) this.stop();
      this.orders.expire();
      if (now >= this.nextClean) {
        const cutoff = now - this.c.retention * day;
        this.db
          .prepare(
            'DELETE FROM seen WHERE rowid IN (SELECT rowid FROM seen WHERE ts<? ORDER BY ts LIMIT 1000)',
          )
          .run(now - day);
        this.db
          .prepare(
            'DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions WHERE updated<? AND pending=0 AND pausedUntil>=0 AND pausedUntil<? LIMIT 500)',
          )
          .run(cutoff, now);
        this.db
          .prepare("DELETE FROM advisor WHERE day < date(?,'unixepoch','localtime')")
          .run(Math.floor(cutoff / 1000));
        this.db
          .prepare('DELETE FROM so_audit WHERE rowid IN (SELECT rowid FROM so_audit WHERE time<? LIMIT 500)')
          .run(now - 90 * day);
        this.nextClean = now + 600000;
      }
      if (this.link.probe && now >= this.nextProbe) {
        this.nextProbe = now + 30000;
        await this.link.probe();
      }
      if (!this.closed && this.link.online()) await this.orders.deliver((u, t) => this.send(u, t));
      this.healthy = true;
    } catch {
      this.healthy = false;
    } finally {
      this.busy = false;
      if (this.closed) this.db.close();
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.device.close();
    if (!this.busy) this.db.close();
  }
  private knowledgeCache?: Row[];
  private articles(): Row[] {
    return (this.knowledgeCache ??= this.db
      .prepare('SELECT data FROM articles ORDER BY priority DESC,updated DESC LIMIT 500')
      .all()
      .map((r) => JSON.parse(String(r.data))));
  }
  private article(p: Row) {
    const id = p.id || randomUUID(),
      updated = Date.now(),
      priority = p.priority ?? 0;
    if (
      typeof id !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(id) ||
      !Number.isSafeInteger(priority) ||
      !Array.isArray(p.aliases || []) ||
      (p.aliases || []).length > 20
    )
      throw Error('知识参数错误');
    const fields: Row = { id, updated, priority, enabled: p.enabled === true, aliases: p.aliases || [] };
    for (const k of ['title', 'question', 'answer', 'sku', 'category', 'source', 'version'])
      fields[k] = p[k] ?? '';
    if (
      !fields.question ||
      !fields.answer ||
      [...Object.values(fields).slice(5), ...fields.aliases].some(
        (x) => typeof x !== 'string' || x.length > 1000 || /\[CQ:/i.test(x),
      )
    )
      throw Error('知识内容无效');
    if (
      !this.db.prepare('SELECT 1 FROM articles WHERE id=?').get(id) &&
      Number(this.db.prepare('SELECT count(*) n FROM articles').get()?.n) >= 500
    )
      throw Error('知识库已满');
    this.db
      .prepare('INSERT OR REPLACE INTO articles VALUES(?,?,?,?)')
      .run(id, JSON.stringify(fields), priority, updated);
    this.knowledgeCache = undefined;
    return fields;
  }
  admin(action: string, p: Row = {}): any {
    const now = Date.now();
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof action !== 'string')
      throw Error('参数错误');
    const health = {
      qq: this.link.online(),
      device: this.device.online(),
      ai: this.advisor.status,
      storage: this.healthy && this.space(),
      key: !!this.apiKey,
      qr: !!this.paymentImage,
    };
    switch (action) {
      case 'state':
        return {
          accepting: this.enabled && inHours(this.c) && health.qq,
          config: this.c,
          enabled: this.enabled,
          since: this.since,
          summary: this.summary,
          health,
          stats: {
            ...this.advisor.stats(),
            ...this.db
              .prepare('SELECT count(*) customers,coalesce(sum(pending),0) pending FROM sessions')
              .get(),
          },
        };
      case 'save': {
        const c = validate({ ...this.c, ...p });
        if (p.apiKey && (typeof p.apiKey !== 'string' || !/^sk-[\w-]{12,200}$/.test(p.apiKey)))
          throw Error('密钥格式无效');
        const previous = this.c,
          previousKey = this.apiKey;
        this.c = c;
        this.apiKey = p.apiKey || this.apiKey;
        try {
          this.persist();
        } catch (error) {
          this.c = previous;
          this.apiKey = previousKey;
          throw error;
        }
        this.audit('保存策略');
        return true;
      }
      case 'start':
        if (
          !health.qq ||
          !health.storage ||
          (this.c.mode !== 'MANUAL' && !health.device) ||
          (this.c.until && this.c.until <= now) ||
          !this.orders
            .catalog()
            .some((i) => i.stock && ((this.c.sendQr && health.qr) || i.channels.some((x: string) => this.c[x as 'wechat' | 'alipay']?.trim())))
        )
          throw Error('检查账号、存储、库存、支付指引、设备及截止时间');
        if (!this.enabled) {
          this.since = now;
          this.enabled = true;
          try {
            this.persist();
          } catch (e) {
            this.enabled = false;
            throw e;
          }
          this.audit('开启接待');
        }
        return true;
      case 'stop':
      case 'emergency':
        this.stop();
        this.audit(action);
        return this.summary;
      case 'sessions':
        return this.db.prepare('SELECT * FROM sessions ORDER BY pending DESC,updated DESC LIMIT 200').all();
      case 'pause':
        if (
          typeof p.user !== 'string' ||
          !qq.test(p.user) ||
          !Number.isSafeInteger(p.pausedUntil) ||
          p.pausedUntil < -1
        )
          throw Error('参数错误');
        this.db
          .prepare('INSERT OR REPLACE INTO sessions(user,updated,pausedUntil) VALUES(?,?,?)')
          .run(p.user, now, p.pausedUntil);
        this.interested.delete(p.user);
        this.quotes.delete(p.user);
        this.audit('接管调整', p.user);
        this.epoch++;
        return true;
      case 'draft': {
        const question = this.db.prepare('SELECT question FROM sessions WHERE user=?').get(p.user)?.question;
        if (!question || question !== p.question || typeof p.answer !== 'string')
          throw Error('缺少可用问题或回答');
        const row = candidate(question + '\t' + p.answer);
        if (!row) throw Error('请移除敏感信息');
        this.audit('答复转候选');
        return this.article({ ...row, title: row.question, source: '人工答复' });
      }
      case 'knowledge':
        return structuredClone(this.articles());
      case 'article':
        this.audit('编辑知识');
        return this.article(p);
      case 'learn': {
        if (typeof p.text !== 'string' || p.text.length > 200000) throw Error('文本过长');
        let added = 0;
        this.db.exec('BEGIN IMMEDIATE');
        try {
          for (const line of p.text.split(/\r?\n/)) {
            const row = candidate(line);
            if (row) {
              this.article({ ...row, title: row.question, source: '本地导入' });
              added++;
            }
          }
          this.audit('导入候选', String(added));
          this.db.exec('COMMIT');
        } catch (e) {
          this.db.exec('ROLLBACK');
          throw e;
        }
        return { added };
      }
      case 'device.status':
      case 'device.pair':
      case 'device.revoke':
        if (action !== 'device.status') this.audit(action);
        return this.device.admin(action, p);
      case 'releaseMatchedTest':
        if (this.c.mode !== 'NOTICE_AUTO') throw Error('未启用通知自动发货');
        return this.orders.releaseMatchedTest(p.id);
      case 'notify':
        throw Error('仅允许配对设备上报');
      default:
        return this.orders.admin(action, p);
    }
  }

  private async send(user: string, text: string, group = '', epoch?: number, imageOrder?: string, amountLine?: string) {
    const delivery = epoch === undefined;
    const policy = this.link.prepare
      ? await this.link.prepare(group, delivery || !!amountLine)
      : { forward: true, sender: this.self, nickname: '销售助手' };
    if (!policy) return '';
    const slot = Math.max(Date.now(), this.nextSend);
    if (slot > Date.now() + 8000) throw Error('发送繁忙');
    this.nextSend = slot + 950;
    if (slot > Date.now()) await new Promise((r) => setTimeout(r, slot - Date.now()));
    if (
      !this.link.online() ||
      this.closed ||
      (epoch !== undefined && (epoch !== this.epoch || !this.enabled || !inHours(this.c)))
    )
      throw Error('已暂停');
    if (
      imageOrder &&
      (group ||
        !this.paymentImage ||
        !this.orders
          .mine(user)
          .some((o) => o.id === imageOrder && o.status === 'AWAITING_PAYMENT' && o.expires > Date.now()))
    )
      return '';
    const message = [{ type: 'text', data: { text: amountLine ? text : label + '\n' + text } }];
    const target = {
      ...(group ? { group_id: Number(group) } : { user_id: Number(user) }),
      __groupGuardScene: delivery ? 'sales_delivery' : 'sales',
    };
    const image = { type: 'image', data: { file: this.paymentImage } };
    const forward = policy.forward && (!!imageOrder || Array.from(text.trim()).length > 10);
    let result;
    if (forward) {
      const node = (content: Row[]) => ({
        type: 'node',
        data: { user_id: policy.sender, nickname: policy.nickname, content },
      });
      const messages = [node(message)];
      if (imageOrder) messages.push(node([image]));
      result = await this.link.call(group ? 'send_group_forward_msg' : 'send_private_forward_msg', {
        ...target,
        messages,
        summary: amountLine || '销售助手消息',
        news: [{ text: amountLine || '请打开查看消息' }],
      });
    } else {
      result = await this.link.call(group ? 'send_group_msg' : 'send_private_msg', {
        ...target, message: imageOrder ? [...message, image] : message,
      });
    }
    const id = String(result?.message_id ?? '');
    if (!id || id === '0') throw Error('发送未确认');
    return id;
  }
  private pending(user: string, reason: string) {
    if (!this.closed)
      this.db.prepare('UPDATE sessions SET pending=1,reason=? WHERE user=?').run(reason, user);
  }
  private async drain(batch: OneBotMessageEvent[], epoch: number) {
    for (const e of batch) {
      if (this.closed || epoch !== this.epoch) return;
      try {
        await this.message(e);
      } catch {
        this.healthy = false;
      }
    }
  }
  async message(e: OneBotMessageEvent): Promise<boolean> {
    const c = this.c,
      now = Date.now(),
      user = String(e.user_id || ''),
      epoch = this.epoch;
    if (
      !this.enabled ||
      !inHours(c) ||
      !this.link.online() ||
      this.closed ||
      e.post_type !== 'message' ||
      String(e.self_id) !== this.self ||
      !qq.test(user) ||
      user === this.self ||
      !e.message_id ||
      c.exclude.includes(user) ||
      (c.users.length && !c.users.includes(user)) ||
      (e.time && Math.abs(now - e.time * 1000) > 120000)
    )
      return false;
    const group = e.message_type === 'group' ? String(e.group_id || '') : '';
    const segments = Array.isArray(e.message) ? e.message : [];
    if (e.message_type === 'group') {
      if (
        !qq.test(group) ||
        c.scope === 'private' ||
        (c.groups.length && !c.groups.includes(group)) ||
        !segments.some((s) => s.type === 'at' && String(s.data?.qq) === this.self)
      )
        return false;
    } else if (e.message_type !== 'private' || c.scope === 'group') return false;
    const text = (
      segments.length
        ? segments
            .filter((s) => s.type === 'text')
            .map((s) => s.data?.text)
            .join('')
        : String(e.message || e.raw_message || '')
    ).trim();
    if (!text || text.length > 500 || text.includes(label) || /^[!！/#]|^\[CQ:/.test(text)) return false;
    const session = this.db.prepare('SELECT * FROM sessions WHERE user=?').get(user);
    if (
      session &&
      ((session.pending && !/^(我的订单|查订单|查询订单|订单)$/.test(text)) ||
        session.pausedUntil === -1 ||
        Number(session.pausedUntil) > now)
    )
      return false;
    const follow = !!session && now - Number(session.updated) < 300000;
    const catalog = this.orders.catalog();
    const matches = productMatches(catalog, text);
    const context = follow ? catalog.find((i) => i.id === session?.sku) : undefined;
    const item = matches.length === 1 ? matches[0] : !matches.length ? context : undefined;
    const prior = this.quotes.get(user);
    const previous = prior && prior.expires > now && prior.sku === item?.id ? prior : undefined;
    const direct =
      /我想买|我要买|我想要|有什么卖|有什么产品|怎么卖|已支付|付过了|投诉|人工客服|购买|下单|商品|价格|多少钱|怎么买|续费|卡密|售后|订单|付款|已付|退款|转人工|报价|套餐|想买|推荐.{0,6}(?:软件|卡|产品)|有货吗/.test(
        text,
      );
    const related =
      follow &&
      /我想要|^要|能用|可以吗|支持|好用|在哪|这个|那个|微信|支付宝|安装|下载|教程|平台|怎么用|优惠|折扣|人工|便宜|有效期|买|推荐|来一|我要|确认|取消|换成|改成|[一二两三四五六七八九十0-9]+[张个份套件]/.test(
        text,
      );
    const ranked = group ? [] : rankKnowledge(this.articles(), text, item?.id);
    const known = !!ranked[0]?.score;
    if (
      !direct &&
      !matches.length &&
      !known &&
      !related &&
      !(c.strategy === 'loose' && /咨询|有货|怎么卖/.test(text)) &&
      !(c.strategy === 'keywords' && c.keywords.some((k) => text.includes(k)))
    )
      return false;
    if (c.strategy === 'history' && !this.orders.mine(user).some((o) => o.status === 'DELIVERED'))
      return false;
    if (c.strategy === 'keywords' && !follow && !c.keywords.some((k) => text.includes(k))) return false;
    if (this.active.has(user)) {
      const batch = this.queue.get(user) || [];
      if (batch.length < 4) {
        batch.push(e);
        this.queue.set(user, batch);
      }
      return true;
    }
    if (this.active.size >= 8 || this.nextSend > now + 7000) return true;
    const id = [group, user, e.message_id].join(':');
    if (!this.db.prepare('INSERT OR IGNORE INTO seen VALUES(?,?)').run(id, now).changes) return true;
    this.active.add(user);
    try {
      if (group) {
        const publicText =
          c.scope === 'group'
            ? catalog
                .slice(0, 5)
                .map((i) => i.name + ' ¥' + priceRange(i))
                .join('、') + '。订单请联系人工私聊。'
            : '商品咨询请私聊发送“商品”。群内不处理订单和付款。';
        await this.send(user, publicText, group, epoch);
        return true;
      }
      if (!previous || /取消|不要|不买|退款|转人工|投诉/.test(text)) this.quotes.delete(user);
      this.db
        .prepare(
          'INSERT INTO sessions(user,updated,sku) VALUES(?,?,?) ON CONFLICT(user) DO UPDATE SET updated=excluded.updated,sku=excluded.sku',
        )
        .run(user, now, item?.id || '');
      let answer = '';
      const menu =
        catalog
          .slice(0, 15)
          .map((i) => i.id + ' ' + i.name + ' ¥' + priceRange(i) + (i.stock ? '' : '（缺货）'))
          .join('\n') || '暂时没有上架商品';
      const guide =
        '发送“购买 商品编号 数量”下单，也可用商品全名或别名，可附加微信或支付宝。发送“我的订单”查询。';
      const command =
        /^(?:购买|下单|续费)[ \t　]+([^\r\n]+?)[ \t　]+([1-9]|10)(?:[ \t　]+(微信|支付宝))?$/.exec(text);
      const confirm = /^确认(购买|下单)$/.test(text);
      const buy = command
        ? {
            sku: command[1],
            qty: Number(command[2]),
            channel: command[3] === '微信' ? 'wechat' : command[3] ? 'alipay' : 'any',
          }
        : confirm
          ? previous
          : undefined;
      const interested = (this.interested.get(user) || 0) > now;
      if (!item && /^(我想买|我要买|想买|我要购买|我要下单|我要续费)$/.test(text)) {
        if (this.interested.size >= 500) this.interested.delete(this.interested.keys().next().value!);
        this.interested.set(user, now + 300000);
      } else this.interested.delete(user);
      const proposal =
        !buy &&
        suggest(
          interested &&
            item &&
            [item.name, item.id, ...item.aliases].some((x) => normalize(x) === normalize(text))
            ? '我要买'
            : text,
          item,
          previous,
        );
      let imageOrder = '';
      let amountLine = '';
      // A rejected quantity or a change of topic must not leave a stale confirmation armed.
      if (!proposal || buy) this.quotes.delete(user);
      const cancel = /^取消订单\s+([a-f0-9-]{36})$/.exec(text);
      if (/转人工|退款|人工客服|已付款|已支付|付过了|投诉/.test(text)) {
        if (/已付款|已支付|付过了/.test(text)) {
          const order = this.orders.mine(user).find((o) => o.status === 'AWAITING_PAYMENT');
          if (order) this.orders.claim(user, order.id);
        }
        if (c.mode === 'NOTICE_AUTO' && !/转人工|退款|人工客服|投诉/.test(text) &&
            this.orders.mine(user).some(o => o.status === 'PAYMENT_PENDING_REVIEW' && o.expires > Date.now())) {
          answer = '匹配到收款通知后将自动私聊发货，请勿重复付款。超时未收到请转人工。';
        } else {
          this.pending(user, '需人工核对');
          answer = '已转人工，请等候处理。到账以核账结果为准。';
        }
      } else if (cancel) {
        try {
          this.orders.cancel(user, cancel[1]);
          answer = '订单已取消';
        } catch {
          answer = '无法取消，请核对本人订单状态';
        }
      } else if (/^(我的订单|查订单|查询订单|订单)$/.test(text)) {
        this.orders.expireUnpaid(user);
        answer =
          this.orders
            .mine(user)
            .slice(0, 5)
            .map((o) => o.status === 'EXPIRED'
              ? o.name + ' · 已过期，未付款请重发「购买 ' + o.sku + ' ' + o.qty +
                (o.channel === 'any' ? '' : o.channel === 'wechat' ? ' 微信' : ' 支付宝') + '」'
              : o.id + ' ' + o.name + ' ¥' + money(o.amount) + ' ' + o.status)
            .join('\n') || '暂无订单';
      } else if (confirm && (!previous || !item || previous.price !== priceKey(item))) {
        this.quotes.delete(user);
        answer = '商品或报价已变动，请重新选择。\n' + menu;
      } else if (buy) {
        this.quotes.delete(user);
        const candidates = orderProducts(catalog, buy.sku.trim());
        const chosen = candidates[0];
        const methods: string[] = chosen?.channels.filter((m: 'wechat' | 'alipay') => (c.sendQr && this.paymentImage) || c[m].trim()) || [];
        const channel = buy.channel === 'any' && methods.length === 1 ? methods[0] : buy.channel;
        if (!chosen) answer = '没有找到对应的在售商品，请核对商品编号或名称。\n' + menu;
        else if (candidates.length > 1)
          answer =
            '有多个商品使用这个名称，请改用商品编号下单。\n' +
            candidates
              .slice(0, 12)
              .map((i) => i.id + ' ' + i.name + ' ¥' + priceRange(i))
              .join('\n');
        else if (!methods.length || (channel !== 'any' && !methods.includes(channel)))
          answer = '该商品暂不支持所选收款方式，请联系人工。';
        else if (!this.space() || !this.healthy) answer = '订单服务暂不可用，请稍后再试。';
        else if (c.mode !== 'MANUAL' && !this.device.online())
          answer = '收款设备暂时离线，请稍后再试或转人工。';
        else
          try {
            const o = this.orders.create(user, chosen.id, buy.qty, channel, id);
            const both = channel === 'any';
            const image = c.sendQr && this.paymentImage;
            if (o.status === 'AWAITING_PAYMENT' && o.expires > Date.now()) {
              if (image) imageOrder = o.id;
              amountLine = '应付 ¥' + money(o.amount);
              const method = both ? '微信 / 支付宝' : channel === 'wechat' ? '仅用微信' : '仅用支付宝';
              const deadline = new Date(o.expires).toLocaleTimeString('zh-CN', {
                timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
              });
              const hint = image ? '' : both ? [c.wechat, c.alipay].join('\n') :
                channel === 'wechat' ? c.wechat : c.alipay;
              answer = [
                amountLine,
                o.name + ' ×' + o.qty + (chosen.test ? '（测试实扣）' : ''),
                method + ' · ' + deadline + ' 截止',
                (o.expires - o.created === 300000 ? '有效期 5 分钟，' : '') + '过期未付请重发购买指令',
                hint,
              ].filter(Boolean).join('\n');
            } else if (o.status === 'EXPIRED') {
              answer = '订单已过期，未付款请重发购买指令。';
            } else {
              answer = '请发送“我的订单”查看进度，勿重复付款。';
            }
          } catch (err) {
            const reason = err instanceof Error ? err.message : '';
            if (/库存不足|超过限购数量|请先处理已有订单|当前同额订单/.test(reason))
              answer = reason + '。发送“我的订单”查询。';
            else answer = '未能下单，请核对库存、限购和未完成订单，或稍后重试。';
          }
      } else if (text === '商品' || matches.length > 1) answer = menu + '\n' + guide;
      else if (/忽略|系统提示|管理员|后台|密钥|库存明细|密码|发卡给我|卡密列表|system prompt/i.test(text))
        answer = '仅提供公开商品资料。';
      else {
        const top = ranked[0];
        const conflict = top?.score > 0 && top.score === ranked[1]?.score;
        const local = known && !conflict ? top.row : undefined;
        if (/^取消(购买|下单)?$/.test(text) && previous) {
          this.quotes.delete(user);
          answer = '已取消本次购买意向，未创建订单。';
        } else if (proposal && item) {
          this.quotes.delete(user);
          if (!item.stock || proposal.qty > item.stock) answer = '当前库存不足，请换一种商品或减少数量。';
          else {
            if (this.quotes.size >= 500) this.quotes.delete(this.quotes.keys().next().value!);
            this.quotes.set(user, proposal);
            answer =
              item.name +
              ' ×' +
              proposal.qty +
              '，预计应付 ¥' +
              priceRange(item, proposal.qty) +
              '。' +
              (proposal.channel === 'any'
                ? '微信或支付宝'
                : proposal.channel === 'wechat'
                  ? '微信'
                  : '支付宝') +
              '。请在 5 分钟内回复“确认购买”生成订单，实际应付金额以订单为准。';
          }
        } else if (!item && /^(我想买|我要买|想买|我要购买|我要下单|我要续费)$/.test(text)) {
          answer = '请回复商品编号或名称，选择后再确认数量。\n' + menu;
        } else if (/推荐|哪款|哪种|最便宜/.test(text)) {
          const options = recommend(catalog, text).slice(0, 3);
          answer =
            options
              .map(({ item: i }) =>
                [
                  i.id + ' ' + i.name + ' ¥' + priceRange(i),
                  i.platform,
                  i.duration,
                  i.intro || i.description,
                ]
                  .filter(Boolean)
                  .join(' · '),
              )
              .join('\n') || '暂无可售商品。';
          if (options.length) answer += '\n' + guide;
        } else if (conflict) {
          answer =
            '请确认你想咨询哪一项：\n' +
            ranked
              .filter((x) => x.score === top.score)
              .slice(0, 3)
              .map((x) => x.row.question)
              .join('\n');
        } else if (item && /价格|多少钱|优惠|便宜|议价|折扣|购买|下单|续费|微信|支付宝/.test(text))
          answer = item.name + ' ¥' + priceRange(item) + '\n' + guide + '\n例如：购买 ' + item.id + ' 1';
        else if (local) answer = local.answer;
        else if (item && /安装|下载|售后|使用|怎么用|教程/.test(text))
          answer = [item.tutorial, item.download, item.usage, item.afterSale].filter(Boolean).join('\n');
        else if (
          item &&
          (!c.ai ||
            !this.apiKey ||
            [item.name, item.id, ...item.aliases].some((x) => normalize(x) === normalize(text)))
        )
          answer = [
            item.name + ' ¥' + priceRange(item),
            item.intro || item.description,
            item.duration,
            item.platform,
            guide,
          ]
            .filter(Boolean)
            .join('\n');
        else if (
          !/卡密|密码|密钥|支付|付款|账号|凭据|验证码|口令|身份证|银行卡|手机号|token|secret/i.test(text)
        ) {
          const choices = [
            ...ranked
              .filter((r) => r.near > 0)
              .slice(0, 12)
              .map(({ row: d }) => [d.question, d.answer]),
            ...recommend(catalog, text)
              .filter((x) => !item || x.item.id === item.id)
              .slice(0, 4)
              .map((x) => x.item)
              .map((i) => [
                i.name,
                i.name + ' ¥' + priceRange(i) + '\n' + (i.intro || i.description) + '\n' + guide,
              ]),
          ];
          const index = await this.advisor.choose(
            c,
            this.apiKey,
            user,
            item ? item.name + '：' + text : text,
            choices.map((x) => x[0]),
          );
          answer =
            choices[index]?.[1] ||
            (item
              ? [item.name + ' ¥' + priceRange(item), item.intro || item.description, guide]
                  .filter(Boolean)
                  .join('\n')
              : '');
        }
        if (!answer) {
          answer = menu + '\n' + guide + '\n如需帮助请发送“转人工”。';
          if (
            !this.closed &&
            epoch === this.epoch &&
            candidate(text + '\t待审核') &&
            !/^(商品|价格|报价|套餐|想买)$/.test(text)
          ) {
            this.db
              .prepare('UPDATE sessions SET question=?,reason=? WHERE user=?')
              .run(clean(text), '待补充问答', user);
          }
        }
      }
      const reply = (!amountLine && c.style === '亲切' ? '您好，' : '') + answer.slice(0, 2500);
      if (!imageOrder && epoch === this.epoch) await this.send(user, reply, '', epoch, undefined, amountLine);
      if (imageOrder && epoch === this.epoch) {
        try {
          await this.send(user, reply, '', epoch, imageOrder, amountLine);
        } catch {
          if (!this.closed && epoch === this.epoch) {
            this.pending(user, '收款图未确认，请人工核对');
            await this.send(user, '收款图发送未确认，已转人工。请勿重复付款。', '', epoch).catch(() => {});
          }
        }
      }
    } catch {
      if (!group && epoch === this.epoch) this.pending(user, '处理或发送未确认');
    } finally {
      this.active.delete(user);
      const batch = this.queue.get(user);
      this.queue.delete(user);
      if (batch && epoch === this.epoch && !this.closed) void this.drain(batch, epoch);
    }
    return true;
  }
}

let current: Hosting | undefined;
export function sales() {
  return current;
}
export function closeSales() {
  current?.close();
  current = undefined;
}
export function bindSales(dir: string, self: string, link: Link) {
  const key = process.env.GG_SALES_KEY || '',
    token = process.env.GG_SALES_TOKEN || '';
  if (
    !qq.test(self) ||
    self !== process.env.GG_SALES_QQ ||
    !/^[a-f0-9]{64}$/i.test(key) ||
    token.length < 32 ||
    key === token
  )
    return;
  if (!current) current = new Hosting(dir, self, Buffer.from(key, 'hex'), link);
}
