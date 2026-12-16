/**
 * 虚拟参赛 · 服务端入口。
 *
 * 功能插件不直接接触数据库：训练引擎留在宿主，插件只把界面请求转给
 * `ctx.services.training` 的通用能力。这样数据库迁移、同步结算、账号校验
 * 仍只有宿主一份实现，插件包只携带这项功能自己的接口与界面。
 */
import type {
  PluginContext,
  PluginFeatureModule,
  PluginFeatureRequest,
} from '../../shared/src/plugin/sdk.ts';

type TrainingService = Required<NonNullable<NonNullable<PluginContext['services']>['training']>>;

function httpError(status: number, message: string): never {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  throw error;
}

function trainingOf(ctx: PluginContext): TrainingService {
  const training = ctx.services?.training as TrainingService | undefined;
  if (!training) httpError(501, '当前工作台版本缺少训练服务，暂时无法使用虚拟参赛');
  return training;
}

function sessionRoute(path: string): { id: number; action: 'summary' | 'finish' | 'retry' | 'focus' } | null {
  const match = /^\/sessions\/(\d+)(?:\/(finish|retry|focus))?\/?$/.exec(path);
  if (!match) return null;
  const id = Number(match[1]);
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const action = match[2] === 'finish' ? 'finish' : match[2] === 'retry' ? 'retry' : match[2] === 'focus' ? 'focus' : 'summary';
  return { id, action };
}

export function createFeature(ctx: PluginContext): PluginFeatureModule {
  return {
    async handle(request: PluginFeatureRequest): Promise<unknown> {
      const training = trainingOf(ctx);
      const { method, path, body } = request;

      if (method === 'GET' && (path === '/' || path === '/choices' || path === '/choices/')) {
        return training.virtualChoices();
      }
      if (method === 'GET' && path === '/accounts') {
        return { accounts: training.enabledAccounts() };
      }
      if (method === 'GET' && path === '/sessions') {
        return { sessions: training.sessions() };
      }
      if (method === 'POST' && (path === '/start' || path === '/start/')) {
        const input = body && typeof body === 'object' ? (body as { id?: unknown; accounts?: unknown }) : {};
        return { session: await training.startVirtual(input) };
      }

      const route = sessionRoute(path);
      if (route) {
        if (route.action === 'summary' && method === 'GET') return training.session(route.id);
        if (method !== 'POST') httpError(405, '该接口只支持 POST');
        if (route.action === 'finish') return training.finishSession(route.id);
        if (route.action === 'retry') return training.retrySession(route.id);
        const input = body && typeof body === 'object' ? (body as { identity?: unknown }).identity : undefined;
        return training.setSessionFocus(route.id, input ?? null);
      }

      httpError(404, `未知的虚拟参赛接口：${method} ${path}`);
    },
  };
}
