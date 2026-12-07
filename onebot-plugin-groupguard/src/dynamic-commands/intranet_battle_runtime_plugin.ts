import { queryRequestId } from '../services/query_delivery_observability';
import { LOL_QUERY_PROTOCOL, LOL_QUERY_UNAVAILABLE, type GroupGuardQueryRequest } from '../services/groupguard_query_delivery_client';
import { configStateService } from '../core/state-services/config_state_service';
import { loggingStateService } from '../core/state-services/logging_state_service';
import {
  BATTLE_DELIVERY_MISMATCH,
  normalizeIntranetPreferredOutput,
  requestBattleDelivery,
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

function battleContextKey(baseUrl: string, input: UnifiedCommandNormalizedInput, battle: BattleQueryInput): string {
  const group = String(input.groupId || '').trim();
  const user = String(input.userId || '').trim();
  return group && user && battle.playerId
    ? JSON.stringify([baseUrl, group, user, battle.playerId, battle.region || '', battle.mode || ''])
    : '';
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

const VIEW_ALIASES = {
  time: ['时间'],
  list: ['列表', '详细列表', '近期战绩'],
  ranked: ['排位', '段位'],
  champions: ['英雄', '英雄池', '常用英雄'],
  performance: ['表现', '贡献', '数据分析'],
  modes: ['模式'],
  help: ['帮助']
} as const;
const MODE_ALIASES = {
  hextech: ['海克斯', '海克斯乱斗'],
  solo: ['单双排', '单双排位'],
  flex: ['灵活', '灵活组排'],
  aram: ['大乱斗', '极地大乱斗'],
  arena: ['竞技场', '斗魂竞技场']
} as const;
const REGION_CODES = {
  hn1: ['HN1', '艾欧尼亚'],
  hn10: ['HN10', '黑色玫瑰'],
  tj100: ['TJ100', '联盟四区'],
  tj101: ['TJ101', '联盟五区'],
  nj100: ['NJ100', '联盟一区'],
  gz100: ['GZ100', '联盟二区'],
  cq100: ['CQ100', '联盟三区'],
  bgp2: ['BGP2', '峡谷之巅']
} as const;

const viewByAlias = new Map<string, keyof typeof VIEW_ALIASES>(Object.entries(VIEW_ALIASES).flatMap(([view, aliases]) =>
  aliases.map(alias => [alias, view as keyof typeof VIEW_ALIASES] as const)));
const modeByAlias = new Map<string, keyof typeof MODE_ALIASES>(Object.entries(MODE_ALIASES).flatMap(([mode, aliases]) =>
  aliases.map(alias => [alias, mode as keyof typeof MODE_ALIASES] as const)));
const regionByAlias = new Map(Object.values(REGION_CODES).flatMap(([code, label]) =>
  [[code.toLowerCase(), code], [label, code]] as const));
const chineseMatchNumbers = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三', '十四', '十五'];
const modeFilterViews = new Set(['overview', 'list', 'match', 'champions', 'performance']);
const contentSuffixes = [
  VIEW_ALIASES.time[0], VIEW_ALIASES.list[0], '第N场', VIEW_ALIASES.ranked[0],
  VIEW_ALIASES.champions[0], VIEW_ALIASES.performance[0], VIEW_ALIASES.modes[0]
];
const modeSuffixes = Object.values(MODE_ALIASES).map(([primary]) => primary);
const combination = `${TRIGGER} 示例#12345 ${MODE_ALIASES.hextech[0]} ${VIEW_ALIASES.performance[0]}`;
const matchTip = '选场：先查同一玩家、同一模式的列表，再输入第N场';
const overviewLines = [
  `内容：${contentSuffixes.join(' / ')}`,
  `模式：${modeSuffixes.join(' / ')}`,
  `示例：${combination}`,
  matchTip
];
const listLines = [matchTip, '列表有效期为 5 分钟'];
const helpText = [
  '战绩查询用法', `${TRIGGER} 玩家ID#TAG [大区] [模式] [内容]`, ...overviewLines
].join('\n');

export interface BattleQueryInput {
  playerId: string;
  view: 'overview' | 'match' | keyof typeof VIEW_ALIASES;
  region?: string;
  mode?: keyof typeof MODE_ALIASES;
  matchIndex?: number;
}

function textResult(text: string): UnifiedCommandExecutionResult {
  return { ok: true, response: { type: 'text', text } };
}

export function parseBattleQueryInput(value: unknown):
  | { ok: true; value: BattleQueryInput }
  | { ok: false; reason: string } {
  const raw = String(value || '').trim();
  if (!raw) return { ok: false, reason: '请输入：查战绩张三#12345' };
  if (raw === VIEW_ALIASES.help[0]) return { ok: true, value: { playerId: '', view: 'help' } };
  if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, reason: '战绩查询参数格式错误' };
  const firstSpace = raw.search(/\s/);
  const playerRaw = firstSpace < 0 ? raw : raw.slice(0, firstSpace);
  const tail = firstSpace < 0 ? '' : raw.slice(firstSpace).trim();
  if (Array.from(tail).length > 128) return { ok: false, reason: '战绩查询后缀过长' };
  const [gameName, tagLine, extra] = playerRaw.split('#');
  if (!gameName || !tagLine || extra !== undefined) {
    return { ok: false, reason: '格式错误，示例：查战绩张三#12345' };
  }
  if (tagLine.length < 2 || tagLine.length > 12) {
    return { ok: false, reason: '标签长度需在 2-12 个字符之间' };
  }

  const battle: BattleQueryInput = { playerId: playerRaw, view: 'overview' };
  const tokens = tail ? tail.split(/\s+/u) : [];
  const region = regionByAlias.get(tokens[0]?.toLowerCase() || '');
  if (region) {
    battle.region = region;
    tokens.shift();
  }
  for (const token of tokens) {
    const mode = modeByAlias.get(token);
    if (mode) {
      if (battle.mode) return { ok: false, reason: '只能指定一个游戏模式' };
      battle.mode = mode;
      continue;
    }
    const number = token.match(/^第([0-9]{1,2}|[一二三四五六七八九十]{1,3})场$/u)?.[1]
      || (/^[0-9]{1,2}$/.test(token) ? token : '');
    const view = number ? 'match' : viewByAlias.get(token);
    if (!view) return { ok: false, reason: '不支持的战绩查询后缀，请使用查战绩 帮助' };
    if (battle.view !== 'overview') return { ok: false, reason: '只能指定一种战绩查询内容' };
    if (number) {
      const index = /^\d+$/.test(number) ? Number(number) : chineseMatchNumbers.indexOf(number) + 1;
      if (index < 1 || index > 15) return { ok: false, reason: '对局序号必须为1至15' };
      battle.matchIndex = index;
    }
    battle.view = view;
  }
  if (battle.mode && !modeFilterViews.has(battle.view)) {
    return { ok: false, reason: '该查询内容不支持模式组合' };
  }
  return { ok: true, value: battle };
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

  const battle = parsed.value;
  if (battle.view === 'help') return textResult(helpText);

  const config = configStateService.getConfig() as any;
  const baseUrl = String(config?.lolApiBaseUrl || '').trim();
  if (!baseUrl) {
    return textResult('未配置 LOL API Base，请联系机器人主人完成内网服务地址配置。');
  }

  const parameters: GroupGuardQueryRequest['parameters'] = { name: battle.playerId, view: battle.view };
  if (battle.region) parameters.region = battle.region;
  if (battle.mode) parameters.mode = battle.mode;
  const contextKey = battleContextKey(baseUrl, input, battle);
  if (battle.view === 'match') {
    const token = getBattleContext(contextKey);
    if (!token || battle.matchIndex === undefined) return textResult(matchTip);
    parameters.battle_context = token;
    parameters.match_index = battle.matchIndex;
  }

  const preferred = resolveBattlePreferredOutput(groupId);
  const guidance = battle.view === 'overview' ? overviewLines : battle.view === 'list' ? listLines : undefined;
  const options = {
    baseUrl,
    parameters,
    preferred,
    timeoutMs: resolveIntranetQueryTimeoutMs(),
    requestId: queryRequestId(),
    requestFn
  };
  try {
    const { envelope, plan } = await requestBattleDelivery({
      ...options,
      ...(guidance && (preferred === 'image' || preferred === 'auto')
        ? { annotations: { lines: guidance } }
        : {})
    });
    if (envelope.ok && battle.view === 'list') {
      rememberBattleContext(contextKey, envelope.meta.battle_context);
    }
    if (envelope.ok && envelope.protocol === LOL_QUERY_PROTOCOL && guidance) {
      const tip = { type: 'text' as const, data: { text: guidance.join('\n') } };
      if (plan.kind === 'forward' && plan.nodes.length < 32) plan.nodes.push({ segments: [tip] });
      if (plan.kind === 'segments' && plan.segments.every(segment => segment.type === 'text')) {
        plan.segments.push(tip);
      }
    }
    return buildIntranetStructuredResult(
      plan,
      groupId,
      String((context.event as any).self_id || '0'),
      '🎮 战绩查询',
      '查战绩结果已生成。'
    );
  } catch (error) {
    if (error instanceof Error && error.message === LOL_QUERY_UNAVAILABLE) {
      return textResult('战绩查询接口尚未支持扩展参数，请先更新接口服务。');
    }
    if (error instanceof Error && error.message === BATTLE_DELIVERY_MISMATCH) {
      return textResult('战绩查询接口返回了不匹配的结果，请稍后再试。');
    }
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
        optional: ['name', 'region', 'view', 'mode', 'match_index', 'battle_context']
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
        optional: ['name', 'region', 'view', 'mode', 'match_index', 'battle_context']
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
