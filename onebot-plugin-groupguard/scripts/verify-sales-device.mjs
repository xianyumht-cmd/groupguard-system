import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, unlinkSync, rmdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { request } from 'node:https';
import { Device } from '../src/sales/device.ts';

const rand = () => randomBytes(32).toString('hex');
const db = new DatabaseSync(':memory:');
const key = randomBytes(32);
const seen = [];
const dir = mkdtempSync(join(tmpdir(), 'gg-receipts-'));
const cert = join(dir, 'test.crt'),
  privateKey = join(dir, 'test.key');
delete process.env.GG_RECEIPT_HOST;
let service = new Device(db, key, (e) => seen.push(e));
assert.equal(service.admin('device.status', {}).configured, false);
service.close();
try {
  const gitSSL = 'C:/Program Files/Git/usr/bin/openssl.exe';
  execFileSync(
    existsSync(gitSSL) ? gitSSL : 'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      privateKey,
      '-out',
      cert,
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'pipe' },
  );
  Object.assign(process.env, {
    GG_RECEIPT_HOST: '127.0.0.1',
    GG_RECEIPT_PORT: String(30000 + Math.floor(Math.random() * 17000)),
    GG_RECEIPT_CERT: cert,
    GG_RECEIPT_KEY: privateKey,
  });
  async function boot() {
    service = new Device(db, key, (e) => seen.push(e));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(service.admin('device.status', {}).listening, true);
  }
  await boot();
  const [url, pin, code] = service.admin('device.pair', {}).code.split('|');
  assert.equal(pin.length, 64);
  const device = rand(),
    token = rand();
  function post(p) {
    const body = JSON.stringify({ device, token, nonce: rand(), ts: Date.now(), ...p });
    return new Promise((resolve, reject) => {
      const req = request(
        url + '/v1',
        {
          method: 'POST',
          agent: false,
          ca: readFileSync(cert),
          headers: { 'Content-Length': Buffer.byteLength(body) },
        },
        (r) => {
          r.resume();
          resolve(r.statusCode);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }
  const live = { kind: 'heartbeat', enabled: true };
  assert.equal(await post(live), 403);
  assert.equal(await post({ kind: 'pair', code }), 204);
  assert.equal(await post({ ...live, token: rand() }), 403);
  assert.equal(await post({ ...live, ts: 1 }), 400);
  assert.equal(await post(live), 204);
  assert(service.online());
  const e = {
    kind: 'receipt',
    nonce: rand(),
    id: rand(),
    channel: 'wechat',
    time: Date.now() - 20000,
    amount: 2901,
  };
  assert.equal(await post(e), 204);
  assert.equal(await post(e), 409);
  assert.equal(await post({ ...e, nonce: rand(), amount: 0 }), 422);
  assert.equal(await post({ ...e, nonce: rand(), time: 1 }), 422);
  assert.deepEqual(seen, [{ device, id: e.id, channel: e.channel, time: e.time, amount: e.amount }]);
  service.close();
  await boot();
  assert.equal(service.online(), false);
  assert.equal(await post(live), 204);
  assert.equal(await post(e), 409);
  assert.equal(await post({ ...live, enabled: false }), 204);
  assert.equal(service.online(), false);
  service.admin('device.revoke', {});
  assert.equal(await post(live), 403);
  assert.equal(await post({ kind: 'pair', code }), 403);
  console.log(
    'Receipt TLS, pairing, authentication, restart, heartbeat, validation, replay and revocation passed',
  );
} finally {
  service.close();
  db.close();
  for (const f of [cert, privateKey]) if (existsSync(f)) unlinkSync(f);
  rmdirSync(dir);
}
