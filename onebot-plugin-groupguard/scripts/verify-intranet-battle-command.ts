import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { INTERACTION_PREFIXES } from '../src/commands/modules/interaction.ts';
import { configStateService } from '../src/core/state-services/config_state_service.ts';
import {
  createBattleIntranetCommandPlugin,
  executeBattleIntranetQuery,
  parseBattleQueryInput,
  resolveBattlePreferredOutput
} from '../src/dynamic-commands/intranet_battle_runtime_plugin.ts';
import {
  GROUPGUARD_QUERY_DELIVERY_PROTOCOL,
  LOL_QUERY_PROTOCOL,
  parseGroupGuardQueryDelivery,
  requestGroupGuardQueryDelivery
} from '../src/services/groupguard_query_delivery_client.ts';
import { normalizeQueryOverviewForWebUi } from '../src/standalone/admin/query_webui_facade.ts';

const fixtureRoot = fileURLToPath(new URL('../contracts/fixtures/groupguard-query-contracts/', import.meta.url));
const runtimeSourcePath = fileURLToPath(new URL('../src/dynamic-commands/intranet_battle_runtime_plugin.ts', import.meta.url));
const commandsSourcePath = fileURLToPath(new URL('../src/commands.ts', import.meta.url));
const legacySourcePath = fileURLToPath(new URL('../src/services/interaction_service.ts', import.meta.url));
const queryWebUiFacadePath = fileURLToPath(new URL('../src/standalone/admin/query_webui_facade.ts', import.meta.url));

async function loadTextEnvelope() {
  const text = await readFile(`${fixtureRoot}/delivery-success-text.json`, 'utf8');
  const parsed = parseGroupGuardQueryDelivery(JSON.parse(text));
  return {
    ...parsed,
    feature: 'battle',
    protocol: LOL_QUERY_PROTOCOL,
    meta: {
      source: 'live',
      stale: false,
      count: 1,
      battle_query_version: 1,
      view: 'overview',
      mode: null,
      player: {
        name: '测试玩家#12345',
        region: '艾欧尼亚',
        rank: '钻石 IV'
      }
    }
  };
}

const plugin = createBattleIntranetCommandPlugin();
assert.equal(plugin.definition.id, 'builtin.query.battle.intranet');
assert.equal(plugin.definition.trigger.type, 'prefix');
assert.equal(plugin.definition.trigger.value, '查战绩');
assert.equal(plugin.definition.featureKey, 'query.lol_battle');
assert.ok(Number(plugin.definition.priority || 0) > 40);
assert.equal(INTERACTION_PREFIXES.includes('查战绩'), false, 'legacy interaction route must not claim 查战绩');

assert.deepEqual(parseBattleQueryInput('张三#12345'), {
  ok: true,
  value: { playerId: '张三#12345', view: 'overview' }
});
assert.deepEqual(parseBattleQueryInput('张三#12345 艾欧尼亚'), {
  ok: true,
  value: { playerId: '张三#12345', view: 'overview', region: 'HN1' }
});
assert.equal(parseBattleQueryInput('张三').ok, false);
assert.equal(parseBattleQueryInput('张三#1').ok, false);
assert.deepEqual(parseBattleQueryInput('张三#12345 海克斯 表现'), {
  ok: true, value: { playerId: '张三#12345', mode: 'hextech', view: 'performance' }
});
assert.deepEqual(parseBattleQueryInput('帮助'), {
  ok: true, value: { playerId: '', view: 'help' }
});
assert.equal(parseBattleQueryInput('张三#12345 ' + 'x'.repeat(129)).ok, false);
for (const [suffix, field, expected] of [
  ['时间', 'view', 'time'], ['详细列表', 'view', 'list'], ['近期战绩', 'view', 'list'],
  ['段位', 'view', 'ranked'], ['英雄池', 'view', 'champions'], ['常用英雄', 'view', 'champions'],
  ['贡献', 'view', 'performance'], ['数据分析', 'view', 'performance'], ['模式', 'view', 'modes'],
  ['海克斯乱斗', 'mode', 'hextech'], ['单双排位', 'mode', 'solo'], ['灵活组排', 'mode', 'flex'],
  ['极地大乱斗', 'mode', 'aram'], ['斗魂竞技场', 'mode', 'arena'], ['第十五场', 'matchIndex', 15],
  ['15', 'matchIndex', 15], ['bGp2 列表', 'region', 'BGP2'], ['表现 海克斯', 'mode', 'hextech']
] as const) {
  const parsed = parseBattleQueryInput('张三#12345 ' + suffix);
  assert.equal(parsed.ok && parsed.value[field], expected, suffix);
}
for (const suffix of ['海克斯 时间', '模式 竞技场', '列表 英雄', '海克斯 灵活', '第16场', '未知后缀']) {
  assert.equal(parseBattleQueryInput('张三#12345 ' + suffix).ok, false, suffix);
}

const envelope = await loadTextEnvelope();
const originalConfig = structuredClone(configStateService.getConfig() as any);
try {
  const preferenceConfig = structuredClone(originalConfig) as any;
  preferenceConfig.global = {
    ...(preferenceConfig.global || {}),
    lolQueryOutputFormat: 'forward'
  };
  preferenceConfig.queryCommandProfiles = {
    ...(preferenceConfig.queryCommandProfiles || {}),
    lol_battle: { outputFormat: 'image' }
  };
  preferenceConfig.groups = {
    '10001': {
      useGlobal: false,
      lolQueryOutputFormat: 'text'
    }
  };
  configStateService.setConfig(preferenceConfig);
  assert.equal(
    resolveBattlePreferredOutput('10001'),
    'text',
    'explicit group override must win over the battle profile'
  );

  preferenceConfig.groups = {
    '10001': {
      useGlobal: true,
      lolQueryOutputFormat: 'forward'
    }
  };
  configStateService.setConfig(preferenceConfig);
  assert.equal(
    resolveBattlePreferredOutput('10001'),
    'image',
    'useGlobal=true must not revive a stale group-level output override'
  );

  preferenceConfig.groups = {};
  preferenceConfig.queryCommandProfiles = {
    lol_battle: { outputFormat: 'forward' }
  };
  configStateService.setConfig(preferenceConfig);
  assert.equal(
    resolveBattlePreferredOutput('10001'),
    'forward',
    'explicit battle profile must override the built-in image default'
  );

  preferenceConfig.queryCommandProfiles = {};
  configStateService.setConfig(preferenceConfig);
  assert.equal(
    resolveBattlePreferredOutput('10001'),
    'image',
    'battle must default to image when neither group nor profile overrides output format'
  );

  const webUiDefault = normalizeQueryOverviewForWebUi({
    base: { defaultOutputFormat: 'forward' },
    config: { lolApiBaseUrl: 'http://127.0.0.1:5001' },
    profiles: {},
    rows: [{ type: 'lol_battle', outputFormat: 'forward', defaultOutputFormat: 'forward' }]
  });
  assert.equal(webUiDefault.rows[0].outputFormat, 'image');
  assert.equal(webUiDefault.rows[0].defaultOutputFormat, 'image');

  const webUiProfile = normalizeQueryOverviewForWebUi({
    base: { defaultOutputFormat: 'forward' },
    config: { lolApiBaseUrl: 'http://127.0.0.1:5001' },
    profiles: { lol_battle: { outputFormat: 'forward' } },
    rows: [{ type: 'lol_battle', outputFormat: 'image', defaultOutputFormat: 'image' }]
  });
  assert.equal(webUiProfile.rows[0].outputFormat, 'forward');

  const config = structuredClone(originalConfig) as any;
  config.lolApiBaseUrl = 'http://192.168.3.100:5001';
  config.global = {
    ...(config.global || {}),
    lolQueryOutputFormat: 'forward',
    lolQueryRequestTimeoutSeconds: 20,
    lolQueryGlobalMinIntervalSeconds: 0,
    lolQueryGroupMinIntervalSeconds: 0
  };
  config.queryCommandProfiles = {
    ...(config.queryCommandProfiles || {}),
    lol_battle: { outputFormat: 'image' }
  };
  config.groups = {
    ...(config.groups || {}),
    '960957757': {
      ...(config.groups?.['960957757'] || {}),
      lolQueryOutputFormat: 'text'
    }
  };
  configStateService.setConfig(config);

  const input = {
    commandId: plugin.definition.id,
    registryVersion: 1,
    rawText: '查战绩 张三#12345 艾欧尼亚',
    cleanedText: '查战绩 张三#12345 艾欧尼亚',
    rawArgument: '张三#12345 艾欧尼亚',
    mappedParameters: {},
    messageType: 'group',
    userId: '123456789',
    groupId: '960957757',
    source: 'dynamic'
  } as any;
  const context = {
    event: {
      message_type: 'group',
      user_id: 123456789,
      group_id: 960957757,
      message_id: 20260729,
      self_id: 755396669,
      raw_message: '查战绩 张三#12345 艾欧尼亚'
    },
    pluginContext: {},
    plugin: {
      metadata: plugin.metadata,
      enabled: true,
      runtimeConfig: {},
      effectiveConfig: {}
    },
    commandContext: {
      rawText: '查战绩 张三#12345 艾欧尼亚',
      cleanedText: '查战绩 张三#12345 艾欧尼亚',
      source: 'dynamic',
      commandId: plugin.definition.id,
      matchedAt: '查战绩'
    }
  } as any;

  let requestCount = 0;
  let capturedPayload: any = null;
  const result = await executeBattleIntranetQuery(
    input,
    context,
    (async (_baseUrl: string, payload: any) => {
      requestCount += 1;
      capturedPayload = payload;
      return envelope;
    }) as any
  );
  assert.equal(requestCount, 1, 'battle command must make exactly one intranet request');
  assert.equal(capturedPayload.feature, 'battle');
  assert.deepEqual(capturedPayload.parameters, {
    name: '张三#12345',
    view: 'overview',
    region: 'HN1'
  });
  assert.equal(capturedPayload.preferred, 'text');
  assert.equal(capturedPayload.protocol, LOL_QUERY_PROTOCOL);
  assert.equal(capturedPayload.annotations, undefined);
  assert.equal(capturedPayload.capabilities.text, true);
  assert.equal(capturedPayload.capabilities.image, true);
  assert.equal(capturedPayload.capabilities.forward, true);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.response.type, 'structured');
    const deliveries = (result.response as any).payload.deliveries;
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].channel, 'group');
    assert.equal(deliveries[0].targetId, '960957757');
    assert.equal(deliveries[0].applyTemplate, false);
  }

  const expanded = await executeBattleIntranetQuery(
    { ...input, rawArgument: '张三#12345 海克斯 表现' },
    context,
    (async (_baseUrl: string, payload: any) => {
      assert.deepEqual(payload.parameters, { name: '张三#12345', view: 'performance', mode: 'hextech' });
      return { ...envelope, meta: { ...envelope.meta, view: 'performance', mode: 'hextech' } };
    }) as any
  );
  assert.equal(expanded.ok, true);
  if (expanded.ok) assert.equal(expanded.response.type, 'structured');

  const priorRequests: Array<{ path: string; parameters: unknown }> = [];
  const priorEnvelope = { ...envelope, protocol: GROUPGUARD_QUERY_DELIVERY_PROTOCOL, meta: {} };
  const priorService: typeof requestGroupGuardQueryDelivery = (baseUrl, payload, opts) =>
    requestGroupGuardQueryDelivery(baseUrl, payload, {
      ...opts,
      fetchFn: async (url, init) => {
        const path = new URL(String(url)).pathname;
        priorRequests.push({ path, parameters: JSON.parse(String(init?.body)).parameters });
        return path === '/api/v1/query'
          ? Response.json({ detail: 'Not Found' }, { status: 404 })
          : Response.json(priorEnvelope);
      }
    });
  const legacy = await executeBattleIntranetQuery(
    { ...input, rawArgument: '张三#12345 海克斯 表现' }, context, priorService
  );
  assert.equal(legacy.ok && legacy.response.type, 'text');
  if (legacy.ok && legacy.response.type === 'text') assert.match(legacy.response.text, /尚未支持扩展参数/);
  assert.equal(priorRequests.length, 1, 'advanced request must not reach the old default route');
  const legacyDefault = await executeBattleIntranetQuery(input, context, priorService);
  assert.equal(legacyDefault.ok && legacyDefault.response.type, 'structured');
  assert.deepEqual(priorRequests.slice(1), [
    { path: '/api/v1/query', parameters: { name: '张三#12345', view: 'overview', region: 'HN1' } },
    { path: '/api/v1/groupguard/query', parameters: { name: '张三#12345', region: 'HN1' } }
  ]);

  const missingPlayer: typeof requestGroupGuardQueryDelivery = (baseUrl, payload, opts) =>
    requestGroupGuardQueryDelivery(baseUrl, payload, {
      ...opts,
      fetchFn: async (url) => {
        assert.equal(new URL(String(url)).pathname, '/api/v1/query');
        return Response.json({
          ...envelope, ok: false, error: { code: 'not_found', user_message: '玩家不存在', retryable: false }
        }, { status: 404 });
      }
    });
  const missing = await executeBattleIntranetQuery(input, context, missingPlayer);
  assert.equal(missing.ok && missing.response.type, 'structured');

  const noCall = async (): Promise<never> => { assert.fail('unexpected service request'); };
  const help = await executeBattleIntranetQuery({ ...input, rawArgument: '帮助' }, context, noCall);
  assert.equal(help.ok && help.response.type, 'text');
  if (help.ok && help.response.type === 'text') assert.match(help.response.text, /战绩查询用法/);
  const listToken = 'A'.repeat(32);
  await executeBattleIntranetQuery(
    { ...input, rawArgument: '张三#12345 海克斯 列表' }, context,
    async () => ({ ...envelope, meta: { ...envelope.meta, view: 'list', mode: 'hextech', battle_context: listToken } })
  );
  const match = await executeBattleIntranetQuery(
    { ...input, rawArgument: '张三#12345 海克斯 第三场' }, context,
    async (_baseUrl, payload) => {
      assert.deepEqual(payload.parameters, {
        name: '张三#12345', mode: 'hextech', view: 'match', match_index: 3, battle_context: listToken
      });
      return { ...envelope, meta: { ...envelope.meta, view: 'match', mode: 'hextech' } };
    }
  );
  assert.equal(match.ok && match.response.type, 'structured');
  for (const other of [
    { ...input, userId: '22222', rawArgument: '张三#12345 海克斯 第3场' },
    { ...input, groupId: '22222', rawArgument: '张三#12345 海克斯 第3场' },
    { ...input, rawArgument: '其他#12345 海克斯 第3场' },
    { ...input, rawArgument: '张三#12345 第3场' },
    { ...input, rawArgument: '张三#12345 hn1 海克斯 第3场' }
  ]) {
    const invalid = await executeBattleIntranetQuery(other, context, noCall);
    assert.equal(invalid.ok && invalid.response.type, 'text');
    if (invalid.ok && invalid.response.type === 'text') assert.match(invalid.response.text, /先查同一玩家/);
  }

  config.groups = {};
  configStateService.setConfig(config);
  let guidance: readonly string[] = [];
  await executeBattleIntranetQuery(input, context, async (_baseUrl, payload) => {
    assert.equal(payload.preferred, 'image');
    guidance = payload.annotations?.lines || [];
    return envelope;
  });
  assert.equal(guidance.length, 4);
  assert.ok(guidance.every(line => Array.from(line).length <= 40));
  for (const suffix of ['时间','列表','第N场','排位','英雄','表现','模式','海克斯','单双排','灵活','大乱斗','竞技场']) {
    assert.ok(guidance.join(' ').includes(suffix), suffix);
  }
  assert.doesNotMatch(guidance.join(' '), /完整使用说明|查战绩 帮助/);

  let failedRequestCount = 0;
  const failed = await executeBattleIntranetQuery(
    input,
    context,
    (async () => {
      failedRequestCount += 1;
      throw new TypeError('fetch failed');
    }) as any
  );
  assert.equal(failedRequestCount, 1, 'network failure must not trigger a second or public request');
  assert.equal(failed.ok, true);
  if (failed.ok) {
    assert.equal(failed.response.type, 'text');
    assert.equal((failed.response as any).text, '内网查询服务暂时不可用，请稍后再试。');
  }
} finally {
  configStateService.setConfig(originalConfig as any);
}

const runtimeSource = (await readFile(runtimeSourcePath, 'utf8')).toLowerCase();
for (const forbidden of ['raw.githubusercontent.com', 'game.gtimg.cn', 'op.gg', 'lolso1.com', '/cross_query']) {
  assert.equal(runtimeSource.includes(forbidden), false, `battle runtime contains forbidden upstream behavior: ${forbidden}`);
}
assert.equal(/\bfetch\s*\(/.test(runtimeSource), false, 'battle runtime must not call fetch directly');

const commandsSource = await readFile(commandsSourcePath, 'utf8');
assert.match(commandsSource, /registerIntranetBattleCommandPlugins\(\)/);
const legacySource = await readFile(legacySourcePath, 'utf8');
assert.match(legacySource, /if \(text\.startsWith\('查战绩'\)\)/, 'legacy battle code should remain reviewable during migration');
const queryWebUiFacadeSource = await readFile(queryWebUiFacadePath, 'utf8');
assert.match(queryWebUiFacadeSource, /查战绩优先级：分群配置 > 单命令配置 > 图片默认/);
assert.match(queryWebUiFacadeSource, /g\.useGlobal!==true&&g\.lolQueryOutputFormat!==undefined/);

console.log('intranet battle command verification passed');
