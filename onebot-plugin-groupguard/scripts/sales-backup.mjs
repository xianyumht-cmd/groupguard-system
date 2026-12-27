// Run with the service account. Keep the external key and backup in separate vaults.
import { DatabaseSync, backup } from 'node:sqlite';
import { resolve, join } from 'node:path';
import { mkdirSync, chmodSync, existsSync, writeFileSync, createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';

const [source, target] = process.argv.slice(2);
const { GG_SALES_QQ: self, GG_SALES_KEY: key } = process.env;
if (!source || !target || !/^\d{5,15}$/.test(self || '') || !/^[a-f0-9]{64}$/i.test(key || ''))
  throw Error('需要数据目录、新备份目录、实例 QQ 和库存密钥');
const name = 'sales-' + self + '.sqlite';
const src = join(resolve(source), name),
  out = join(resolve(target), name);
if (!existsSync(src) || existsSync(target)) throw Error('源库不存在或目标目录已存在');
const original = new DatabaseSync(src, { readOnly: true });
try {
  mkdirSync(target, { mode: 0o700 });
  await backup(original, out);
} finally {
  original.close();
}
chmodSync(out, 0o600);
const db = new DatabaseSync(out, { readOnly: true });
try {
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw Error('备份完整性检查失败');
  const { createHmac } = await import('node:crypto');
  const derived = createHmac('sha256', Buffer.from(key, 'hex'))
    .update('orders:v1:' + self)
    .digest();
  const proof = createHmac('sha256', derived)
    .update('identity:' + self)
    .digest('hex');
  if (db.prepare('SELECT proof FROM so_identity WHERE self=?').get(self)?.proof !== proof)
    throw Error('实例或密钥错误');
} finally {
  db.close();
}
const sum = createHash('sha256');
for await (const chunk of createReadStream(out)) sum.update(chunk);
writeFileSync(join(target, 'SHA256SUMS'), sum.digest('hex') + '  ' + name + '\n', {
  flag: 'wx',
  mode: 0o600,
});
console.log('SQLite 快照、完整性及密钥验证通过');
