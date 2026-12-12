/**
 * QOJ 插件侧的专属传输层（**单例**）：强制 HTTP/1.1 + 按域名节流。
 *
 * 与主程序 `server/src/net/qojTransport.ts` 同构，差别只在节流表：主程序用全局 `HOST_MIN_INTERVAL_MS`
 * 并受「拉取速度」倍率影响，插件用自己清单里的 `platform.hosts`（主程序会把它并入全局节流表，
 * 线上取两者较大者；这里再兜一层，保证插件即使脱离主程序节流层也不会超速）。
 *
 * 提交同步（适配器直连回退）与难度回填（ICPC 榜单读 QOJ 比赛页）共用同一个实例：
 * 两个节奏桶互不知情的话，实际频率会翻倍 —— 那正是风控来源。
 *
 * 节流逻辑在这里另写一份（而不是给 common/throttle.ts 加「底层 fetch」参数）：已发布的
 * Codeforces / AtCoder / 洛谷 / 牛客 四个插件共用 throttle.ts，改它会让那四个产物的内容
 * 与线上已签名发布的包不再一致。
 */
import { createHttp1Fetch } from '../../server/src/adapters/http1.ts';

/** 未登记域名的兜底间隔（毫秒） */
const DEFAULT_MIN_INTERVAL_MS = 1500;

function hostOf(input: string | URL | Request): string {
  try {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function bucketOf(host: string, table: Record<string, number>): string {
  if (host === '') return '';
  if (Object.hasOwn(table, host)) return host;
  for (const key of Object.keys(table)) {
    if (host.endsWith(`.${key}`)) return key;
  }
  return host;
}

function intervalForHost(host: string, table: Record<string, number>, fallback: number): number {
  if (host === '') return fallback;
  if (Object.hasOwn(table, host)) return table[host]!;
  for (const key of Object.keys(table)) {
    if (host.endsWith(`.${key}`)) return table[key]!;
  }
  return fallback;
}

let transport: typeof fetch | null = null;
let transportHosts: Record<string, number> | null = null;

/** 取共享的 QOJ 传输层（首次调用时创建） */
export function qojTransportFetch(hosts: Record<string, number>): typeof fetch {
  if (transport === null || transportHosts !== hosts) {
    const table = { ...hosts };
    const nextAllowedAt = new Map<string, number>();
    const base = createHttp1Fetch({ timeoutMs: 30_000 });
    transport = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const host = hostOf(input as string | URL | Request);
      const bucket = bucketOf(host, table);
      const interval = intervalForHost(host, table, DEFAULT_MIN_INTERVAL_MS);
      const t = Date.now();
      const startAt = Math.max(t, nextAllowedAt.get(bucket) ?? 0);
      nextAllowedAt.set(bucket, startAt + interval);
      const wait = startAt - t;
      if (wait > 0) {
        const signal = init?.signal;
        if (signal?.aborted) throw signal.reason ?? new Error('请求已被取消');
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, wait);
          const onAbort = (): void => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error('请求已被取消'));
          };
          signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      return base(input, init);
    }) as typeof fetch;
    transportHosts = hosts;
  }
  return transport;
}
