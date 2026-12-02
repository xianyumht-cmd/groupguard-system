import fs from 'fs';
import path from 'path';
import type { HostOperationResult, HostProfile } from '../hosts/host_profile';

export interface GroupFileMirrorRule {
  id: string;
  enabled: boolean;
  sourceGroupId: string;
  targetGroupId: string;
  sourceUploaderIds: string[];
  fileNamePattern: string;
  maxFileSizeMb: number;
  targetFolderId: string;
  keepLatestOnly: boolean;
  deletePreviousTargetFile: boolean;
  recallPreviousTargetMessage: boolean;
  syncSourceRecall: boolean;
  retryCount: number;
  retryDelayMs: number;
  messageLookupAttempts: number;
  messageLookupDelayMs: number;
}

export interface GroupFileMirrorConfig {
  enabled: boolean;
  rules: GroupFileMirrorRule[];
}

interface GroupFileDescriptor {
  id: string;
  name: string;
  size: number;
  busid: number;
}

export interface ListedGroupFileDescriptor {
  id: string;
  name: string;
  size: number;
}

export type TargetFilePresence = 'present' | 'absent' | 'unknown';

interface FileMessageDescriptor {
  fileId: string;
  fileName: string;
  fileSize: number;
}

interface MirrorRecord {
  sourceGroupId: string;
  sourceUploaderId: string;
  sourceFileId: string;
  sourceFileName: string;
  sourceFileSize: number;
  sourceBusid: number;
  sourceMessageId: string;
  targetGroupId: string;
  targetFileId: string;
  targetFolderId?: string;
  targetMessageId: string;
  mirroredAt: number;
  sourceRecalled?: boolean;
}

interface CleanupRecord {
  targetGroupId: string;
  targetFileId: string;
  targetFolderId?: string;
  targetMessageId: string;
  sourceFileName: string;
  sourceFileSize?: number;
  messageRecalled: boolean;
  fileDeleted: boolean;
  queuedAt: number;
  attemptCount?: number;
  lastAttemptAt?: number;
}

interface MirrorRuleState {
  current?: MirrorRecord;
  pendingCleanup: CleanupRecord[];
  lastSuccessAt: number;
  lastErrorAt: number;
  lastError: string;
}

interface MirrorStateStore {
  version: 1;
  rules: Record<string, MirrorRuleState>;
}

interface RuntimeBinding {
  hostProfile: HostProfile;
  workDir: string;
  dataDir: string;
  configPath: string;
  log: (level: 'info' | 'warn' | 'error' | 'debug', message: string) => void;
}

interface RecentFileMessage {
  groupId: string;
  messageId: string;
  senderId: string;
  fileId: string;
  fileName: string;
  fileSize: number;
  observedAt: number;
}

const DEFAULT_CONFIG: GroupFileMirrorConfig = {
  enabled: false,
  rules: [],
};

const RECENT_MESSAGE_TTL_MS = 10 * 60 * 1000;
const MAX_RECENT_MESSAGE_KEYS = 4000;
const MAX_QUEUED_TASKS_PER_RULE = 64;
const MAX_QUEUED_BYTES_PER_RULE = 2 * 1024 * 1024 * 1024;
export const MAX_PENDING_CLEANUP_PER_RULE = 500;
export const MAX_CLEANUP_ATTEMPTS_PER_PASS = 5;
const CLEANUP_RETRY_BASE_MS = 60 * 1000;
const CLEANUP_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const TARGET_FILE_DELETE_VERIFY_DELAYS_MS = [0, 1500, 5000] as const;

export function canQueueGroupFileCleanup(pendingCount: number): boolean {
  return Math.max(0, Number(pendingCount) || 0) < MAX_PENDING_CLEANUP_PER_RULE;
}

export function isGroupFileCleanupRetryDue(
  record: { attemptCount?: unknown; lastAttemptAt?: unknown },
  now = Date.now(),
): boolean {
  const lastAttemptAt = Math.max(0, Number(record.lastAttemptAt) || 0);
  if (!lastAttemptAt) return true;
  const attempts = Math.max(0, Math.min(16, Math.floor(Number(record.attemptCount) || 0)));
  const delay = Math.min(CLEANUP_RETRY_MAX_MS, CLEANUP_RETRY_BASE_MS * (2 ** attempts));
  return now - lastAttemptAt >= delay;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

function normalizeId(value: unknown): string {
  return String(value ?? '').trim();
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.map(normalizeId).filter(Boolean)));
}

function isValidPattern(pattern: string): boolean {
  if (!pattern) return true;
  try {
    void new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

export function normalizeGroupFileMirrorConfig(value: unknown): GroupFileMirrorConfig {
  const input = isRecord(value) ? value : {};
  const rawRules = Array.isArray(input.rules) ? input.rules : [];
  const seenIds = new Set<string>();
  const rules: GroupFileMirrorRule[] = [];

  for (let index = 0; index < rawRules.length; index += 1) {
    const raw = isRecord(rawRules[index]) ? rawRules[index] : {};
    const sourceGroupId = normalizeId(raw.sourceGroupId ?? raw.source_group_id);
    const targetGroupId = normalizeId(raw.targetGroupId ?? raw.target_group_id);
    if (!sourceGroupId || !targetGroupId || sourceGroupId === targetGroupId) continue;

    const fallbackId = `${sourceGroupId}-to-${targetGroupId}`;
    let id = normalizeId(raw.id) || fallbackId;
    if (seenIds.has(id)) id = `${id}-${index + 1}`;
    seenIds.add(id);

    const fileNamePattern = String(raw.fileNamePattern ?? raw.file_name_pattern ?? '').trim();
    const patternValid = isValidPattern(fileNamePattern);
    rules.push({
      id,
      enabled: raw.enabled !== false && patternValid,
      sourceGroupId,
      targetGroupId,
      sourceUploaderIds: normalizeStringArray(raw.sourceUploaderIds ?? raw.source_uploader_ids),
      fileNamePattern,
      maxFileSizeMb: clampNumber(raw.maxFileSizeMb ?? raw.max_file_size_mb, 512, 1, 4096),
      targetFolderId: String(raw.targetFolderId ?? raw.target_folder_id ?? '/').trim() || '/',
      keepLatestOnly: raw.keepLatestOnly !== false && raw.keep_latest_only !== false,
      deletePreviousTargetFile: raw.deletePreviousTargetFile !== false && raw.delete_previous_target_file !== false,
      recallPreviousTargetMessage: raw.recallPreviousTargetMessage !== false && raw.recall_previous_target_message !== false,
      syncSourceRecall: raw.syncSourceRecall !== false && raw.sync_source_recall !== false,
      retryCount: clampNumber(raw.retryCount ?? raw.retry_count, 2, 0, 10),
      retryDelayMs: clampNumber(raw.retryDelayMs ?? raw.retry_delay_ms, 1500, 100, 30000),
      messageLookupAttempts: clampNumber(raw.messageLookupAttempts ?? raw.message_lookup_attempts, 6, 0, 30),
      messageLookupDelayMs: clampNumber(raw.messageLookupDelayMs ?? raw.message_lookup_delay_ms, 1000, 100, 10000),
    });
  }

  return {
    enabled: input.enabled === true,
    rules,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function groupParam(value: string): string | number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : value;
}

function unwrapActionData(value: any): any {
  return value?.data ?? value?.result ?? value;
}

export function extractListedGroupFiles(value: unknown): ListedGroupFileDescriptor[] {
  const data = unwrapActionData(value);
  const rawFiles = Array.isArray(data?.files)
    ? data.files
    : Array.isArray((value as any)?.files)
      ? (value as any).files
      : [];

  const files: ListedGroupFileDescriptor[] = [];
  for (const rawValue of rawFiles) {
    const raw = isRecord(rawValue) ? rawValue : {};
    const id = normalizeId(raw.file_id ?? raw.fileId ?? raw.id);
    if (!id) continue;
    files.push({
      id,
      name: normalizeId(raw.file_name ?? raw.fileName ?? raw.name),
      size: Math.max(0, Number(raw.file_size ?? raw.fileSize ?? raw.size ?? 0) || 0),
    });
  }
  return files;
}

export function listedGroupFileExists(value: unknown, fileId: string): boolean {
  const normalized = normalizeId(fileId);
  return Boolean(normalized) && extractListedGroupFiles(value).some(file => file.id === normalized);
}

export function resolveTargetFileDeletionVerification(
  observations: readonly TargetFilePresence[],
): TargetFilePresence {
  const lastIndex = observations.length - 1;
  if (lastIndex < 0) return 'unknown';
  if (observations[lastIndex] === 'present') return 'present';
  if (lastIndex >= 1
    && observations[lastIndex] === 'absent'
    && observations[lastIndex - 1] === 'absent') {
    return 'absent';
  }
  return 'unknown';
}

function extractMessageId(message: any): string {
  return normalizeId(message?.message_id ?? message?.messageId ?? message?.id);
}

function extractSenderId(message: any): string {
  return normalizeId(
    message?.user_id
    ?? message?.userId
    ?? message?.sender?.user_id
    ?? message?.sender?.userId
    ?? message?.sender?.uin
    ?? message?.sender_uin,
  );
}

export function extractFileSegmentsFromMessage(message: any): FileMessageDescriptor[] {
  const segments = Array.isArray(message?.message) ? message.message : [];
  const output: FileMessageDescriptor[] = [];
  for (const segment of segments) {
    if (!isRecord(segment) || String(segment.type || '') !== 'file') continue;
    const data = isRecord(segment.data) ? segment.data : {};
    const fileId = normalizeId(data.file_id ?? data.fileId ?? data.id);
    const fileName = normalizeId(data.name ?? data.file_name ?? data.fileName ?? data.filename ?? data.file);
    const fileSize = Math.max(0, Number(data.file_size ?? data.fileSize ?? data.size ?? 0) || 0);
    if (!fileId && !fileName) continue;
    output.push({ fileId, fileName, fileSize });
  }
  return output;
}

export function fileEventMatchesRule(
  rule: GroupFileMirrorRule,
  groupId: string,
  uploaderId: string,
  file: Pick<GroupFileDescriptor, 'name' | 'size'>,
): boolean {
  if (!rule.enabled || rule.sourceGroupId !== groupId) return false;
  if (rule.sourceUploaderIds.length && !rule.sourceUploaderIds.includes(uploaderId)) return false;
  if (file.size > rule.maxFileSizeMb * 1024 * 1024) return false;
  if (rule.fileNamePattern) {
    try {
      if (!new RegExp(rule.fileNamePattern, 'i').test(file.name)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function messageMatchesFile(message: RecentFileMessage, fileId: string, fileName: string, fileSize = 0): boolean {
  if (fileId && message.fileId && fileId === message.fileId) return true;
  if (!fileName || !message.fileName || fileName !== message.fileName) return false;
  return fileSize <= 0 || message.fileSize <= 0 || fileSize === message.fileSize;
}

function isAlreadyGoneError(error: unknown): boolean {
  const text = String((error as Error)?.message || error).toLowerCase();
  return text.includes('not found')
    || text.includes('不存在')
    || text.includes('已删除')
    || text.includes('already deleted')
    || text.includes('message not exist');
}

export class GroupFileMirrorService {
  private runtime: RuntimeBinding | null = null;
  private config: GroupFileMirrorConfig = DEFAULT_CONFIG;
  private configMtimeMs = -1;
  private configErrorSignature = '';
  private state: MirrorStateStore = { version: 1, rules: {} };
  private loadedStatePath = '';
  private stateWritable = true;
  private readonly recentMessages = new Map<string, RecentFileMessage>();
  private readonly ruleTails = new Map<string, Promise<void>>();
  private readonly queuedTasksByRule = new Map<string, number>();
  private readonly queuedBytesByRule = new Map<string, number>();
  private acceptingEvents = true;

  bindRuntime(runtime: RuntimeBinding): void {
    this.runtime = runtime;
    this.acceptingEvents = true;
    this.ensureConfigLoaded();
    this.ensureStateLoaded();
  }

  getConfigFilePath(): string {
    const override = String(process.env.GROUP_FILE_MIRROR_CONFIG_PATH || '').trim();
    if (override) return path.resolve(override);
    const baseDir = this.runtime ? path.dirname(this.runtime.configPath) : process.cwd();
    return path.join(baseDir, 'config', 'group-file-mirror.json');
  }

  getStateFilePath(): string {
    const override = String(process.env.GROUP_FILE_MIRROR_STATE_PATH || '').trim();
    if (override) return path.resolve(override);
    const dataDir = String(this.runtime?.dataDir || path.join(process.cwd(), 'data'));
    return path.join(dataDir, 'group-file-mirror-state.json');
  }

  private log(level: 'info' | 'warn' | 'error' | 'debug', message: string): void {
    this.runtime?.log(level, `[GroupFileMirror] ${message}`);
  }

  private ensureConfigLoaded(): void {
    const filePath = this.getConfigFilePath();
    try {
      if (!fs.existsSync(filePath)) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, 'utf-8');
        this.log('info', `已创建默认配置（功能关闭）: ${filePath}`);
      }
      const stat = fs.statSync(filePath);
      if (stat.mtimeMs === this.configMtimeMs) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      this.config = normalizeGroupFileMirrorConfig(parsed);
      this.configMtimeMs = stat.mtimeMs;
      this.configErrorSignature = '';
      this.log('info', `配置已加载 enabled=${this.config.enabled} rules=${this.config.rules.length}`);
    } catch (error) {
      const signature = String((error as Error)?.message || error);
      if (signature !== this.configErrorSignature) {
        this.configErrorSignature = signature;
        this.log('error', `配置读取失败，继续使用上一份有效配置: ${signature}`);
      }
    }
  }

  private ensureStateLoaded(): void {
    const filePath = this.getStateFilePath();
    if (this.loadedStatePath === filePath) return;
    this.loadedStatePath = filePath;
    this.state = { version: 1, rules: {} };
    this.stateWritable = true;
    try {
      if (!fs.existsSync(filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (!isRecord(parsed) || !isRecord(parsed.rules)) throw new Error('invalid_state_shape');
      this.state = { version: 1, rules: parsed.rules as Record<string, MirrorRuleState> };
    } catch (error) {
      const backupPath = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-.bak`;
      try { fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL); } catch { /* preserve original even if backup fails */ }
      this.stateWritable = false;
      this.config = { ...this.config, enabled: false };
      this.log('error', `状态文件损坏，群文件搬运已停用且不会覆盖原文件: ${String(error)}`);
    }
  }

  private saveState(): void {
    this.ensureStateLoaded();
    if (!this.stateWritable) throw new Error('group_file_mirror_state_not_writable');
    const filePath = this.getStateFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tempPath, `${JSON.stringify(this.state, null, 2)}\n`, 'utf-8');
      fs.renameSync(tempPath, filePath);
    } catch (error) {
      try { fs.unlinkSync(tempPath); } catch { /* noop */ }
      this.log('error', `状态文件保存失败: ${String(error)}`);
      throw error;
    }
  }

  private getRuleState(ruleId: string): MirrorRuleState {
    this.ensureStateLoaded();
    const current = this.state.rules[ruleId];
    if (!current) {
      this.state.rules[ruleId] = {
        pendingCleanup: [],
        lastSuccessAt: 0,
        lastErrorAt: 0,
        lastError: '',
      };
    } else if (!Array.isArray(current.pendingCleanup)) {
      current.pendingCleanup = [];
    }
    return this.state.rules[ruleId];
  }

  private pruneRecentMessages(): void {
    const cutoff = Date.now() - RECENT_MESSAGE_TTL_MS;
    for (const [key, value] of this.recentMessages.entries()) {
      if (value.observedAt < cutoff) this.recentMessages.delete(key);
    }
  }

  private rememberRecentMessage(message: RecentFileMessage): void {
    this.pruneRecentMessages();
    if (message.fileId) this.recentMessages.set(`${message.groupId}:id:${message.fileId}`, message);
    if (message.fileName) this.recentMessages.set(`${message.groupId}:name:${message.fileName}`, message);
    while (this.recentMessages.size > MAX_RECENT_MESSAGE_KEYS) {
      const oldest = this.recentMessages.keys().next().value as string | undefined;
      if (!oldest) break;
      this.recentMessages.delete(oldest);
    }
  }

  private findRecentMessage(groupId: string, fileId: string, fileName: string, fileSize = 0): RecentFileMessage | null {
    this.pruneRecentMessages();
    const byId = fileId ? this.recentMessages.get(`${groupId}:id:${fileId}`) : undefined;
    if (byId && messageMatchesFile(byId, fileId, fileName, fileSize)) return byId;
    const byName = fileName ? this.recentMessages.get(`${groupId}:name:${fileName}`) : undefined;
    return byName && messageMatchesFile(byName, fileId, fileName, fileSize) ? byName : null;
  }

  observeEvent(event: unknown): void {
    if (!this.runtime || !isRecord(event)) return;
    this.ensureConfigLoaded();
    if (!this.config.enabled) return;

    const postType = String(event.post_type || '');
    if (postType === 'message' || postType === 'message_sent') {
      this.observeMessage(event);
      return;
    }

    if (postType !== 'notice') return;
    const noticeType = String(event.notice_type || '');
    if (noticeType === 'group_upload') {
      this.observeGroupUpload(event);
      return;
    }
    if (noticeType === 'group_recall') this.observeGroupRecall(event);
  }

  private observeMessage(event: Record<string, any>): void {
    const groupId = normalizeId(event.group_id);
    const messageId = extractMessageId(event);
    if (!groupId || !messageId) return;
    const senderId = extractSenderId(event);
    const files = extractFileSegmentsFromMessage(event);
    if (!files.length) return;

    let changed = false;
    for (const file of files) {
      const recent: RecentFileMessage = {
        groupId,
        messageId,
        senderId,
        fileId: file.fileId,
        fileName: file.fileName,
        fileSize: file.fileSize,
        observedAt: Date.now(),
      };
      this.rememberRecentMessage(recent);

      for (const rule of this.config.rules) {
        const state = this.getRuleState(rule.id);
        const current = state.current;
        if (!current) continue;
        if (groupId === current.sourceGroupId
          && messageMatchesFile(recent, current.sourceFileId, current.sourceFileName, current.sourceFileSize)
          && current.sourceMessageId !== messageId) {
          current.sourceMessageId = messageId;
          changed = true;
        }
        if (groupId === current.targetGroupId
          && messageMatchesFile(recent, current.targetFileId, current.sourceFileName, current.sourceFileSize)
          && current.targetMessageId !== messageId) {
          current.targetMessageId = messageId;
          changed = true;
        }
      }
    }
    if (changed) this.saveState();
  }

  private observeGroupUpload(event: Record<string, any>): void {
    const groupId = normalizeId(event.group_id);
    const uploaderId = normalizeId(event.user_id);
    const rawFile = isRecord(event.file) ? event.file : {};
    const file: GroupFileDescriptor = {
      id: normalizeId(rawFile.id ?? rawFile.file_id),
      name: normalizeId(rawFile.name ?? rawFile.file_name),
      size: Math.max(0, Number(rawFile.size ?? rawFile.file_size ?? 0) || 0),
      busid: Math.max(0, Number(rawFile.busid ?? rawFile.bus_id ?? 102) || 102),
    };
    if (!groupId || !file.id || !file.name) return;

    for (const rule of this.config.rules) {
      if (!fileEventMatchesRule(rule, groupId, uploaderId, file)) continue;
      this.enqueue(rule.id, async () => this.mirrorUpload(rule, uploaderId, file), file.size);
    }
  }

  private observeGroupRecall(event: Record<string, any>): void {
    const groupId = normalizeId(event.group_id);
    const messageId = normalizeId(event.message_id);
    if (!groupId || !messageId) return;

    for (const rule of this.config.rules) {
      if (!rule.enabled || !rule.syncSourceRecall || rule.sourceGroupId !== groupId) continue;
      const state = this.getRuleState(rule.id);
      if (!state.current?.sourceMessageId || state.current.sourceMessageId !== messageId) continue;
      this.enqueue(rule.id, async () => this.cleanupCurrentAfterSourceRecall(rule, messageId));
    }
  }

  private enqueue(ruleId: string, task: () => Promise<void>, bytes = 0): void {
    if (!this.acceptingEvents) {
      this.log('warn', `规则 ${ruleId} 在关闭排空期间拒绝新事件`);
      return;
    }
    const queuedTasks = this.queuedTasksByRule.get(ruleId) || 0;
    const queuedBytes = this.queuedBytesByRule.get(ruleId) || 0;
    const normalizedBytes = Math.max(0, Number(bytes) || 0);
    if (queuedTasks >= MAX_QUEUED_TASKS_PER_RULE || queuedBytes + normalizedBytes > MAX_QUEUED_BYTES_PER_RULE) {
      const state = this.getRuleState(ruleId);
      state.lastErrorAt = Date.now();
      state.lastError = `group_file_mirror_queue_full:tasks=${queuedTasks}:bytes=${queuedBytes}`;
      this.saveState();
      this.log('error', `规则 ${ruleId} 队列已满，拒绝新事件 tasks=${queuedTasks} bytes=${queuedBytes}`);
      return;
    }
    this.queuedTasksByRule.set(ruleId, queuedTasks + 1);
    this.queuedBytesByRule.set(ruleId, queuedBytes + normalizedBytes);
    const previous = this.ruleTails.get(ruleId) || Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .catch(error => {
        const state = this.getRuleState(ruleId);
        state.lastErrorAt = Date.now();
        state.lastError = String((error as Error)?.message || error).slice(0, 1000);
        this.saveState();
        this.log('error', `规则 ${ruleId} 执行失败: ${state.lastError}`);
      });
    this.ruleTails.set(ruleId, next);
    void next.finally(() => {
      const remainingTasks = Math.max(0, (this.queuedTasksByRule.get(ruleId) || 1) - 1);
      const remainingBytes = Math.max(0, (this.queuedBytesByRule.get(ruleId) || normalizedBytes) - normalizedBytes);
      if (remainingTasks) this.queuedTasksByRule.set(ruleId, remainingTasks);
      else this.queuedTasksByRule.delete(ruleId);
      if (remainingBytes) this.queuedBytesByRule.set(ruleId, remainingBytes);
      else this.queuedBytesByRule.delete(ruleId);
      if (this.ruleTails.get(ruleId) === next) this.ruleTails.delete(ruleId);
    });
  }

  async drain(timeoutMs = 15_000): Promise<void> {
    this.acceptingEvents = false;
    const tails = Array.from(this.ruleTails.values());
    if (!tails.length) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled(tails).then(() => undefined),
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => reject(new Error('group_file_mirror_drain_timeout')), Math.max(1, timeoutMs));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runWithRetry<T>(
    rule: GroupFileMirrorRule,
    operation: string,
    execute: () => Promise<T>,
  ): Promise<T> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= rule.retryCount; attempt += 1) {
      try {
        return await execute();
      } catch (error) {
        lastError = error;
        if (attempt >= rule.retryCount) break;
        await sleep(rule.retryDelayMs * (attempt + 1));
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || `operation_failed:${operation}`));
  }

  private requireRuntime(): RuntimeBinding {
    if (!this.runtime) throw new Error('group_file_mirror_runtime_not_bound');
    return this.runtime;
  }

  private requireHostSuccess<T>(operation: string, result: HostOperationResult<T>): T {
    if (result.state === 'success' && result.data !== undefined) return result.data;
    const reason = result.reason || `host_operation_${result.state}`;
    throw new Error(`${operation}:${reason}`);
  }

  private callCoreActionWithRetry(rule: GroupFileMirrorRule, action: string, params: unknown): Promise<unknown> {
    const runtime = this.requireRuntime();
    return this.runWithRetry(rule, action, () => runtime.hostProfile.actions.call(action, params));
  }

  private async mirrorUpload(rule: GroupFileMirrorRule, uploaderId: string, file: GroupFileDescriptor): Promise<void> {
    const state = this.getRuleState(rule.id);
    if (state.current?.sourceFileId === file.id && state.current.sourceGroupId === rule.sourceGroupId) {
      this.log('debug', `规则 ${rule.id} 跳过重复文件 ${file.name} (${file.id})`);
      return;
    }

    await this.cleanupPending(rule, state);
    const previous = state.current;
    const needsPreviousCleanup = Boolean(
      rule.keepLatestOnly
      && previous?.targetFileId
      && (rule.deletePreviousTargetFile || rule.recallPreviousTargetMessage)
      && !state.pendingCleanup.some(item => item.targetGroupId === previous.targetGroupId && item.targetFileId === previous.targetFileId),
    );
    if (needsPreviousCleanup && !canQueueGroupFileCleanup(state.pendingCleanup.length)) {
      state.lastErrorAt = Date.now();
      state.lastError = `group_file_mirror_cleanup_queue_full:pending=${state.pendingCleanup.length}`;
      this.saveState();
      throw new Error('group_file_mirror_cleanup_queue_full');
    }

    const runtime = this.requireRuntime();
    const sourceUrlData = this.requireHostSuccess(
      'group_file_url',
      await this.runWithRetry(rule, 'group_file_url', () => runtime.hostProfile.getGroupFileUrl({
        groupId: rule.sourceGroupId,
        fileId: file.id,
        busid: file.busid,
      })),
    );
    const sourceUrl = normalizeId(sourceUrlData.url);
    if (!/^https?:\/\//i.test(sourceUrl)) throw new Error(`未取得可用的群文件下载地址: ${file.name}`);

    const uploadData = this.requireHostSuccess(
      'group_file_upload',
      await this.runWithRetry(rule, 'group_file_upload', () => runtime.hostProfile.uploadGroupFile({
        groupId: rule.targetGroupId,
        source: sourceUrl,
        fileName: file.name,
        folderId: rule.targetFolderId,
      })),
    );
    const targetFileId = normalizeId(uploadData.fileId);
    if (!targetFileId) throw new Error(`目标群上传成功但未返回 file_id: ${file.name}`);

    const sourceMessage = this.findRecentMessage(rule.sourceGroupId, file.id, file.name, file.size);
    let targetMessage = this.findRecentMessage(rule.targetGroupId, targetFileId, file.name, file.size);
    if (!targetMessage && rule.messageLookupAttempts > 0) {
      const targetMessageId = await this.findMessageIdInHistory(rule, targetFileId, file.name, file.size);
      if (targetMessageId) {
        targetMessage = {
          groupId: rule.targetGroupId,
          messageId: targetMessageId,
          senderId: '',
          fileId: targetFileId,
          fileName: file.name,
          fileSize: file.size,
          observedAt: Date.now(),
        };
        this.rememberRecentMessage(targetMessage);
      }
    }

    state.current = {
      sourceGroupId: rule.sourceGroupId,
      sourceUploaderId: uploaderId,
      sourceFileId: file.id,
      sourceFileName: file.name,
      sourceFileSize: file.size,
      sourceBusid: file.busid,
      sourceMessageId: sourceMessage?.messageId || '',
      targetGroupId: rule.targetGroupId,
      targetFileId,
      targetFolderId: rule.targetFolderId,
      targetMessageId: targetMessage?.messageId || '',
      mirroredAt: Date.now(),
    };
    state.lastSuccessAt = Date.now();
    state.lastErrorAt = 0;
    state.lastError = '';

    if (needsPreviousCleanup && previous?.targetFileId && previous.targetFileId !== targetFileId) {
      this.queueCleanup(state, previous);
    }
    this.saveState();

    await this.cleanupPending(rule, state);
    this.log('info', `规则 ${rule.id} 已搬运 ${file.name} (${Math.round(file.size / 1024 / 1024 * 100) / 100} MB) ${rule.sourceGroupId} -> ${rule.targetGroupId}`);
  }

  private queueCleanup(state: MirrorRuleState, record: MirrorRecord): boolean {
    if (state.pendingCleanup.some(item => item.targetGroupId === record.targetGroupId && item.targetFileId === record.targetFileId)) return true;
    if (!canQueueGroupFileCleanup(state.pendingCleanup.length)) {
      state.lastErrorAt = Date.now();
      state.lastError = `group_file_mirror_cleanup_queue_full:pending=${state.pendingCleanup.length}`;
      this.log('error', state.lastError);
      return false;
    }
    state.pendingCleanup.push({
      targetGroupId: record.targetGroupId,
      targetFileId: record.targetFileId,
      targetFolderId: record.targetFolderId || '',
      targetMessageId: record.targetMessageId,
      sourceFileName: record.sourceFileName,
      sourceFileSize: record.sourceFileSize,
      messageRecalled: !record.targetMessageId,
      fileDeleted: !record.targetFileId,
      queuedAt: Date.now(),
      attemptCount: 0,
      lastAttemptAt: 0,
    });
    return true;
  }

  private async cleanupPending(rule: GroupFileMirrorRule, state: MirrorRuleState): Promise<void> {
    if (!state.pendingCleanup.length && !state.current?.sourceRecalled) return;
    const remaining: CleanupRecord[] = [];
    let fileCleanupRetained = false;
    let processed = 0;
    for (const item of state.pendingCleanup) {
      if (processed >= MAX_CLEANUP_ATTEMPTS_PER_PASS || !isGroupFileCleanupRetryDue(item)) {
        remaining.push(item);
        continue;
      }
      item.attemptCount = Math.min(1000, Math.max(0, Number(item.attemptCount) || 0) + 1);
      item.lastAttemptAt = Date.now();
      processed += 1;
      await this.cleanupTarget(rule, item);
      const messageDone = !rule.recallPreviousTargetMessage || item.messageRecalled;
      const fileDone = !rule.deletePreviousTargetFile || item.fileDeleted;
      if (!messageDone || !fileDone) remaining.push(item);
      if (rule.deletePreviousTargetFile && !item.fileDeleted) fileCleanupRetained = true;
    }
    state.pendingCleanup = remaining;
    if (state.current?.sourceRecalled && canQueueGroupFileCleanup(state.pendingCleanup.length)) {
      const recalled = state.current;
      if (this.queueCleanup(state, recalled)) delete state.current;
    }
    if (fileCleanupRetained || state.pendingCleanup.length >= MAX_PENDING_CLEANUP_PER_RULE) {
      const retained = remaining.find(item => !item.fileDeleted);
      state.lastErrorAt = Date.now();
      state.lastError = state.pendingCleanup.length >= MAX_PENDING_CLEANUP_PER_RULE
        ? `群文件待清理队列已达上限 ${MAX_PENDING_CLEANUP_PER_RULE}，新搬运将暂停`
        : `旧群文件删除后尚未确认消失，已保留待清理 file=${retained?.targetFileId || 'unknown'}`;
    }
    this.saveState();
  }

  private async inspectTargetFilePresence(
    rule: GroupFileMirrorRule,
    item: CleanupRecord,
  ): Promise<TargetFilePresence> {
    const folderId = normalizeId(item.targetFolderId) || rule.targetFolderId || '/';
    try {
      const runtime = this.requireRuntime();
      const result = await this.runWithRetry(rule, 'group_file_list', () => runtime.hostProfile.listGroupFiles({
        groupId: item.targetGroupId,
        folderId,
      }));
      if (result.state !== 'success' || !result.data) {
        this.log('debug', `规则 ${rule.id} 目标群文件列表无法确认 file=${item.targetFileId} state=${result.state} reason=${result.reason || 'none'}`);
        return 'unknown';
      }
      if (result.data.files.some(file => file.fileId === item.targetFileId)) return 'present';
      return result.data.complete === true ? 'absent' : 'unknown';
    } catch (error) {
      this.log('debug', `规则 ${rule.id} 核验目标群文件状态失败 file=${item.targetFileId}: ${String(error)}`);
      return 'unknown';
    }
  }

  private async verifyTargetFileDeletion(
    rule: GroupFileMirrorRule,
    item: CleanupRecord,
  ): Promise<{ presence: TargetFilePresence; observations: TargetFilePresence[] }> {
    const observations: TargetFilePresence[] = [];
    let previousDelay = 0;
    for (const delay of TARGET_FILE_DELETE_VERIFY_DELAYS_MS) {
      if (delay > previousDelay) await sleep(delay - previousDelay);
      previousDelay = delay;
      observations.push(await this.inspectTargetFilePresence(rule, item));
    }
    return {
      presence: resolveTargetFileDeletionVerification(observations),
      observations,
    };
  }

  private async cleanupTarget(rule: GroupFileMirrorRule, item: CleanupRecord): Promise<void> {
    if (rule.recallPreviousTargetMessage && item.targetMessageId && !item.messageRecalled) {
      try {
        await this.callCoreActionWithRetry(rule, 'delete_msg', { message_id: item.targetMessageId });
        item.messageRecalled = true;
      } catch (error) {
        if (isAlreadyGoneError(error)) item.messageRecalled = true;
        else this.log('warn', `规则 ${rule.id} 撤回旧文件消息失败 message=${item.targetMessageId}: ${String(error)}`);
      }
    }

    if (rule.deletePreviousTargetFile && item.targetFileId && !item.fileDeleted) {
      const runtime = this.requireRuntime();
      let deleteResult: HostOperationResult<{ confirmed: boolean }>;
      try {
        deleteResult = await this.runWithRetry(rule, 'group_file_delete', () => runtime.hostProfile.deleteGroupFile({
          groupId: item.targetGroupId,
          fileId: item.targetFileId,
          folderId: item.targetFolderId || rule.targetFolderId || '/',
        }));
      } catch (error) {
        deleteResult = { state: 'failed', reason: String((error as Error)?.message || error) };
      }

      const verification = await this.verifyTargetFileDeletion(rule, item);
      const observationText = verification.observations.join('>');
      if (verification.presence === 'absent') {
        item.fileDeleted = true;
        this.log('info', `规则 ${rule.id} 删除旧群文件已确认消失 file=${item.targetFileId} actionState=${deleteResult.state} observations=${observationText}`);
        return;
      }

      const reason = String(deleteResult.reason || 'none').replace(/\s+/g, ' ').slice(0, 300);
      this.log('warn', `规则 ${rule.id} 删除旧群文件后未确认消失 file=${item.targetFileId} actionState=${deleteResult.state} presence=${verification.presence} observations=${observationText} reason=${reason}; 保留待清理`);
    }
  }

  private async cleanupCurrentAfterSourceRecall(rule: GroupFileMirrorRule, sourceMessageId: string): Promise<void> {
    const state = this.getRuleState(rule.id);
    const current = state.current;
    if (!current || current.sourceMessageId !== sourceMessageId) return;
    if (!this.queueCleanup(state, current)) {
      current.sourceRecalled = true;
      this.saveState();
      return;
    }
    delete state.current;
    this.saveState();
    await this.cleanupPending(rule, state);
    this.log('info', `规则 ${rule.id} 已同步来源撤回 message=${sourceMessageId}`);
  }

  private async findMessageIdInHistory(
    rule: GroupFileMirrorRule,
    targetFileId: string,
    fileName: string,
    fileSize: number,
  ): Promise<string> {
    for (let attempt = 0; attempt < rule.messageLookupAttempts; attempt += 1) {
      await sleep(rule.messageLookupDelayMs);
      try {
        const runtime = this.requireRuntime();
        const result = await this.runWithRetry(rule, 'group_message_history', () => runtime.hostProfile.getGroupMessageHistory({
          groupId: rule.targetGroupId,
          anchorMessageId: '0',
          count: 50,
        }));
        if (result.state !== 'success' || !result.data) {
          this.log('debug', `规则 ${rule.id} 查询目标文件消息无法确认 state=${result.state} reason=${result.reason || 'none'}`);
          continue;
        }
        const messages = result.data.messages;
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          const message = messages[index];
          const files = extractFileSegmentsFromMessage(message);
          if (!files.some(file => {
            return Boolean(targetFileId && file.fileId && targetFileId === file.fileId);
          })) continue;
          const messageId = extractMessageId(message);
          if (messageId) return messageId;
        }
      } catch (error) {
        this.log('debug', `规则 ${rule.id} 第 ${attempt + 1} 次查询目标文件消息失败: ${String(error)}`);
      }
    }
    return '';
  }
}

export const groupFileMirrorService = new GroupFileMirrorService();
