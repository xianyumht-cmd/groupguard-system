import { addQueryStage, queryApiStarted, queryBusiness, queryClock, queryRequestId, currentQueryTrace, recordApiCorrelation, markQueryTime, recordQueryApiMeta, recordBusinessError } from './query_delivery_observability';
import {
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
  parameters: Record<string, string>;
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

function normalizeParameters(parameters: Record<string, string>): Record<string, string> {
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
  const parameters = normalizeParameters(options.parameters);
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
