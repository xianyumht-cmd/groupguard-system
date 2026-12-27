import assert from 'node:assert/strict';
import { normalizePluginConfig } from '../src/config.ts';
import { configStateService } from '../src/core/state-services/config_state_service.ts';
import { getQueryOverview, testQueryEndpoint } from '../src/standalone/admin/query_api.ts';
import { resolveBattlePreferredOutput } from '../src/dynamic-commands/intranet_battle_runtime_plugin.ts';
import { resolveUnifiedQueryPreferredOutput } from '../src/dynamic-commands/intranet_query_runtime_plugin.ts';
import { normalizeQueryOverviewForWebUi } from '../src/standalone/admin/query_webui_facade.ts';
import { deliverOneBotImageToGroup, fetchOneBotImageFile } from '../src/services/lol_image_delivery.ts';
import { getBuildInfo } from '../src/build_info.ts';

type QueryTestResult = Awaited<ReturnType<typeof testQueryEndpoint>>;

function assertErrorResult(result: QueryTestResult, message: string): asserts result is QueryTestResult & { error: string } {
  assert.ok('error' in result && typeof result.error === 'string', message);
}

function assertHttpResult(result: QueryTestResult, message: string): asserts result is QueryTestResult & {
  error: string;
  response: { ok: boolean; status: number };
  finalReplyPreview: string;
} {
  assert.ok('error' in result && typeof result.error === 'string', `${message}: error`);
  assert.ok('response' in result && result.response && typeof result.response === 'object' && 'status' in result.response, `${message}: response`);
  assert.ok('finalReplyPreview' in result && typeof result.finalReplyPreview === 'string', `${message}: final reply`);
}

const originalConfig = configStateService.getConfig();
const originalFetch = globalThis.fetch;

try {
  configStateService.setConfig(normalizePluginConfig({
    lolApiBaseUrl: 'http://127.0.0.1:5001',
    scammerQueryUrls: ['http://scammer-api.test/query?qq={qq}'],
    eleBuildApiBaseUrl: 'http://ele-api.test/api',
    global: {
      lolQueryRequestTimeoutSeconds: 20
    }
  } as any));

  let requestedUrl = '';
  let requestedInit: RequestInit | undefined;
  let queryFetchCount = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    queryFetchCount += 1;
    requestedUrl = String(input);
    requestedInit = init;
    if (new URL(requestedUrl).pathname.startsWith('/api/v1/')) {
      const query = JSON.parse(String(init?.body));
      return Response.json({
        protocol: query.protocol || 'groupguard-query-delivery.v1',
        ok: true, feature: query.feature, request_id: 'fixture-server', client_request_id: query.request_id,
        delivery: { kind: 'segments', segments: [{ type: 'text', text: '已验证的交付结果' }] },
        error: null, retry: { allowed: false, after_seconds: 0 },
        meta: { view: query.parameters.view, mode: query.parameters.mode }
      });
    }
    return Response.json({ build: 'fixture' });
  }) as typeof fetch;

  const banSuccess = await testQueryEndpoint({ type: 'lol_ban', param: '123456789' });
  const banUrl = new URL(requestedUrl);
  assert.equal(banUrl.pathname, '/api/v1/groupguard/query');
  assert.deepEqual(JSON.parse(String(requestedInit?.body)).parameters, { qq: '123456789' });
  assert.equal(banSuccess.ok, true);
  assert.equal(requestedInit?.redirect, 'manual');

  await assert.rejects(
    () => testQueryEndpoint({ type: 'lol_ban', param: '123456789012' }),
    /5-11/
  );
  await assert.rejects(
    () => testQueryEndpoint({ type: 'not-a-query', param: 'x' }),
    /未知查询类型/
  );

  const beforeCustomFetchCount = queryFetchCount;
  await assert.rejects(
    () => testQueryEndpoint({ type: 'custom', param: 'x', url: 'http://127.0.0.1:5099/private' }),
    /禁止任意 URL/
  );
  assert.equal(queryFetchCount, beforeCustomFetchCount, 'custom URL must be rejected before any outbound request');

  await assert.rejects(
    () => testQueryEndpoint({ type: 'lol_battle', param: 'test#1', headers: { authorization: 'Bearer attacker-controlled' } }),
    /禁止自定义请求头/
  );
  assert.equal(queryFetchCount, beforeCustomFetchCount, 'custom headers must be rejected before any outbound request');

  const scammer = await testQueryEndpoint({
    type: 'scammer',
    param: '12345',
    url: 'http://127.0.0.1:5099/private'
  });
  const scammerUrl = new URL(requestedUrl);
  assert.equal(scammerUrl.hostname, '127.0.0.1');
  assert.deepEqual(JSON.parse(String(requestedInit?.body)).parameters, { identifier_type: 'qq', identifier: '12345' });
  assert.equal(scammer.ok, true);
  const peer = await testQueryEndpoint({ type: 'peer', param: 'wx_example' });
  assert.equal(JSON.parse(String(requestedInit?.body)).feature, 'peer');
  assert.equal(peer.ok, true);

  const ele = await testQueryEndpoint({
    type: 'ele_build',
    param: 'demo-build',
    url: 'http://127.0.0.1:5099/private'
  });
  const eleUrl = new URL(requestedUrl);
  assert.equal(eleUrl.hostname, 'ele-api.test');
  assert.equal(eleUrl.pathname, '/api/build/active/demo-build');
  assert.equal(ele.ok, true);

  const success = await testQueryEndpoint({ type: 'lol_battle', param: 'Fixture#12345 海克斯 表现', region: '艾欧尼亚' });
  const battleUrl = new URL(requestedUrl);
  assert.equal(battleUrl.pathname, '/api/v1/query');
  assert.equal(battleUrl.search, '');
  assert.deepEqual(JSON.parse(String(requestedInit?.body)).parameters, {
    name: 'Fixture#12345', region: 'HN1', mode: 'hextech', view: 'performance'
  });
  assert.equal(success.ok, true);
  assert.equal(success.finalReplyPreview, '已验证的交付结果');
  assert.ok('response' in success && success.response && !('json' in success.response));

  let redirectFetchCount = 0;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    redirectFetchCount += 1;
    assert.equal(init?.redirect, 'manual');
    return new Response(null, {
      status: 302,
      statusText: 'Found',
      headers: { location: 'http://127.0.0.1:5099/private' }
    });
  }) as typeof fetch;
  const redirectRejected = await testQueryEndpoint({
    type: 'lol_battle',
    param: 'ZCG烧火棍丘丘人#73557'
  });
  assert.equal(redirectFetchCount, 1, 'query tester must not follow redirect hops');
  assert.equal(redirectRejected.ok, false);
  assertErrorResult(redirectRejected, 'redirect rejection must include an error');
  assert.equal(redirectRejected.error, 'delivery_redirect_http_302');

  let declaredBodyCancelled = false;
  const declaredOversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Uint8Array.from([1]));
    },
    cancel() {
      declaredBodyCancelled = true;
    }
  });
  globalThis.fetch = (async () => new Response(declaredOversizedStream, {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'content-length': String(256 * 1024 + 1)
    }
  })) as typeof fetch;
  const declaredOversized = await testQueryEndpoint({ type: 'ele_build', param: 'demo-build' });
  assert.equal(declaredOversized.ok, false);
  assertErrorResult(declaredOversized, 'declared oversized response must include an error');
  assert.match(declaredOversized.error, /^upstream_body_too_large_262145$/);
  assert.equal(declaredBodyCancelled, true, 'declared oversized query response must be cancelled before buffering');

  let streamedBodyCancelled = false;
  const streamedOversizedBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(140 * 1024));
    },
    cancel() {
      streamedBodyCancelled = true;
    }
  });
  globalThis.fetch = (async () => new Response(streamedOversizedBody, {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })) as typeof fetch;
  const streamedOversized = await testQueryEndpoint({ type: 'ele_build', param: 'demo-build' });
  assert.equal(streamedOversized.ok, false);
  assertErrorResult(streamedOversized, 'streamed oversized response must include an error');
  assert.match(streamedOversized.error, /^upstream_body_too_large_/);
  assert.equal(streamedBodyCancelled, true, 'streaming query response must be cancelled as soon as the byte limit is exceeded');

  globalThis.fetch = (async () => new Response(JSON.stringify({
    detail: [{ loc: ['query', 'name'], msg: 'Field required' }]
  }), {
    status: 422,
    statusText: 'Unprocessable Entity',
    headers: { 'content-type': 'application/json' }
  })) as typeof fetch;

  const rejected = await testQueryEndpoint({ type: 'ele_build', param: 'demo-build' });
  assert.equal(rejected.ok, false);
  assertHttpResult(rejected, 'HTTP rejection must include response details');
  assert.equal(rejected.error, 'upstream_http_422');
  assert.equal(rejected.response.ok, false);
  assert.equal(rejected.response.status, 422);
  assert.match(rejected.finalReplyPreview, /查询失败：上游 HTTP 422/);

  let imageFetchCount = 0;
  const imageFile = await fetchOneBotImageFile('http://lol-api.test/image', {
    timeoutMs: 1000,
    fetchFn: (async () => {
      imageFetchCount += 1;
      return new Response(Uint8Array.from([137, 80, 78, 71]), {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '4' }
      });
    }) as typeof fetch
  });
  assert.equal(imageFetchCount, 1);
  assert.equal(imageFile, `base64://${Buffer.from([137, 80, 78, 71]).toString('base64')}`);

  let streamedImageBodyCancelled = false;
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Uint8Array.from([1, 2, 3]));
    },
    cancel() {
      streamedImageBodyCancelled = true;
    }
  });
  await assert.rejects(
    () => fetchOneBotImageFile('http://lol-api.test/oversized-stream', {
      timeoutMs: 1000,
      maxBytes: 4,
      fetchFn: (async () => new Response(oversizedStream, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })) as typeof fetch
    }),
    /image_too_large_6/
  );
  assert.equal(streamedImageBodyCancelled, true, 'streaming image download must be cancelled as soon as the byte limit is exceeded');

  let declaredImageBodyCancelled = false;
  const declaredOversizedImageStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Uint8Array.from([1]));
    },
    cancel() {
      declaredImageBodyCancelled = true;
    }
  });
  await assert.rejects(
    () => fetchOneBotImageFile('http://lol-api.test/declared-oversized', {
      timeoutMs: 1000,
      maxBytes: 4,
      fetchFn: (async () => new Response(declaredOversizedImageStream, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '5' }
      })) as typeof fetch
    }),
    /image_too_large_5/
  );
  assert.equal(declaredImageBodyCancelled, true, 'declared oversized image response must be cancelled without buffering the body');

  let deliveredImageOptions: Record<string, any> | null = null;
  await deliverOneBotImageToGroup('805402626', 'http://lol-api.test/image', {
    timeoutMs: 1000,
    fetchFn: (async () => new Response(Uint8Array.from([137, 80, 78, 71]), {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': '4' }
    })) as typeof fetch,
    sendGroupMsg: async (_groupId, _message, options) => {
      deliveredImageOptions = options;
    }
  });
  const capturedDeliveryOptions = deliveredImageOptions as Record<string, any> | null;
  assert.ok(capturedDeliveryOptions, 'successful image delivery must capture send options');
  assert.equal(capturedDeliveryOptions.requireDelivery, true);
  await assert.rejects(
    () => deliverOneBotImageToGroup('805402626', 'http://lol-api.test/image', {
      timeoutMs: 1000,
      fetchFn: (async () => new Response(Uint8Array.from([137, 80, 78, 71]), {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '4' }
      })) as typeof fetch,
      sendGroupMsg: async () => {
        throw new Error('group_send_not_delivered:send_rate_limited');
      }
    }),
    /group_send_not_delivered/
  );

  const build = getBuildInfo();
  assert.equal(build.service, 'groupguard');
  assert.equal(build.config_schema_version, 8);
  assert.equal(build.contract_version, 'groupguard-lol-api.v2');

  const overview = getQueryOverview();
  assert.equal(overview.rows.find((row: any) => row.type === 'lol_ban')?.dataSource, 'local-api');
  assert.equal(overview.rows.find((row: any) => row.type === 'lol_aram_augments')?.trigger, '海斗');

  // Issue #98 follow-up: the public overview API must report the same
  // output defaults as actual delivery and the WebUI, not obsolete text
  // defaults for ban/scammer/peer or a global forward default for battle.
  for (const globalOutput of ['text', 'forward', 'image'] as const) {
    const config = structuredClone(originalConfig) as any;
    config.global = { ...(config.global || {}), lolQueryOutputFormat: globalOutput };
    config.groups = {};
    config.queryCommandProfiles = {};
    configStateService.setConfig(config);

    const rawOverview = getQueryOverview();
    const webUiOverview = normalizeQueryOverviewForWebUi(rawOverview);
    const battleRow = rawOverview.rows.find((row: any) => row.type === 'lol_battle');
    assert.equal(battleRow?.defaultOutputFormat, 'image');
    assert.equal(battleRow?.outputFormat, resolveBattlePreferredOutput('10001'));
    assert.equal(webUiOverview.rows.find((row: any) => row.type === 'lol_battle')?.outputFormat, battleRow?.outputFormat);

    for (const type of ['lol_ban', 'scammer', 'peer']) {
      const row = rawOverview.rows.find((item: any) => item.type === type);
      assert.equal(row?.defaultOutputFormat, globalOutput, `${type} default must follow global output`);
      assert.equal(row?.outputFormat, resolveUnifiedQueryPreferredOutput('10001', [type]));
      assert.equal(webUiOverview.rows.find((item: any) => item.type === type)?.outputFormat, row?.outputFormat);
    }

    config.queryCommandProfiles = {
      lol_battle: { outputFormat: 'forward' },
      scammer: { outputFormat: 'image' }
    };
    configStateService.setConfig(config);
    const profileOverview = getQueryOverview();
    assert.equal(profileOverview.rows.find((row: any) => row.type === 'lol_battle')?.outputFormat,
      resolveBattlePreferredOutput('10001'));
    assert.equal(profileOverview.rows.find((row: any) => row.type === 'scammer')?.outputFormat,
      resolveUnifiedQueryPreferredOutput('10001', ['scammer']));
  }

  configStateService.setConfig(normalizePluginConfig({} as any));
  const unconfigured = getQueryOverview();
  assert.equal(unconfigured.config.lolApiBaseUrl, '');
  assert.equal(unconfigured.config.lanzouUpdatePush.monitorBaseUrl, '');
  assert.ok(unconfigured.validation.errors.some((message: string) => message.includes('LOL API Base 未配置')));

  console.log('query contract verification passed');
} finally {
  configStateService.setConfig(originalConfig);
  globalThis.fetch = originalFetch;
}
