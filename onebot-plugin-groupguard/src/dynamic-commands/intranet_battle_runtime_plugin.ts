import { queryBusiness, queryRequestId, recordBusinessError } from '../services/query_delivery_observability';
import { configStateService } from '../core/state-services/config_state_service';
import { loggingStateService } from '../core/state-services/logging_state_service';
import {
  normalizeIntranetPreferredOutput,
  requestIntranetDelivery,
  type IntranetDeliveryRequestFn,
  type IntranetPreferredOutput
} from '../services/intranet_query_service';
import {
  buildIntranetStructuredResult,
  resolveIntranetQueryTimeoutMs
} from './intranet_query_runtime_plugin';
import { registerCommandPluginBatch } from './command_plugin_store';
import type { CommandPlugin } from './command_runtime_plugin';
import type {
  UnifiedCommandExecutionContext,
  UnifiedCommandExecutionResult,
  UnifiedCommandNormalizedInput
} from './types';

const COMMAND_ID = 'builtin.query.battle.intranet';
const TRIGGER = '查战绩';
const PRIORITY = 90;
const FALLBACK_TEXT = '内网查询服务暂时不可用，请稍后再试。';
const DEFAULT_BATTLE_PREFERRED_OUTPUT: IntranetPreferredOutput = 'image';

// The service owns list order and returns an opaque bearer context. Keep it
// in memory, scoped to this exact requester, group, backend and player.
// Never forward QQ identities to the battle service or persist the token.
const BATTLE_CONTEXT_LIMIT = 1024;
const BATTLE_CONTEXT_TTL_MS = 5 * 60_000;
const battleContexts = new Map<string, { token: string; expires: number }>();
const validContextToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value);

function battleContextKey(baseUrl: string, input: UnifiedCommandNormalizedInput, playerId: string): string {
  const group = String(input.groupId || '').trim();
  const user = String(input.userId || '').trim();
  return group && user && playerId ? JSON.stringify([baseUrl, group, user, playerId]) : '';
}

function getBattleContext(key: string): string | undefined {
  if (!key) return undefined;
  const entry = battleContexts.get(key);
  if (!entry) return undefined;
  if (entry.expires <= performance.now()) {
    battleContexts.delete(key);
    return undefined;
  }
  return entry.token;
}

function rememberBattleContext(key: string, token: unknown): void {
  if (!key || !validContextToken(token)) return;
  const now = performance.now();
  for (const [k, entry] of battleContexts) if (entry.expires <= now) battleContexts.delete(k);
  battleContexts.delete(key);
  battleContexts.set(key, { token, expires: now + BATTLE_CONTEXT_TTL_MS });
  while (battleContexts.size > BATTLE_CONTEXT_LIMIT) {
    const first = battleContexts.keys().next().value;
    if (first === undefined) break;
    battleContexts.delete(first);
  }
}

export interface BattleQueryInput {
  playerId: string;
  queryTail: string;
}

function textResult(text: string): UnifiedCommandExecutionResult {
  return {
    ok: true,
    response: {
      type: 'text',
      text
    }
  };
}

export function parseBattleQueryInput(value: unknown):
  | { ok: true; value: BattleQueryInput }
  | { ok: false; reason: string } {
  const raw = String(value || '').trim();
  if (!raw) return { ok: false, reason: '请输入：查战绩张三#12345' };
  if (raw === '帮助') return { ok: true, value: { playerId: '', queryTail: '帮助' } };
  if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, reason: '战绩查询参数格式错误' };
  const firstSpace = raw.search(/\s/);
  const playerRaw = firstSpace < 0 ? raw : raw.slice(0, firstSpace);
  const queryTail = firstSpace < 0 ? '' : raw.slice(firstSpace).trim();
  if (queryTail.length > 128) return { ok: false, reason: '战绩查询后缀过长' };
  const hashIndex = playerRaw.indexOf('#');
  if (hashIndex <= 0 || hashIndex >= playerRaw.length - 1 || playerRaw.lastIndexOf('#') !== hashIndex) {
    return { ok: false, reason: '格式错误，示例：查战绩张三#12345' };
  }
  const gameName = playerRaw.slice(0, hashIndex).trim();
  const tagLine = playerRaw.slice(hashIndex + 1).trim();
  if (!gameName || !tagLine) return { ok: false, reason: '格式错误，示例：查战绩张三#12345' };
  if (tagLine.length < 2 || tagLine.length > 12) {
    return { ok: false, reason: '标签长度需在 2-12 个字符之间' };
  }
  return {
    ok: true,
    value: {
      playerId: `${gameName}#${tagLine}`,
      queryTail
    }
  };
}

export function resolveBattlePreferredOutput(groupId: string): IntranetPreferredOutput {
  const config = configStateService.getConfig() as any;
  const group = configStateService.getGroupSettings(groupId) as any;
  if (group?.useGlobal !== true && Object.prototype.hasOwnProperty.call(group || {}, 'lolQueryOutputFormat')) {
    const groupValue = group.lolQueryOutputFormat;
    if (groupValue !== undefined && groupValue !== '') return normalizeIntranetPreferredOutput(groupValue);
  }
  const profileValue = config?.queryCommandProfiles?.lol_battle?.outputFormat;
  if (profileValue !== undefined && profileValue !== '') return normalizeIntranetPreferredOutput(profileValue);
  return DEFAULT_BATTLE_PREFERRED_OUTPUT;
}

function requestIdFromContext(
  input: UnifiedCommandNormalizedInput,
  context: UnifiedCommandExecutionContext
): string {
  const messageId = String((context.event as any).message_id || '').trim();
  const compact = [
    'gg',
    'battle',
    String(input.groupId || ''),
    String(input.userId || ''),
    messageId || Date.now().toString(36)
  ]
    .filter(Boolean)
    .join('-')
    .replace(/[^A-Za-z0-9_.:-]/g, '_');
  return compact.slice(0, 128);
}

function safeErrorTag(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/https?:\/\/\S+/gi, '[redacted-url]').slice(0, 240);
}

export async function executeBattleIntranetQuery(
  input: UnifiedCommandNormalizedInput,
  context: UnifiedCommandExecutionContext,
  requestFn?: IntranetDeliveryRequestFn
): Promise<UnifiedCommandExecutionResult> {
  const parsed = parseBattleQueryInput(
    input.rawArgument || input.cleanedText.slice(TRIGGER.length)
  );
  if (!parsed.ok) return textResult(parsed.reason);

  const groupId = String(input.groupId || '').trim();
  if (!groupId || input.messageType !== 'group') return textResult('查战绩仅支持群聊使用。');

  const config = configStateService.getConfig() as any;
  const baseUrl = String(config?.lolApiBaseUrl || '').trim();
  if (!baseUrl) {
    return textResult('未配置 LOL API Base，请联系机器人主人完成内网服务地址配置。');
  }

  try {
    const parameters: Record<string, string> = {};
    if (parsed.value.playerId) parameters.name = parsed.value.playerId;
    const contextKey = battleContextKey(baseUrl, input, parsed.value.playerId);
    if (parsed.value.queryTail) {
      parameters.query_tail = parsed.value.queryTail;
      const token = getBattleContext(contextKey);
      if (token) parameters.battle_context = token;
    }
    const { envelope, plan } = await requestIntranetDelivery({
      baseUrl,
      feature: 'battle',
      parameters,
      preferred: resolveBattlePreferredOutput(groupId),
      timeoutMs: resolveIntranetQueryTimeoutMs(),
      requestId: queryRequestId(),
      ...(requestFn ? { requestFn } : {})
    });
    // A pre-BDU API can ignore unknown parameters and return an ordinary
    // battle result. Never deliver that result as an expanded query.
    if (parsed.value.queryTail && envelope.ok && envelope.meta.battle_query_version !== 1) {
      queryBusiness(false);
      recordBusinessError('invalid_response');
      return textResult('战绩查询接口尚未支持扩展参数，请先更新接口服务。');
    }
    if (envelope.ok && envelope.meta.battle_query_version === 1 && envelope.meta.view === 'list') {
      rememberBattleContext(contextKey, envelope.meta.battle_context);
    }
    return buildIntranetStructuredResult(
      plan,
      groupId,
      String((context.event as any).self_id || '0'),
      '🎮 战绩查询',
      '查战绩结果已生成。'
    );
  } catch (error) {
    loggingStateService.warn(`[IntranetQuery] battle request failed: ${safeErrorTag(error)}`);
    return textResult(FALLBACK_TEXT);
  }
}

export function createBattleIntranetCommandPlugin(): CommandPlugin {
  return {
    metadata: {
      id: COMMAND_ID,
      name: 'intranet-battle-query',
      description: 'Route battle queries through the channel-neutral intranet delivery contract',
      version: '1.0.0',
      author: 'system.builtin.intranet-query',
      specVersion: '3.0'
    },
    source: 'plugin',
    definition: {
      id: COMMAND_ID,
      enabled: true,
      priority: PRIORITY,
      featureType: 'query',
      featureKey: 'query.lol_battle',
      scope: 'group',
      allowedGroups: [],
      blockedGroups: [],
      requiresLicense: true,
      permission: 'all',
      trigger: {
        type: 'prefix',
        value: TRIGGER
      },
      parameterSchema: {
        required: [],
        optional: ['name', 'query_tail', 'battle_context']
      },
      provider: {
        type: 'plugin',
        runtime: 'native'
      },
      response: {
        type: 'structured'
      },
      fallbackText: FALLBACK_TEXT
    },
    schema: {
      id: COMMAND_ID,
      name: 'intranet-battle-query',
      enabled: true,
      trigger: TRIGGER,
      triggerType: 'prefix',
      permission: 'all',
      scope: 'group',
      hot: true,
      desc: '内网查战绩最终交付协议',
      source: 'plugin',
      inputSchema: {
        required: [],
        optional: ['name', 'query_tail', 'battle_context']
      },
      outputSchema: {
        supported: ['structured', 'text'],
        defaultType: 'structured'
      }
    },
    defaultConfig: {},
    validate: async () => null,
    execute: (input, context) => executeBattleIntranetQuery(input, context),
    fallback: async () => textResult(FALLBACK_TEXT)
  };
}

let registered = false;

export function registerIntranetBattleCommandPlugins(): void {
  if (registered) return;
  registerCommandPluginBatch([createBattleIntranetCommandPlugin()]);
  registered = true;
}
