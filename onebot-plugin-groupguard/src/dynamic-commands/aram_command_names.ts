/**
 * 海斗（原“海符榜”）指令名的唯一来源。
 *
 * 指令名此前硬编码在动态命令插件、旧 interaction_service 路由、限流分类、
 * 角色分类、后台查询测试器和文档里，改名需要同时改十几处。这里集中定义：
 * - 对外只暴露 ARAM_COMMAND_NAME；
 * - 旧名保留为兼容别名，老群的使用习惯不会突然失效；
 * - 所有比较都走 matchAramCommandName / isAramCommand / stripAramCommandName，
 *   避免再次出现“只改了一处、另一处还在匹配旧名”的情况。
 */
const ARAM_COMMAND_PRIMARY = '海斗';
const ARAM_COMMAND_LEGACY = ['海符榜'] as const;

export const ARAM_COMMAND_NAME: string = ARAM_COMMAND_PRIMARY;
export const ARAM_COMMAND_LEGACY_NAMES: readonly string[] = ARAM_COMMAND_LEGACY;
export const ARAM_COMMAND_NAMES: readonly string[] = [ARAM_COMMAND_NAME, ...ARAM_COMMAND_LEGACY_NAMES];

export function aramCommandExample(hero = '亚索'): string {
  return `${ARAM_COMMAND_NAME} ${hero}`;
}

/** 返回命中的指令名（可能是兼容旧名），未命中返回 null。 */
export function matchAramCommandName(text: unknown): string | null {
  const value = String(text ?? '');
  for (const name of ARAM_COMMAND_NAMES) {
    if (value.startsWith(name)) return name;
  }
  return null;
}

export function isAramCommand(text: unknown): boolean {
  return matchAramCommandName(text) !== null;
}

/** 去掉命中的指令名（新旧都算），返回参数部分。 */
export function stripAramCommandName(text: unknown): string {
  const value = String(text ?? '');
  const matched = matchAramCommandName(value);
  return (matched ? value.slice(matched.length) : value).trim();
}

/** 把旧名改写成新名，让注册表匹配、限流标签和日志只出现一个名字。 */
export function normalizeAramCommandName(text: unknown): string {
  const value = String(text ?? '');
  for (const legacy of ARAM_COMMAND_LEGACY_NAMES) {
    if (value.startsWith(legacy)) return `${ARAM_COMMAND_NAME}${value.slice(legacy.length)}`;
  }
  return value;
}
