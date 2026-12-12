/**
 * 示例外置插件（OJ 平台）。
 *
 * 这是一个**可运行的最小插件**，用来验证加载通道与接口形状：
 *   shared/src/plugin/types.ts   清单与接口版本
 *   server/src/platform/types.ts 平台能力接口
 *
 * 真实插件要做的事都在这一个文件里：
 * - createPlatform(ctx) 返回能力对象（没有的能力直接不给）；
 * - 提交适配器实现 fetchUserSubmissions / problemUrl；
 * - 凭据字段 credentialFields 决定设置页渲染什么输入框。
 *
 * 注意：插件与主程序同进程运行，能读到你的一切本机数据。只安装你信任的插件。
 */

/** @type {import('../../shared/src/plugin/types.ts').PluginManifest} */

const BASE = 'https://example-oj.test';

export function createPlatform(ctx) {
  ctx.logger.info('示例插件已加载（平台 id = exampleoj）');

  return {
    /**
     * 提交同步适配器。字段以清单里的 platform.meta.id 为准（运行时由主程序注入 platform）。
     * opts 的字段见 server/src/adapters/types.ts 的 FetchOptions（cookie / since / maxSubmissions…）。
     */
    adapter: {
      /** 声明支持 knownExternalIds 过滤（整页已知即提前终止） */
      knownIdsFilter: true,

      async fetchUserSubmissions(handle, opts = {}) {
        const cookie = opts.cookie ?? '';
        if (!cookie) {
          const err = new Error(`[${'exampleoj'}] 未配置 Cookie，请在设置页填入`);
          err.code = 'MANUAL_REQUIRED';
          throw err;
        }
        const res = await fetch(`${BASE}/api/submissions?user=${encodeURIComponent(handle)}`, {
          headers: { Cookie: cookie, Accept: 'application/json' },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          const err = new Error(`[${'exampleoj'}] 拉取失败：HTTP ${res.status}`);
          err.code = res.status === 401 || res.status === 403 ? 'auth_expired' : 'unknown';
          throw err;
        }
        const rows = await res.json();
        return rows.map((r) => ({
          platform: 'exampleoj',
          externalId: String(r.id),
          problem: {
            platform: 'exampleoj',
            problemKey: String(r.problemId),
            title: r.problemTitle ?? String(r.problemId),
            // 难度留空也可以：主程序会用 metaFetcher 回填
          },
          verdict: r.verdict,
          submittedAt: new Date(r.time * 1000).toISOString(),
          language: r.language ?? null,
        }));
      },

      problemUrl(problem) {
        return `${BASE}/problem/${problem.problemKey}`;
      },

      async checkAuth({ cookie }) {
        const res = await fetch(`${BASE}/api/me`, {
          headers: { Cookie: cookie },
          signal: AbortSignal.timeout(10_000),
        });
        return res.ok
          ? { ok: true, message: '登录有效' }
          : { ok: false, message: `HTTP ${res.status}：Cookie 可能已过期` };
      },
    },

    /** 设置页要渲染的凭据字段（与内置平台的 COOKIE_FIELDS 同构） */
    credentialFields: [
      {
        key: 'session',
        cookieName: 'SESSIONID',
        label: '登录会话',
        placeholder: '粘贴 SESSIONID 的值',
        password: true,
      },
    ],
  };
}
