import { configStateService } from '../../core/state-services/config_state_service';
import { saveConfigStrict } from '../../commands/common';
import { parseBattleQueryInput } from '../../dynamic-commands/intranet_battle_runtime_plugin';
import { parseRiskIdentifier } from '../../dynamic-commands/intranet_risk_runtime_plugin';
import {
  normalizeIntranetPreferredOutput,
  requestBattleDelivery,
  requestIntranetDelivery,
  type IntranetDeliveryRequestOptions
} from '../../services/intranet_query_service';
import { ARAM_COMMAND_NAME } from '../../dynamic-commands/aram_command_names';
import { applyPatch } from './object_patch';
import type { SnowLumaAdminServerOptions } from './types';

const MAX_BODY_PREVIEW = 12000;
const MAX_RESPONSE_BODY_BYTES = 256 * 1024;

type QueryType = 'lol_ban' | 'lol_battle' | 'lol_hidden' | 'lol_shard' | 'lol_aram_augments' | 'scammer' | 'peer' | 'ele_build' | 'custom';
const QUERY_TYPE_SET = new Set<QueryType>([
  'lol_ban', 'lol_battle', 'lol_hidden', 'lol_shard', 'lol_aram_augments',
  'scammer', 'peer', 'ele_build', 'custom'
]);

type QueryCommandProfile = {
  outputFormat?: string;
  wrapperMode?: 'global' | 'none' | 'forward';
  enabled?: boolean;
  note?: string;
};

const QUERY_TYPES: Array<{ type: QueryType; name: string; trigger: string; featureKey?: string; dataSource: string; }> = [
  { type: 'lol_ban', name: '查封号', trigger: '查封号', featureKey: 'query.lol_ban', dataSource: 'local-api' },
  { type: 'lol_battle', name: '查战绩', trigger: '查战绩', featureKey: 'query.lol_battle', dataSource: 'local-api' },
  { type: 'lol_hidden', name: '查隐藏', trigger: '查隐藏', featureKey: 'query.lol_hidden', dataSource: 'local-api' },
  { type: 'lol_shard', name: '查合集', trigger: '查合集', featureKey: 'query.lol_shard', dataSource: 'local-api' },
  { type: 'lol_aram_augments', name: ARAM_COMMAND_NAME, trigger: ARAM_COMMAND_NAME, featureKey: 'query.lol_aram_augments', dataSource: 'local-api' },
  { type: 'scammer', name: '骗子查询', trigger: '查骗子', featureKey: 'query.scammer', dataSource: 'local-api' },
  { type: 'peer', name: '同行查询', trigger: '查同行', featureKey: 'query.peer', dataSource: 'local-api' },
  { type: 'ele_build', name: 'ELE下载', trigger: 'ELE下载', featureKey: 'dynamic.ele_build', dataSource: 'external' }
];

function getConfigAny(): any {
  return configStateService.getConfig() as any;
}

function getGlobalAny(): any {
  return configStateService.getGlobalSettings() as any;
}

function enabledSwitch(map: any, key: string): boolean {
  return !map || map[key] !== false;
}

function maskSecret(text: any): string {
  const s = String(text || '');
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

function getProfiles(config: any): Record<string, QueryCommandProfile> {
  return config.queryCommandProfiles && typeof config.queryCommandProfiles === 'object' && !Array.isArray(config.queryCommandProfiles)
    ? config.queryCommandProfiles
    : {};
}

function getProfile(config: any, type: QueryType): QueryCommandProfile {
  return getProfiles(config)[type] || {};
}

function defaultOutputFor(config: any, global: any, type: QueryType): string {
  // The raw /api/query/overview contract must agree with the runtime and
  // WebUI: battle defaults to image, while the other intranet queries follow
  // the configured global output unless their profile overrides it.
  if (type === 'lol_battle' || type === 'lol_shard' || type === 'lol_aram_augments') return 'image';
  if (type === 'ele_build') return 'text';
  return global.lolQueryOutputFormat || 'forward';
}

function outputFormatFor(config: any, global: any, type: QueryType): string {
  return getProfile(config, type).outputFormat || defaultOutputFor(config, global, type);
}

function wrapperModeFor(config: any, type: QueryType): string {
  return getProfile(config, type).wrapperMode || 'global';
}

function rowUrl(config: any, type: QueryType): string {
  if (type === 'lol_ban') return config.lolApiBaseUrl || '';
  if (type === 'lol_battle') return config.lolApiBaseUrl || '';
  if (type === 'lol_hidden') return config.lolApiBaseUrl || config.lolQueryUrl || '';
  if (type === 'lol_shard') return config.lolApiBaseUrl || '';
  if (type === 'lol_aram_augments') return config.lolApiBaseUrl || '';
  if (type === 'scammer' || type === 'peer') return config.lolApiBaseUrl || '';
  if (type === 'ele_build') return config.eleBuildApiBaseUrl || '';
  return '';
}

function isQueryEnabled(config: any, global: any, type: QueryType): boolean {
  const featureSwitches = global.featureSwitches || {};
  const commandSwitch = global.lolQueryCommandSwitch || {};
  const profile = getProfile(config, type);
  if (profile.enabled === false) return false;
  const baseEnabled = global.masterEnabled !== false && global.queryEnabled !== false && global.disableLolQuery !== true;
  if (type === 'lol_ban') return baseEnabled && enabledSwitch(featureSwitches, 'query.lol_ban') && commandSwitch.banQuery !== false;
  if (type === 'lol_battle') return baseEnabled && enabledSwitch(featureSwitches, 'query.lol_battle') && commandSwitch.battleQuery !== false;
  if (type === 'lol_hidden') return baseEnabled && enabledSwitch(featureSwitches, 'query.lol_hidden') && commandSwitch.hiddenQuery !== false;
  if (type === 'lol_shard') return baseEnabled && enabledSwitch(featureSwitches, 'query.lol_shard');
  if (type === 'lol_aram_augments') return baseEnabled && enabledSwitch(featureSwitches, 'query.lol_aram_augments');
  if (type === 'scammer') return global.masterEnabled !== false && global.queryEnabled !== false && enabledSwitch(featureSwitches, 'query.scammer');
  if (type === 'peer') return global.masterEnabled !== false && global.queryEnabled !== false && enabledSwitch(featureSwitches, 'query.peer');
  if (type === 'ele_build') return global.masterEnabled !== false && global.queryEnabled !== false && global.dynamicCommandEnabled !== false;
  return false;
}

function validateUrlValue(label: string, value: any, required = false): string[] {
  const warnings: string[] = [];
  const text = String(value || '').trim();
  if (!text) {
    if (required) warnings.push(`${label} 为空`);
    return warnings;
  }
  if (!/^https?:\/\//i.test(text)) warnings.push(`${label} 不是 http/https 地址`);
  if (/\s/.test(text)) warnings.push(`${label} 包含空白字符`);
  try {
    const u = new URL(text.replaceAll('{qq}', '10000').replaceAll('{query}', 'test').replaceAll('{keyword}', 'test').replaceAll('$qq', '10000'));
    const host = u.hostname.toLowerCase();
    const parts = host.split('.').filter(Boolean);
    const tld = parts[parts.length - 1] || '';
    if (parts.length < 2) warnings.push(`${label} 域名看起来不完整`);
    if (tld.length > 6 && !['localhost'].includes(host)) warnings.push(`${label} 顶级域名 ${tld} 较可疑，请确认是否写完整`);
    if (host.startsWith('m.') && !u.pathname.includes('/')) warnings.push(`${label} 像移动端短域名但缺少路径，请确认是否完整`);
  } catch {
    warnings.push(`${label} URL 格式可能不正确`);
  }
  return warnings;
}

function validateConfig(config: any): { warnings: string[]; errors: string[]; } {
  const warnings: string[] = [];
  const errors: string[] = [];
  warnings.push(...validateUrlValue('查封号兼容备用 URL', config.lolBanPrimaryUrl, false));
  warnings.push(...validateUrlValue('LOL API Base', config.lolApiBaseUrl, false));
  if (!String(config.lolApiBaseUrl || '').trim()) {
    errors.push(`LOL API Base 未配置；查封号、查战绩、查合集和${ARAM_COMMAND_NAME}无法使用统一内网服务。`);
  }
  warnings.push(...validateUrlValue('战绩查询 URL', config.lolQueryUrl, false));
  if (String(config.shardDataUrl || '').trim() || String(config.shardHeroListUrl || '').trim()) {
    warnings.push('合集数据 URL 与英雄列表 URL 已废弃；真实“查合集”和 WebUI 测试器只使用 LOL API Base。');
  }
  warnings.push(...validateUrlValue('ELE API Base', config.eleBuildApiBaseUrl, false));
  const lanzouTemplate = String(config?.lanzouUpdatePush?.messageTemplate || '');
  if (lanzouTemplate.includes('\uFFFD') || /\?{3,}|(锛|銆|鈥|娴嬪|缃戠|鏇存柊)/.test(lanzouTemplate)) {
    errors.push('蓝奏更新消息模板疑似存在乱码，请重新保存为 UTF-8 中文模板。');
  }
  warnings.push(...validateUrlValue('骗子举报 URL', config.scammerReportUrl, false));
  const scammerUrls = Array.isArray(config.scammerQueryUrls) ? config.scammerQueryUrls : [];
  scammerUrls.forEach((url: string, index: number) => warnings.push(...validateUrlValue(`骗子查询 URL #${index + 1}`, url, false)));
  return { warnings, errors };
}

export function getQueryOverview() {
  const config = getConfigAny();
  const global = getGlobalAny();
  const featureSwitches = global.featureSwitches || {};
  const commandSwitch = global.lolQueryCommandSwitch || {};
  const profiles = getProfiles(config);
  const rows = QUERY_TYPES.map(item => ({
    type: item.type,
    name: item.name,
    enabled: isQueryEnabled(config, global, item.type),
    featureKey: item.featureKey || '',
    trigger: item.trigger,
    dataSource: item.dataSource,
    url: rowUrl(config, item.type),
    heroListUrl: '',
    backupUrls: item.type === 'lol_ban' && Array.isArray(config.lolBanBackupUrls) ? config.lolBanBackupUrls.length : undefined,
    urlCount: item.type === 'scammer' && Array.isArray(config.scammerQueryUrls) ? config.scammerQueryUrls.length : undefined,
    outputFormat: outputFormatFor(config, global, item.type),
    defaultOutputFormat: defaultOutputFor(config, global, item.type),
    wrapperMode: wrapperModeFor(config, item.type),
    profile: getProfile(config, item.type)
  }));

  return {
    ok: true,
    base: {
      masterEnabled: global.masterEnabled !== false,
      queryEnabled: global.queryEnabled !== false,
      disableLolQuery: global.disableLolQuery === true,
      dynamicCommandEnabled: global.dynamicCommandEnabled !== false,
      timeoutSeconds: global.lolQueryRequestTimeoutSeconds ?? 20,
      globalMinIntervalSeconds: global.lolQueryGlobalMinIntervalSeconds ?? 1,
      groupMinIntervalSeconds: global.lolQueryGroupMinIntervalSeconds ?? 2,
      globalRateLimitPerMinute: global.lolQueryGlobalRateLimitPerMinute ?? 120,
      groupRateLimitPerMinute: global.lolQueryGroupRateLimitPerMinute ?? 20,
      groupDailyLimit: global.lolQueryDailyLimit ?? 200,
      defaultOutputFormat: global.lolQueryOutputFormat || 'forward',
      wrapperEnabled: global.botSendWrapperEnabled === true,
      wrapperQueryEnabled: global.botSendWrapperQueryEnabled === true,
      wrapperAllEnabled: global.botSendWrapperAllEnabled === true
    },
    rows,
    profiles,
    config: {
      lolApiBaseUrl: config.lolApiBaseUrl || '',
      lolQueryUrl: config.lolQueryUrl || '',
      lolAuthKey: maskSecret(config.lolAuthKey),
      lolBanPrimaryUrl: config.lolBanPrimaryUrl || '',
      lolBanBackupUrls: config.lolBanBackupUrls || [],
      eleBuildApiBaseUrl: config.eleBuildApiBaseUrl || '',
      shardDataUrl: config.shardDataUrl || '',
      shardHeroListUrl: config.shardHeroListUrl || '',
      shardImageUrlTemplate: config.shardImageUrlTemplate || '',
      shardQueryOutputFormat: config.shardQueryOutputFormat || 'image',
      shardLegacyConfigDeprecated: true,
      scammerQueryUrls: config.scammerQueryUrls || [],
      scammerReportUrl: config.scammerReportUrl || '',
      lanzouUpdatePush: {
        enabled: config.lanzouUpdatePush?.enabled === true,
        monitorBaseUrl: config.lanzouUpdatePush?.monitorBaseUrl || '',
        groupIds: Array.isArray(config.lanzouUpdatePush?.groupIds) ? config.lanzouUpdatePush.groupIds : [],
        privateUserIds: Array.isArray(config.lanzouUpdatePush?.privateUserIds) ? config.lanzouUpdatePush.privateUserIds : [],
        messageTemplate: config.lanzouUpdatePush?.messageTemplate || '{message}',
        includeDiffSummary: config.lanzouUpdatePush?.includeDiffSummary !== false
      }
    },
    validation: validateConfig(config),
    featureSwitches,
    commandSwitch
  };
}

export function patchQueryConfig(options: SnowLumaAdminServerOptions, patch: Record<string, any>) {
  const config = getConfigAny();
  const next = applyPatch(config, patch || {});
  configStateService.setConfig(next);
  saveConfigStrict(options.ctx);
  return getQueryOverview();
}

function buildEleTestUrl(param: string): string {
  const base = String(getConfigAny().eleBuildApiBaseUrl || 'http://www.ele00001.cc.cd/api').replace(/\/+$/, '');
  return base + '/build/active/' + encodeURIComponent(param);
}

function assertSafeTestUrl(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('查询测试器仅允许 http/https 数据源');
  }
}

function assertNoCustomHeaders(payload: any): void {
  if (payload?.headers === undefined || payload?.headers === null) return;
  if (typeof payload.headers === 'object' && !Array.isArray(payload.headers) && Object.keys(payload.headers).length === 0) return;
  throw new Error('WebUI 查询测试器已禁止自定义请求头；请在受控的数据源配置中完成鉴权');
}

async function readResponseBodyLimited(response: Response, maxBytes = MAX_RESPONSE_BODY_BYTES): Promise<string> {
  const declared = Number(response.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel(); } catch {}
    throw new Error(`upstream_body_too_large_${Math.trunc(declared)}`);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let body = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new Error(`upstream_body_too_large_${total}`);
    }
    body += decoder.decode(value, { stream: true });
  }
  body += decoder.decode();
  return body;
}

const INTRANET_TEST_FEATURES = {
  lol_ban: 'lolban', lol_battle: 'battle', lol_shard: 'shard',
  lol_aram_augments: 'aram', scammer: 'scammer', peer: 'peer'
} as const;

function previewReply(plan: Awaited<ReturnType<typeof requestIntranetDelivery>>['plan']): string {
  if (plan.kind === 'forward') return '合并转发 ' + plan.nodes.length + ' 个节点';
  const text = plan.segments
    .map(segment => segment.type === 'text' ? segment.data.text : '')
    .filter(Boolean).join('\n').trim();
  const images = plan.segments.filter(segment => segment.type === 'image').length;
  return text || '接口返回 ' + images + ' 张图片';
}

function diagnosticParameters(
  type: keyof typeof INTRANET_TEST_FEATURES, param: string, region: unknown
): IntranetDeliveryRequestOptions['parameters'] {
  if (type === 'lol_ban') return { qq: param };
  if (type === 'lol_shard' || type === 'lol_aram_augments') return { hero: param };
  if (type === 'scammer' || type === 'peer') {
    const identifier = parseRiskIdentifier(param);
    if (!identifier) throw new Error('请输入有效的QQ号或微信号');
    return { identifier_type: identifier.type, identifier: identifier.value };
  }
  const [player, ...suffix] = param.split(/\s+/);
  const command = [player, String(region || '').trim(), ...suffix].filter(Boolean).join(' ');
  const parsed = parseBattleQueryInput(command);
  if (!parsed.ok) throw new Error(parsed.reason);
  const battle = parsed.value;
  if (battle.view === 'help' || battle.view === 'match') {
    throw new Error('帮助和指定场次请在群聊中使用，指定场次需要对应列表的上下文');
  }
  return {
    name: battle.playerId, view: battle.view,
    ...(battle.region ? { region: battle.region } : {}),
    ...(battle.mode ? { mode: battle.mode } : {})
  };
}

async function testIntranetQuery(type: keyof typeof INTRANET_TEST_FEATURES, param: string, payload: any) {
  const config = getConfigAny();
  const global = getGlobalAny();
  const baseUrl = String(config.lolApiBaseUrl || '').trim();
  if (!baseUrl) throw new Error('未配置 lolApiBaseUrl');
  const feature = INTRANET_TEST_FEATURES[type];
  const parameters = diagnosticParameters(type, param, payload?.region);
  const preferred = normalizeIntranetPreferredOutput(outputFormatFor(config, global, type));
  const timeoutMs = Math.max(3000, Math.min(Number(payload?.timeoutMs || (global.lolQueryRequestTimeoutSeconds || 20) * 1000), 120000));
  const startedAt = Date.now();
  const request = { method: 'POST', dataSource: 'local-api', feature, preferred, timeoutMs };
  try {
    const options = { baseUrl, feature, parameters, preferred, timeoutMs, requestId: 'admin-' + startedAt.toString(36) };
    const { envelope, plan } = feature === 'battle'
      ? await requestBattleDelivery(options)
      : await requestIntranetDelivery(options);
    return {
      ok: envelope.ok,
      error: envelope.ok ? '' : envelope.error?.code || 'delivery_error',
      type, commandProfile: getProfile(config, type),
      request: { ...request, url: envelope.protocol === 'lol-query.v1' ? '/api/v1/query' : '/api/v1/groupguard/query' },
      response: {
        ok: envelope.ok, elapsedMs: Date.now() - startedAt, protocol: envelope.protocol,
        deliveryKind: plan.kind, segmentTypes: envelope.delivery.segments.map(segment => segment.type),
        retry: envelope.retry, error: envelope.error, meta: envelope.meta
      },
      parsedPreview: {
        protocol: envelope.protocol, ok: envelope.ok, feature, deliveryKind: plan.kind,
        retryAllowed: envelope.retry.allowed, errorCode: envelope.error?.code || ''
      },
      finalReplyPreview: previewReply(plan)
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'delivery_error';
    return { ok: false, type, request, error: message.replace(/https?:\/\/\S+/gi, '[redacted-url]').slice(0, 300),
      elapsedMs: Date.now() - startedAt };
  }
}

export async function testQueryEndpoint(payload: any) {
  const rawType = String(payload?.type || 'custom');
  if (!QUERY_TYPE_SET.has(rawType as QueryType)) throw new Error(`未知查询类型: ${rawType}`);
  const type = rawType as QueryType;
  const param = String(payload?.param || '').trim();
  if (!param) throw new Error('测试参数不能为空');
  if (type === 'custom') throw new Error('WebUI 查询测试器已禁止任意 URL；请先在查询配置中保存数据源后再测试');
  if (type === 'lol_ban' && !/^\d{5,11}$/.test(param)) throw new Error('查封号测试参数必须是 5-11 位 QQ 号');
  assertNoCustomHeaders(payload);
  if (type !== 'ele_build') {
    if (type === 'lol_hidden') throw new Error('查隐藏已停用');
    return testIntranetQuery(type, param, payload);
  }
  const url = buildEleTestUrl(param);
  assertSafeTestUrl(url);
  const timeoutMs = Math.max(3000, Math.min(Number(payload?.timeoutMs || (getGlobalAny().lolQueryRequestTimeoutSeconds || 20) * 1000), 120000));
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { accept: 'application/json,text/plain,*/*' };
    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
      redirect: 'manual'
    } as any);
    const body = await readResponseBodyLimited(response);
    let parsed: any = null;
    try { parsed = JSON.parse(body); } catch {}
    const preview = body.length > MAX_BODY_PREVIEW
      ? `${body.slice(0, MAX_BODY_PREVIEW)}\n...<truncated ${body.length - MAX_BODY_PREVIEW} chars>`
      : body;
    const parsedPreview = parsed && typeof parsed === 'object'
      ? { keys: Object.keys(parsed).slice(0, 20) }
      : { textPreview: body.slice(0, 300) };
    const finalReplyPreview = response.ok
      ? body.slice(0, 300)
      : `查询失败：上游 HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    return {
      ok: response.ok,
      error: response.ok ? '' : `upstream_http_${response.status}`,
      type,
      commandProfile: getProfile(getConfigAny(), type),
      request: { url, timeoutMs },
      response: {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        elapsedMs: Date.now() - startedAt,
        contentType: response.headers.get('content-type') || '',
        bodyPreview: preview,
        json: parsed
      },
      parsedPreview,
      finalReplyPreview
    };
  } catch (error: any) {
    return {
      ok: false,
      type,
      request: { url, timeoutMs },
      error: error?.name === 'AbortError' ? `请求超时 ${timeoutMs}ms` : String(error?.message || error),
      elapsedMs: Date.now() - startedAt
    };
  } finally {
    clearTimeout(timer);
  }
}
