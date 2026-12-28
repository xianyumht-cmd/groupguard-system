// Run after bundle:snowluma. Requires ws (can be supplied via NODE_PATH).
// Real single-worker process, disposable state, loopback-only HTTP + synthetic OneBot.
import { createRequire } from 'node:module';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
const { Server: WebSocketServer } = createRequire(import.meta.url)('ws');
const entry = fileURLToPath(new URL('../dist/snowluma-service.mjs', import.meta.url));
assert.ok(existsSync(entry), 'Run npm run bundle:snowluma first');
const host = '127.0.0.1';
const target = 10000001;
const user = 20000002;
const random = () => randomBytes(32).toString('hex');
async function freePort() {
  const s = createServer().listen(0, host);
  await once(s, 'listening');
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}
async function verify(self, wrap = true) {
  const server = new WebSocketServer({ host, port: 0 });
  await once(server, 'listening');
  let socket,
    logins = 0;
  const messages = [];
  server.on('connection', (ws) => {
    socket = ws;
    ws.on('message', (raw) => {
      const { action, echo, params } = JSON.parse(raw);
      let data = {};
      if (action === 'get_login_info') {
        logins++;
        data = { user_id: self, nickname: 'isolated' };
      } else if (action === 'get_status') data = { online: true, good: true };
      else if (action.endsWith('_list')) data = [];
      else if (action.startsWith('send_')) {
        messages.push({ action, ...params });
        data = { message_id: 100 + messages.length };
      }
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, echo, data }));
    });
  });
  const port = await freePort();
  const admin = random(),
    sales = random(),
    card = random();
  const cwd = mkdtempSync(join(tmpdir(), 'gg-runtime-'));
  const stub = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  if (self === target) {
    writeFileSync(join(cwd, 'config.json'), JSON.stringify({ global: {
      botSendWrapperEnabled: wrap, botSendWrapperMode: 'forward', botSendWrapperAllEnabled: true,
      botSendForwardNickname: 'QA', randomDelayMin: 0, randomDelayMax: 0,
    }}));
    mkdirSync(join(cwd, 'data'));
    writeFileSync(join(cwd, 'data', 'payment-qr.png'), stub);
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) =>
      /^(SystemRoot|TEMP|TMP|PATH|WINDIR|ComSpec|LANG|TZ)$/i.test(k),
    ),
  );
  const child = spawn(process.execPath, [entry], {
    cwd,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...env,
      GG_SALES_QR_SHA256: createHash('sha256').update(stub).digest('hex'),
      HOME: cwd,
      USERPROFILE: cwd,
      GROUPGUARD_SERVICE_WORKER: '1',
      GROUPGUARD_WEBUI_HOST: host,
      GROUPGUARD_WEBUI_PORT: String(port),
      GROUPGUARD_WEBUI_TOKEN: admin,
      ONEBOT_WS_URL: 'ws://' + host + ':' + server.address().port,
      ONEBOT_HOST_PROFILE: 'snowluma',
      GG_SALES_QQ: String(target),
      GG_SALES_KEY: random(),
      GG_SALES_TOKEN: sales,
    },
  });
  const closed = once(child, 'close');
  let log = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk) => {
      log = (log + chunk).slice(-100000);
    });
  async function wait(test, label, timeout = 20000) {
    const deadline = Date.now() + timeout;
    do {
      if (child.exitCode !== null) throw Error('Worker exited (' + child.exitCode + ') during ' + label);
      if (await test()) return;
      await sleep(125);
    } while (Date.now() < deadline);
    throw Error('Timeout: ' + label);
  }
  const request = (action, p = {}, headers = {}) =>
    fetch('http://' + host + ':' + port + '/api/sales', {
      method: 'POST',
      signal: AbortSignal.timeout(2500),
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + admin,
        'x-sales-token': sales,
        ...headers,
      },
      body: JSON.stringify({ action, p }),
    });
  async function api(action, p) {
    const r = await request(action, p);
    const body = await r.json();
    assert.equal(body.success, true, action + ': ' + (body.error || r.status));
    return body.data;
  }
  const emit = (id, text, from = user) =>
    socket.send(
      JSON.stringify({
        time: Math.floor(Date.now() / 1000),
        self_id: self,
        user_id: from,
        post_type: 'message',
        message_type: 'private',
        sub_type: 'friend',
        message_id: id,
        message: [{ type: 'text', data: { text } }],
        raw_message: text,
        sender: { user_id: from, nickname: 'virtual' },
      }),
    );
  try {
    await wait(
      async () =>
        logins > 0 &&
        (await request('state').then(
          () => true,
          () => false,
        )),
      'OneBot identity + WebUI',
    );
    const files = () => readdirSync(cwd, { recursive: true }).filter((name) => /sales-.*\.sqlite/.test(name));
    if (self !== target) {
      assert.equal((await request('state')).status, 503);
      assert.equal(files().length, 0);
      console.log('non-target: no sales database, API disabled');
      return;
    }
    assert.equal((await request('state', {}, { authorization: '' })).status, 401);
    assert.equal((await request('state', {}, { 'x-sales-token': '' })).status, 403);
    assert.equal((await request('state', {}, { origin: 'https://invalid.example' })).status, 403);
    assert.equal((await api('state')).enabled, false);
    assert.ok(files().length > 0);
    assert.deepEqual(await api('knowledge'), []);
    assert.deepEqual(await api('products'), []);
    assert.deepEqual(await api('orders'), []);
    await api('save', { sendQr: true, wechat: 'isolated test channel', alipay: 'isolated alternate' });
    await api('product', {
      id: 'test1',
      name: '测试商品（虚拟卡密）',
      aliases: ['测试商品'],
      price: 300,
      enabled: true,
    });
    await api('import', { sku: 'test1', text: card });
    await api('start');
    assert.ok((await api('state')).accepting);
    emit(1, '商品', self);
    // A signed numeric ID, its transport replay, and a second distinct negative ID.
    const purchaseId = wrap ? -2147483648 : 2;
    emit(purchaseId, '购买 测试商品 1');
    emit(purchaseId, '购买 测试商品 1');
    await wait(() => messages.length > 0, 'purchase reply');
    const orders = await api('orders');
    assert.equal(orders.length, 1, messages[0]?.messages?.[0]?.data.content[0].data.text);
    assert.equal(orders[0].sku, 'test1');
    assert.equal(orders[0].channel, 'any');
    const [{ id, status, amount }] = orders;
    assert.equal(status, 'AWAITING_PAYMENT');
    assert.equal(amount, 300);
    const orderCard = messages[0];
    const action = wrap ? 'send_private_forward_msg' : 'send_private_msg';
    assert.equal(orderCard.action, action);
    assert.ok(!('__groupGuardScene' in orderCard));
    const content = wrap ? orderCard.messages.flatMap((node) => node.data.content) : orderCard.message;
    if (wrap) {
      assert.equal(orderCard.messages.length, 2);
      assert.equal(orderCard.messages[0].data.user_id, String(target));
      assert.equal(orderCard.messages[0].data.nickname, 'QA');
    }
    const text = content[0].data.text;
    assert.ok(text.startsWith('应付 ¥3.00\n'));
    assert.ok(!text.includes(id));
    assert.equal(text.split('\n').length, 4);
    assert.match(text, /有效期 5 分钟/);
    assert.equal(orders[0].expires - orders[0].created, 300000);
    if (wrap) assert.equal(orderCard.news[0].text, '应付 ¥3.00');
    assert.equal(content[1].type, 'image');
    assert.equal(content[1].data.file, 'base64://' + stub.toString('base64'));
    assert.ok(!JSON.stringify(messages).includes(card));
    emit(-2, '我的订单');
    await wait(() => messages.length >= 2, 'signed order query');
    assert.ok(JSON.stringify(messages[1]).includes(id));
    assert.equal((await api('orders')).length, 1);
    await api('stop');
    assert.equal((await api('state')).accepting, false);
    emit(3, '购买 test1 1 微信', 30000003);
    await api('confirm', { id, amount, channel: 'wechat', reference: random() });
    await wait(async () => (await api('orders'))[0]?.status === 'DELIVERED', 'durable delivery after stop');
    assert.equal(messages.length, 3);
    assert.ok(messages.every((m) => m.action === action && m.user_id === user));
    assert.ok(JSON.stringify(messages[2]).includes(card));
    assert.equal((await api('report')).total, amount);
    assert.equal((await api('orders')).length, 1);
    assert.ok(!log.includes(card));
    console.log(
      'target: auth, default off, start, deduplicated purchase, stop, confirmation, private delivery and report passed',
    );
  } finally {
    if (child.exitCode === null) child.kill();
    await closed;
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}
await verify(target + 1);
await verify(target);
await verify(target, false);
