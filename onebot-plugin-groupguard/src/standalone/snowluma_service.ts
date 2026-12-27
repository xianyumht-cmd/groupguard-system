import path from 'path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OneBotWsClient } from './onebot_ws_client';
import { OneBotActionCaller } from './onebot_action_caller';
import { createStandaloneRuntimeContext } from './standalone_context';
import { startSnowLumaAdminServer, type SnowLumaAdminServerRuntime } from './snowluma_admin_server';
import {
  handleGroupGuardEvent,
  handleGroupGuardMessage,
  initializeGroupGuard,
  shutdownGroupGuard,
} from '../index';
import { getGroupGuardBotRole } from '../core/bot_role';
import { contextStateService } from '../core/state-services/context_state_service';
import { identityStateService } from '../core/state-services/identity_state_service';
import { groupFileMirrorService } from '../services/group_file_mirror_service';
import { SnowLumaProfile } from '../hosts/snowluma_profile';
import { GenericOneBotProfile } from '../hosts/generic_onebot_profile';
import type { HostProfile } from '../hosts/host_profile';
import type { OneBotActionClient } from '../protocol/onebot11/action_client';
import { bindSales, closeSales, sales } from '../sales/hosting';
import { isOneBotMessageEvent, normalizeOneBotEvent } from '../protocol/onebot11/types';
import { getBuildInfo } from '../build_info';
import {
  SELF_UPDATE_RESTART_EXIT_CODE,
  getSupervisorUpdateState,
  markSupervisorUpdateComplete,
  rollbackPendingSelfUpdate,
  selfUpdateService,
} from '../services/self_update_service';
import type { GroupGuardRuntimeContext } from '../runtime/runtime_context';
import {
  installQunGuanjiaRealtimeCapture,
  observeQunGuanjiaRealtimeMessage
} from '../services/qun_guanjia_realtime_capture';

type RuntimeState = {
  ctx: GroupGuardRuntimeContext;
  client: OneBotWsClient;
  adminServer?: SnowLumaAdminServerRuntime;
};

const GENERATED_FILE_UPLOAD_TTL_MS = 2 * 60 * 1000;

function env(name: string, fallback = ''): string {
  const value = process.env[name];
  return value === undefined || value === null || value === '' ? fallback : value;
}

function canonicalEnv(primary: string, legacy: string, fallback = ''): string {
  const primaryValue = env(primary);
  if (primaryValue) return primaryValue;
  const legacyValue = env(legacy);
  if (legacyValue) {
    console.warn(`[GroupGuard:OneBot] ${legacy} is a temporary compatibility alias; migrate to ${primary}`);
    return legacyValue;
  }
  return fallback;
}

function numberEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function generatedUploadKey(groupId: unknown, fileName: unknown): string {
  const group = String(groupId ?? '').trim();
  const name = String(fileName ?? '').trim();
  return group && name ? `${group}\n${name}` : '';
}

function resolveGroupFileMirrorConfigPath(configPath: string): string {
  const configured = String(process.env.GROUP_FILE_MIRROR_CONFIG_PATH || '').trim();
  if (configured) return path.resolve(configured);
  const mainConfigDir = path.dirname(configPath);
  const targetDir = path.basename(mainConfigDir).toLowerCase() === 'config'
    ? mainConfigDir
    : path.join(mainConfigDir, 'config');
  return path.join(targetDir, 'group-file-mirror.json');
}

function createLogger() {
  const prefix = '[GroupGuard:OneBot]';
  return {
    info: (message: string) => console.info(`${prefix} ${message}`),
    warn: (message: string) => console.warn(`${prefix} ${message}`),
    error: (message: string) => console.error(`${prefix} ${message}`),
    debug: (message: string) => {
      if (process.env.GROUPGUARD_DEBUG === '1' || process.env.GROUPGUARD_DEBUG === 'true') {
        console.info(`${prefix} ${message}`);
      }
    }
  };
}

function createHostProfile(id: string, actions: OneBotActionClient): HostProfile {
  if (id === 'snowluma') return new SnowLumaProfile(actions);
  if (id === 'generic-onebot') return new GenericOneBotProfile(actions);
  throw new Error(`unsupported_onebot_host_profile:${id}`);
}

async function start(): Promise<RuntimeState> {
  const logger = createLogger();
  const workDir = path.resolve(process.cwd());
  const wsUrl = canonicalEnv('ONEBOT_WS_URL', 'SNOWLUMA_WS_URL', 'ws://127.0.0.1:3001');
  const accessToken = canonicalEnv('ONEBOT_ACCESS_TOKEN', 'SNOWLUMA_ACCESS_TOKEN', '');
  const hostProfileId = env('ONEBOT_HOST_PROFILE', 'snowluma').trim().toLowerCase();
  const dataDir = path.resolve(env('GROUPGUARD_DATA_DIR', path.join(workDir, 'data')));
  const configPath = path.resolve(env('GROUPGUARD_CONFIG_PATH', path.join(workDir, 'config.json')));
  const groupFileMirrorConfigPath = resolveGroupFileMirrorConfigPath(configPath);
  const backupDir = path.resolve(env('GROUPGUARD_BACKUP_DIR', path.join(workDir, 'backups')));
  const dynamicCommandsConfigPath = path.resolve(env('DYNAMIC_COMMANDS_CONFIG_PATH', path.join(workDir, 'config', 'dynamic-commands', 'commands.json')));
  const timeoutMs = numberEnv('ONEBOT_ACTION_TIMEOUT_MS', 10000);
  const reconnectDelayMs = numberEnv('ONEBOT_RECONNECT_DELAY_MS', 3000);
  const botRole = getGroupGuardBotRole();
  logger.info(`GroupGuard bot role: ${botRole}; host profile: ${hostProfileId}`);

  if (!String(process.env.GROUP_FILE_MIRROR_CONFIG_PATH || '').trim()) {
    process.env.GROUP_FILE_MIRROR_CONFIG_PATH = groupFileMirrorConfigPath;
  }

  const client = new OneBotWsClient({
    url: wsUrl,
    accessToken,
    timeoutMs,
    reconnectDelayMs,
    logger
  });

  const rawActions = new OneBotActionCaller(client);
  const generatedFileUploads = new Map<string, number>();
  const pruneGeneratedUploads = () => {
    const now = Date.now();
    for (const [key, expiresAt] of generatedFileUploads.entries()) {
      if (expiresAt <= now) generatedFileUploads.delete(key);
    }
  };

  const actions: OneBotActionClient = {
    call: async (action, params = {}) => {
      if (action !== 'upload_group_file') return rawActions.call(action, params);
      const raw = params && typeof params === 'object' ? params as Record<string, unknown> : {};
      pruneGeneratedUploads();
      const key = generatedUploadKey(raw.group_id ?? raw.groupId, raw.name);
      if (key) {
        if (generatedFileUploads.size >= 2000) {
          const oldestKey = generatedFileUploads.keys().next().value as string | undefined;
          if (oldestKey) generatedFileUploads.delete(oldestKey);
        }
        generatedFileUploads.set(key, Date.now() + GENERATED_FILE_UPLOAD_TTL_MS);
      }
      try {
        return await rawActions.call(action, params);
      } catch (error) {
        if (key) generatedFileUploads.delete(key);
        throw error;
      }
    }
  };

  const hostProfile = createHostProfile(hostProfileId, actions);
  const ctx = createStandaloneRuntimeContext({
    actions,
    hostProfile,
    workDir,
    dataDir,
    configPath,
    backupDir,
    dynamicCommandsConfigPath,
    logger
  });
  runtime = { ctx, client };

  const consumeGeneratedUploadEvent = (event: Record<string, any>): boolean => {
    if (event.post_type !== 'notice' || event.notice_type !== 'group_upload') return false;
    pruneGeneratedUploads();
    const uploaderId = String(event.user_id ?? event.operator_id ?? '').trim();
    const botId = identityStateService.getBotId();
    if (!botId || uploaderId !== botId) return false;
    const key = generatedUploadKey(event.group_id, event.file?.name ?? event.file?.file_name);
    if (!key || !generatedFileUploads.has(key)) return false;
    generatedFileUploads.delete(key);
    logger.debug(`ignored mirror-generated group_upload group=${String(event.group_id || '')} file=${String(event.file?.name || event.file?.file_name || '')}`);
    return true;
  };

  groupFileMirrorService.bindRuntime({
    hostProfile,
    workDir,
    dataDir,
    configPath,
    log: (level, message) => {
      if (level === 'error') logger.error(message);
      else if (level === 'warn') logger.warn(message);
      else if (level === 'debug') logger.debug(message);
      else logger.info(message);
    }
  });

  installQunGuanjiaRealtimeCapture();

  let lastOnline = 0;
  let authenticatedAt = -1;
  let authenticatedId = '';
  const salesOnline = () => {
    const status = client.getConnectionStatus();
    return Date.now()-lastOnline<75000 && status.connected && status.connectedAt === authenticatedAt &&
      authenticatedId === process.env.GG_SALES_QQ && identityStateService.getBotId() === authenticatedId;
  };
  let runtimeReady = false;
  const pendingEvents: unknown[] = [];
  const MAX_PENDING_EVENTS = 500;
  const dispatchEvent = async (rawEvent: unknown): Promise<void> => {
    const event = normalizeOneBotEvent(rawEvent);
    if (!event) return;
    const eventSelfId = String(event.self_id || '').trim();
    if (eventSelfId && eventSelfId !== identityStateService.getBotId()) contextStateService.setBotId(eventSelfId);
    if (process.env.GG_SALES_ONLY === '1' && process.env.GG_SALES_QQ === eventSelfId && eventSelfId) {
      if (isOneBotMessageEvent(event)) {
        void sales()?.message(event).catch(() => logger.warn('销售消息未处理，请检查销售服务'));
      }
      return;
    }
    if (!consumeGeneratedUploadEvent(event as Record<string, any>)) groupFileMirrorService.observeEvent(event);
    if (isOneBotMessageEvent(event)) {
      if (sales()) {
        try { if (await sales()!.message(event)) return; }
        catch { logger.warn('销售消息未处理，请检查销售服务'); }
      }
      observeQunGuanjiaRealtimeMessage(event);
      await handleGroupGuardMessage(event, ctx);
      return;
    }
    await handleGroupGuardEvent(event, ctx);
  };

  client.onEvent(async (event) => {
    if (!runtimeReady) {
      if (pendingEvents.length >= MAX_PENDING_EVENTS) pendingEvents.shift();
      pendingEvents.push(event);
      return;
    }
    await dispatchEvent(event);
  });

  const refreshBotIdentity = async (): Promise<void> => {
    try {
      const connectedAt = client.getConnectionStatus().connectedAt;
      const loginInfo = await actions.call('get_login_info', {}) as { user_id?: string | number } | undefined;
      const botId = String(loginInfo?.user_id || '').trim();
      if (botId) {
        if (connectedAt !== client.getConnectionStatus().connectedAt) return;
        contextStateService.setBotId(botId);
        authenticatedAt = connectedAt;
        authenticatedId = botId;
        if (botId === process.env.GG_SALES_QQ) {
          try {
            const probe = async () => {
              const stamp = client.getConnectionStatus().connectedAt;
              try {
                const status = await client.call('get_status',{});
                if (stamp===client.getConnectionStatus().connectedAt) lastOnline=status?.online===true?Date.now():0;
              } catch { lastOnline=0; }
            };
            await probe();
            bindSales(dataDir,botId,{online:salesOnline,call:(name,p)=>client.call(name,p),probe});
          }
          catch { logger.warn('销售服务初始化失败，请检查数据目录和独立密钥'); }
        }
        logger.info(`OneBot identity refreshed: ${botId}`);
      } else {
        logger.warn('OneBot identity refresh returned an empty user_id');
      }
    } catch (error) {
      logger.warn(`OneBot identity refresh failed: ${String((error as Error)?.message || error)}`);
    }
  };
  client.onConnected(refreshBotIdentity);

  await initializeGroupGuard(ctx);
  await client.start();
  await refreshBotIdentity();
  runtimeReady = true;
  for (const event of pendingEvents.splice(0)) await dispatchEvent(event);

  selfUpdateService.configure({ workDir, dataDir, logger });

  const adminServer = startSnowLumaAdminServer({
    ctx,
    workDir,
    dataDir,
    configPath,
    backupDir,
    dynamicCommandsConfigPath,
    wsUrl,
    getOneBotStatus: () => client.getConnectionStatus(),
    recoverOneBot: async () => {
      const status = await client.recover();
      await refreshBotIdentity();
      return status;
    },
    logger: console
  });
  runtime.adminServer = adminServer;

  logger.info(`service started workDir=${workDir} config=${configPath} fileMirrorConfig=${groupFileMirrorConfigPath} dataDir=${dataDir} dynamicCommands=${dynamicCommandsConfigPath} backupDir=${backupDir}`);
  logger.info(`self-message capability=${hostProfile.capabilities.selfMessageEvents}; GroupGuard also schedules self-recall from send responses.`);
  return { ctx, client, adminServer };
}

let runtime: RuntimeState | null = null;
let stopping = false;

async function stop(signal: string, exitCode = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.info(`[GroupGuard:OneBot] stopping by ${signal}`);
  try { await runtime?.adminServer?.close(); } catch (error) {
    console.error(`[GroupGuard:OneBot] admin webui close failed: ${String(error)}`);
  }
  closeSales();
  try { await shutdownGroupGuard(); } catch (error) {
    console.error(`[GroupGuard:OneBot] cleanup failed: ${String(error)}`);
  }
  try { runtime?.client.close(); } catch { /* noop */ }
  runtime = null;
  process.exit(exitCode);
}

function installWorkerProcessHandlers(): void {
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    console.error(`[GroupGuard:OneBot] unhandledRejection: ${String(reason)}`);
    void stop('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error) => {
    console.error(`[GroupGuard:OneBot] uncaughtException: ${String(error)}`);
    void stop('uncaughtException', 1);
  });
}

async function runWorkerProcess(): Promise<void> {
  installWorkerProcessHandlers();
  try {
    runtime = await start();
    if (typeof process.send === 'function') {
      process.send({ type: 'groupguard-ready', commit: String(getBuildInfo().commit_sha || '') });
    }
  } catch (error) {
    console.error(`[GroupGuard:OneBot] start failed: ${String(error)}`);
    await stop('startup_failure', 1);
  }
}

function runSupervisorProcess(): void {
  const entry = path.resolve(process.argv[1] || fileURLToPath(import.meta.url));
  let child: ChildProcess | null = null;
  let supervisorStopping = false;
  let expectingUpdatedWorker = false;
  let restartTimer: NodeJS.Timeout | null = null;
  let rollbackAfterExit = false;

  const clearRestartTimer = () => {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
  };

  const spawnWorker = () => {
    const worker = spawn(process.execPath, [entry], {
      cwd: process.cwd(),
      env: { ...process.env, GROUPGUARD_SERVICE_WORKER: '1' },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    });
    child = worker;
    worker.on('message', (message: any) => {
      if (!message || message.type !== 'groupguard-ready') return;
      const commit = String(message.commit || '').toLowerCase();
      if (!expectingUpdatedWorker) {
        console.info(`[GroupGuard:Supervisor] worker ready commit=${commit || 'unknown'}`);
        return;
      }
      const target = String(getSupervisorUpdateState().targetCommit || '').toLowerCase();
      if (target && commit === target) {
        try {
          markSupervisorUpdateComplete(commit);
          expectingUpdatedWorker = false;
          rollbackAfterExit = false;
          clearRestartTimer();
          console.info(`[GroupGuard:Supervisor] updated worker verified commit=${commit}`);
        } catch (error) {
          console.error(`[GroupGuard:Supervisor] update verification failed: ${String(error)}`);
          rollbackAfterExit = true;
          worker.kill('SIGTERM');
        }
        return;
      }
      console.error(`[GroupGuard:Supervisor] update commit mismatch expected=${target || 'unknown'} actual=${commit || 'unknown'}`);
      rollbackAfterExit = true;
      worker.kill('SIGTERM');
    });
    worker.on('exit', (code, signal) => {
      if (child === worker) child = null;
      if (supervisorStopping) {
        clearRestartTimer();
        process.exit(code ?? (signal ? 0 : 1));
        return;
      }
      if (code === SELF_UPDATE_RESTART_EXIT_CODE) {
        expectingUpdatedWorker = true;
        rollbackAfterExit = false;
        console.info('[GroupGuard:Supervisor] worker requested self-update restart');
        spawnWorker();
        clearRestartTimer();
        restartTimer = setTimeout(() => {
          if (!expectingUpdatedWorker || !child) return;
          rollbackAfterExit = true;
          console.error('[GroupGuard:Supervisor] updated worker readiness timeout; rolling back');
          child.kill('SIGTERM');
        }, 45_000);
        restartTimer.unref();
        return;
      }
      if (expectingUpdatedWorker || rollbackAfterExit) {
        clearRestartTimer();
        const reason = `updated_worker_exit code=${String(code)} signal=${String(signal)}`;
        const rolledBack = rollbackPendingSelfUpdate(reason);
        expectingUpdatedWorker = false;
        rollbackAfterExit = false;
        if (!rolledBack) {
          console.error('[GroupGuard:Supervisor] automatic rollback failed; supervisor exiting');
          process.exit(1);
          return;
        }
        console.warn('[GroupGuard:Supervisor] previous dist restored; starting rollback worker');
        spawnWorker();
        return;
      }
      console.error(`[GroupGuard:Supervisor] worker exited unexpectedly code=${String(code)} signal=${String(signal)}`);
      process.exit(code ?? 1);
    });
  };

  const stopSupervisor = (signal: NodeJS.Signals) => {
    if (supervisorStopping) return;
    supervisorStopping = true;
    clearRestartTimer();
    if (child) child.kill(signal);
    else process.exit(0);
  };
  process.on('SIGINT', () => stopSupervisor('SIGINT'));
  process.on('SIGTERM', () => stopSupervisor('SIGTERM'));
  process.on('uncaughtException', (error) => {
    console.error(`[GroupGuard:Supervisor] uncaughtException: ${String(error)}`);
    stopSupervisor('SIGTERM');
  });
  process.on('unhandledRejection', (reason) => {
    console.error(`[GroupGuard:Supervisor] unhandledRejection: ${String(reason)}`);
    stopSupervisor('SIGTERM');
  });
  spawnWorker();
}

const isDirectRun = (() => {
  try {
    const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
    const current = fileURLToPath(import.meta.url);
    return entry === current || entry.endsWith('onebot-service.mjs') || entry.endsWith('snowluma-service.mjs');
  } catch {
    return true;
  }
})();

if (isDirectRun) {
  if (process.env.GROUPGUARD_SERVICE_WORKER === '1') void runWorkerProcess();
  else runSupervisorProcess();
}

export { start };
