import { createServer, type Server } from 'node:https';
import { readFileSync } from 'node:fs';
import { createHmac, randomBytes, X509Certificate } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isIPv4 } from 'node:net';

const privateIP = (s: string) => isIPv4(s) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(s);
const id = (s: any) => typeof s === 'string' && /^[a-f0-9]{32,64}$/.test(s);

export class Device {
  private server?: Server;
  private address = '';
  private pin = '';
  private error = '';
  private lastSeen = 0;
  private pairing = '';
  private expiresAt = 0;
  private db: DatabaseSync;
  private key: Buffer;
  private receipt: (e: any) => void;
  private budget = 120;
  private reset = 0;
  constructor(db: DatabaseSync, key: Buffer, onReceipt: (e: any) => void) {
    this.db = db;
    this.key = key;
    this.receipt = onReceipt;
    const host = process.env.GG_RECEIPT_HOST;
    if (!host) return;
    const port = Number(process.env.GG_RECEIPT_PORT || 9443);
    try {
      if (!privateIP(host) || !Number.isInteger(port) || port < 1024 || port > 65535) throw Error();
      const cert = readFileSync(process.env.GG_RECEIPT_CERT!);
      const x = new X509Certificate(cert);
      if (!x.checkIP(host)) throw Error();
      this.pin = x.fingerprint256.replaceAll(':', '').toLowerCase();
      this.address = 'https://' + host + ':' + port;
      db.exec(
        'CREATE TABLE IF NOT EXISTS sales_device (slot INTEGER PRIMARY KEY CHECK(slot=1), device TEXT, mac TEXT); CREATE TABLE IF NOT EXISTS sales_nonce(id TEXT PRIMARY KEY, ts INTEGER); CREATE INDEX IF NOT EXISTS sales_nonce_ts ON sales_nonce(ts)',
      );
      this.server = createServer(
        { cert, key: readFileSync(process.env.GG_RECEIPT_KEY!), minVersion: 'TLSv1.2', maxHeaderSize: 2048 },
        (req, res) => {
          const finish = (status: number) => {
            res.writeHead(status, { Connection: 'close' });
            res.end();
          };
          if (Date.now() > this.reset) {
            this.reset = Date.now() + 60000;
            this.budget = 120;
          }
          if (--this.budget < 0) return finish(429);
          if (
            !privateIP(req.socket.remoteAddress || '') ||
            req.method !== 'POST' ||
            req.url !== '/v1' ||
            !(Number(req.headers['content-length']) <= 1536)
          )
            return finish(400);
          let body = '';
          req.on('error', () => res.destroy());
          req.on('data', (b) => {
            body += b;
          });
          req.on('end', () => {
            try {
              finish(this.accept(JSON.parse(body)));
            } catch {
              finish(400);
            }
          });
        },
      );
      this.server.maxConnections = 8;
      this.server.setTimeout(7000, (socket) => socket.destroy());
      this.server.on('error', () => {
        this.error = '监听失败，请核对地址和端口';
      });
      this.server.listen(port, host);
    } catch {
      this.error = '请检查内网地址、端口、证书 IP 和私钥配置';
    }
  }
  private paired() {
    return (
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sales_device'").get() &&
      this.db.prepare('SELECT * FROM sales_device WHERE slot=1').get()
    );
  }
  private accept(p: any) {
    const now = Date.now();
    if (
      !id(p.device) ||
      !id(p.token) ||
      p.token.length !== 64 ||
      !id(p.nonce) ||
      !Number.isSafeInteger(p.ts) ||
      Math.abs(p.ts - now) > 90000
    )
      return 400;
    const pair = this.paired();
    const mac = createHmac('sha256', this.key)
      .update('device:' + p.token)
      .digest('hex');
    if (!pair) {
      if (p.kind !== 'pair' || !this.pairing || p.code !== this.pairing || now >= this.expiresAt) return 403;
      this.db.prepare('INSERT INTO sales_device VALUES(1,?,?)').run(p.device, mac);
      this.pairing = '';
    } else if (p.device !== pair.device || pair.mac !== mac) return 403;
    this.db.prepare('DELETE FROM sales_nonce WHERE ts<?').run(now - 180000);
    if (!this.db.prepare('INSERT OR IGNORE INTO sales_nonce VALUES(?,?)').run(p.nonce, now).changes)
      return 409;
    if (p.kind === 'heartbeat') this.lastSeen = p.enabled === true ? now : 0;
    else if (p.kind === 'receipt') {
      if (
        !id(p.id) ||
        !['wechat', 'alipay'].includes(p.channel) ||
        !Number.isSafeInteger(p.amount) ||
        p.amount < 1 ||
        p.amount > 100000000 ||
        !Number.isSafeInteger(p.time) ||
        p.time > now + 60000 ||
        p.time < now - 86400000
      )
        return 422;
      // Durable receipt deduplication belongs to the synchronous order transaction.
      this.receipt({ id: p.id, channel: p.channel, amount: p.amount, time: p.time, device: p.device });
    } else if (p.kind !== 'pair') return 400;
    return 204;
  }
  online() {
    return !!this.server?.listening && this.lastSeen > 0 && Math.abs(Date.now() - this.lastSeen) < 180000;
  }
  admin(action: string, _p: any) {
    if (action === 'device.pair') {
      if (!this.server?.listening || this.paired()) throw Error('需先启用接收端并撤销旧配对');
      this.pairing = randomBytes(24).toString('hex');
      this.expiresAt = Date.now() + 300000;
      return { code: [this.address, this.pin, this.pairing].join('|'), expiresAt: this.expiresAt };
    }
    if (action === 'device.revoke') {
      if (this.paired()) this.db.exec('DELETE FROM sales_device');
      this.pairing = '';
      this.lastSeen = 0;
    } else if (action !== 'device.status') throw Error('未知设备操作');
    return {
      configured: !!this.server,
      listening: !!this.server?.listening,
      online: this.online(),
      paired: !!this.paired(),
      address: this.address,
      lastSeen: this.lastSeen,
      error: this.error,
    };
  }
  close() {
    this.server?.close();
    this.server?.closeAllConnections();
    this.lastSeen = 0;
    this.pairing = '';
  }
}
