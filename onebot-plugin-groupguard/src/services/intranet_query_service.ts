import { addQueryStage, queryApiStarted, queryBusiness, queryClock, queryRequestId, currentQueryTrace, recordApiCorrelation, markQueryTime, recordQueryApiMeta, recordBusinessError } from './query_delivery_observability';
import {
  LOL_QUERY_PROTOCOL,
  LOL_QUERY_UNAVAILABLE,
  requestGroupGuardQueryDelivery,
  toOneBotDeliveryPlan,
  type GroupGuardQueryDeliveryEnvelope,
  type GroupGuardQueryRequest,
  type OneBotDeliveryPlan
} from './groupguard_query_delivery_client';
import {
  requestGroupGuardReportDelivery,
  type GroupGuardReportRequest
} from './groupguard_report_delivery_client';

export type IntranetQueryFeature =
  | GroupGuardQueryRequest['feature']
  | 'battle'
  | 'video'
  | 'scammer'
  | 'peer'
  | 'dynamic';
export type IntranetReportFeature = GroupGuardReportRequest['feature'];
export type IntranetPreferredOutput = NonNullable<GroupGuardQueryRequest['preferred']>;
export type IntranetDeliveryRequestFn = typeof requestGroupGuardQueryDelivery;
export type IntranetReportRequestFn = typeof requestGroupGuardReportDelivery;

export interface IntranetDeliveryRequestOptions {
  baseUrl: string;
  feature: IntranetQueryFeature;
  parameters: GroupGuardQueryRequest['parameters'];
  protocol?: GroupGuardQueryRequest['protocol'];
  annotations?: GroupGuardQueryRequest['annotations'];
  preferred?: IntranetPreferredOutput;
  timeoutMs?: number;
  requestId?: string;
  requestFn?: IntranetDeliveryRequestFn;
}

export interface IntranetReportRequestOptions {
  baseUrl: string;
  feature: IntranetReportFeature;
  parameters: Record<string, string>;
  preferred?: IntranetPreferredOutput;
  timeoutMs?: number;
  requestId: string;
  client?: string;
  writeToken: string;
  requestFn?: IntranetReportRequestFn;
}

export interface IntranetDeliveryRequestResult {
  envelope: GroupGuardQueryDeliveryEnvelope;
  plan: OneBotDeliveryPlan;
}

export function normalizeIntranetPreferredOutput(value: unknown): IntranetPreferredOutput {
  if (value === 'text' || value === 'image' || value === 'forward') return value;
  if (value === 'card') return 'image';
  return 'auto';
}

function normalizeParameters(parameters: GroupGuardQueryRequest['parameters']): Record<string, string> {
  return Object.fromEntries(
    Object.entries(parameters || {})
      .map(([key, value]) => [String(key || '').trim(), String(value || '').trim()])
      .filter(([key, value]) => Boolean(key && value))
  );
}

export async function requestIntranetDelivery(
  options: IntranetDeliveryRequestOptions
): Promise<IntranetDeliveryRequestResult> {
  const feature = String(options.feature || '').trim() as IntranetQueryFeature;
  if (!feature) throw new Error('delivery_feature_required');
  const parameters = options.protocol
    ? options.parameters
    : normalizeParameters(options.parameters);
  if (!Object.keys(parameters).length) throw new Error('delivery_parameters_required');
  const requestFn = options.requestFn || requestGroupGuardQueryDelivery;
  const started = queryApiStarted();
  const requestId = currentQueryTrace() ? queryRequestId() : options.requestId;
  const envelope = await requestFn(
    options.baseUrl,
    {
      feature,
      parameters,
      preferred: options.preferred || 'auto',
      ...(options.protocol ? { protocol: options.protocol } : {}),
      ...(options.annotations ? { annotations: options.annotations } : {}),
      capabilities: {
        text: true,
        image: true,
        forward: true
      },
      ...(requestId ? { request_id: requestId } : {})
    } as GroupGuardQueryRequest,
    { timeoutMs: options.timeoutMs }
  ).catch(error => { queryBusiness(false); recordBusinessError('http_error'); throw error; }).finally(() => addQueryStage('api', started));
  const payloadStarted = queryClock();
  try {
    if (envelope.feature !== feature) throw new Error('delivery_feature_mismatch');
    const plan = toOneBotDeliveryPlan(envelope);
    markQueryTime('T3');
    recordApiCorrelation(envelope.client_request_id, envelope.request_id);
    recordQueryApiMeta(envelope.meta, envelope.error?.code);
    queryBusiness(envelope.ok);
    return { envelope, plan };
  } catch (error) { queryBusiness(false); throw error; }
  finally { addQueryStage('payload', payloadStarted); }
}

export const BATTLE_DELIVERY_MISMATCH = 'battle_delivery_mismatch';

export async function requestBattleDelivery(
  options: Omit<IntranetDeliveryRequestOptions, 'feature' | 'protocol'>
): Promise<IntranetDeliveryRequestResult> {
  const { name, region, view, mode } = options.parameters;
  const isOrdinary = view === 'overview' && !mode;
  const result = await requestIntranetDelivery({
    ...options, feature: 'battle', protocol: LOL_QUERY_PROTOCOL
  }).catch(error => {
    if (!(error instanceof Error) || error.message !== LOL_QUERY_UNAVAILABLE || !isOrdinary) throw error;
    // A missing route has no business effects. Only the ordinary overview
    // has an equivalent request on a pre-SBC service.
    return requestIntranetDelivery({
      ...options, feature: 'battle', annotations: undefined,
      parameters: region ? { name, region } : { name }
    });
  });
  const { envelope } = result;
  if (envelope.ok) {
    if (envelope.protocol === LOL_QUERY_PROTOCOL) {
      if (envelope.meta.view !== view || (envelope.meta.mode || '') !== (mode || '')) {
        queryBusiness(false);
        recordBusinessError('invalid_response');
        throw new Error(BATTLE_DELIVERY_MISMATCH);
      }
    } else if (!isOrdinary) {
      queryBusiness(false);
      recordBusinessError('invalid_response');
      throw new Error(LOL_QUERY_UNAVAILABLE);
    }
  }
  return result;
}

export async function requestIntranetReportDelivery(
  options: IntranetReportRequestOptions
): Promise<IntranetDeliveryRequestResult> {
  const feature = String(options.feature || '').trim() as IntranetReportFeature;
  if (feature !== 'scammer_report' && feature !== 'peer_report') {
    throw new Error('delivery_feature_required');
  }
  const requestId = String(options.requestId || '').trim();
  if (!requestId) throw new Error('delivery_request_id_required');
  const writeToken = String(options.writeToken || '').trim();
  if (!writeToken) throw new Error('delivery_write_token_required');
  const parameters = normalizeParameters(options.parameters);
  if (!Object.keys(parameters).length) throw new Error('delivery_parameters_required');
  const requestFn = options.requestFn || requestGroupGuardReportDelivery;
  const started = queryApiStarted();
  const envelope = await requestFn(
    options.baseUrl,
    {
      feature,
      parameters,
      preferred: options.preferred || 'text',
      capabilities: {
        text: true,
        image: false,
        forward: true
      },
      request_id: requestId,
      client: String(options.client || 'snowluma').slice(0, 64)
    },
    {
      timeoutMs: options.timeoutMs,
      writeToken
    }
  ).catch(error => { queryBusiness(false); recordBusinessError('http_error'); throw error; }).finally(() => addQueryStage('api', started));
  const payloadStarted = queryClock();
  try {
    if (envelope.feature !== feature) throw new Error('delivery_feature_mismatch');
    const plan = toOneBotDeliveryPlan(envelope);
    markQueryTime('T3');
    recordQueryApiMeta(envelope.meta, envelope.error?.code);
    queryBusiness(envelope.ok);
    return { envelope, plan };
  } finally { addQueryStage('payload', payloadStarted); }
}
