/**
 * 插件自带的按域名节流 fetch（官方 OJ 插件共用）。
 *
 * 为什么插件要自己带一层：提交同步适配器（`adapter.fetchUserSubmissions`）的接口里**没有**
 * fetch 参数 —— 主程序没法把自己的节流层注入进来。插件如果直接用全局 fetch，就绕过了
 * 主程序的全局节流表，等于用「作品站最低要求」的频率连发，正是会触发平台风控的节奏。
 *
 * 语义与主程序 `server/src/net/hostThrottle.ts` 的 `createHostThrottle` 一致（预约时间片、
 * 间隔是下限而非叠加、子域归父域、等待可被 signal 打断），间隔表取插件清单里声明的
 * `platform.hosts`，未登记的域名落到保守的兜底间隔。
 *
 * 题库 / 日历 / 难度回填这三条链路主程序会把**自己的**节流 fetch 作为参数传进来，
 * 那几条链路不需要再包这一层。
 */

/** 未登记域名的兜底间隔（毫秒）：与主程序 DEFAULT_HOST_MIN_INTERVAL_MS 同值 */
const DEFAULT_MIN_INTERVAL_MS = 1200;

function hostOf(input: string | URL | Request): string {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 节奏桶：命中表里的域名本身，子域归到父域键；未命中则用自己的域名 */
function bucketOf(host: string, table: Record<string, number>): string {
  if (host === '') return '';
  if (Object.hasOwn(table, host)) return host;
  for (const key of Object.keys(table)) {
    if (host.endsWith(`.${key}`)) return key;
  }
  return host;
}

/** 精确匹配优先，其次子域后缀（点边界），最后兜底 */
function intervalForHost(host: string, table: Record<string, number>, fallback: number): number {
  if (host === '') return fallback;
  if (Object.hasOwn(table, host)) return table[host]!;
  for (const key of Object.keys(table)) {
    if (host.endsWith(`.${key}`)) return table[key]!;
  }
  return fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 可被 signal 打断的等待：等待期间中止 → 立即抛出且不发起请求 */
async function sleepInterruptible(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error('请求已被取消');
  if (!signal) {
    await sleep(ms);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason ?? new Error('请求已被取消'));
    signal.addEventListener('abort', onAbort, { once: true });
    sleep(ms).then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/**
 * 创建按域名节流的 fetch。
 *
 * @param hosts 域名 → 最小请求间隔（毫秒），即插件清单的 platform.hosts
 * @param fallbackMs 未登记域名的兜底间隔
 */
export function createPluginThrottledFetch(
  hosts: Record<string, number>,
  fallbackMs: number = DEFAULT_MIN_INTERVAL_MS,
): typeof fetch {
  const table = { ...hosts };
  /** 节奏桶 → 下次可发出请求的最早时刻（时间片预约） */
  const nextAllowedAt = new Map<string, number>();

  const throttled = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const host = hostOf(input as string | URL | Request);
    const bucket = bucketOf(host, table);
    const interval = intervalForHost(host, table, fallbackMs);
    const t = Date.now();
    const prevAllowed = nextAllowedAt.get(bucket);
    const startAt = Math.max(t, prevAllowed ?? 0);
    nextAllowedAt.set(bucket, startAt + interval);
    const wait = startAt - t;
    if (wait > 0) await sleepInterruptible(wait, init?.signal);
    return fetch(input, init);
  }) as typeof fetch;

  return throttled;
}
