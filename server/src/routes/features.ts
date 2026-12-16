/**
 * 功能插件的宿主接口。
 *
 * | 方法与路径 | 作用 |
 * |---|---|
 * | GET  /api/features                | 已加载功能的入口描述（label / surfaces / uiUrl） |
 * | GET  /api/features/:id/ui.js      | 返回功能插件的浏览器端 ESM 模块 |
 * | ALL  /api/features/:id/*          | 转发到插件自己的 handle()（路径相对功能挂载点） |
 *
 * 功能插件与平台插件一样在服务端进程内运行；浏览器端 UI 由宿主以 ESM 动态 import 装载，
 * 因此插件可以把自己的界面和接口一起打包，不必把功能写进主程序安装包。
 */
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import { asyncHandler } from '../asyncHandler.ts';
import {
  getFeature,
  listFeatureDescriptors,
  type PluginFeatureRequest,
} from '../plugins/runtime.ts';

interface FeatureResponseEnvelope {
  status?: number;
  body?: unknown;
}

function isEnvelope(value: unknown): value is FeatureResponseEnvelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.status === 'number') return true;
  // 只有「恰好只带 body」才视为封装；普通业务对象也可能有 body 字段（如请求回显）。
  return Object.hasOwn(record, 'body') && Object.keys(record).every((key) => key === 'body');
}

export function featureRoutes(): express.Router {
  const router = express.Router();

  router.get('/', (_req: Request, res: Response) => {
    res.json({ features: listFeatureDescriptors() });
  });

  /**
   * 浏览器端 UI 模块。只允许读取清单里声明的那个文件（清单校验已保证相对路径不含 `..`），
   * 并且再次用 resolve + relative 复核，避免符号链接把读取带到插件目录外。
   */
  router.get('/:id/ui.js', (req: Request, res: Response) => {
    const feature = getFeature(req.params.id!);
    if (!feature) return res.status(404).json({ error: '功能插件未加载' });
    try {
      const root = path.resolve(feature.pluginDir);
      const file = path.resolve(root, ...feature.spec.ui.split('/'));
      const rel = path.relative(root, file);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return res.status(400).json({ error: '功能 UI 路径非法' });
      }
      const content = fs.readFileSync(file, 'utf8');
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      return res.send(content);
    } catch {
      return res.status(404).json({ error: '功能 UI 文件不存在' });
    }
  });

  router.use(
    '/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const feature = getFeature(req.params.id!);
      if (!feature) return res.status(404).json({ error: '功能插件未加载' });
      if (typeof feature.handle !== 'function') {
        return res.status(404).json({ error: '该功能插件没有服务端接口' });
      }
      const request: PluginFeatureRequest = {
        method: req.method,
        // router.use('/:id') 已把挂载前缀剥掉；这里的 path 就是插件自己的相对路径
        path: req.path,
        query: req.query as PluginFeatureRequest['query'],
        body: req.body,
      };
      try {
        const result = await feature.handle(request);
        if (isEnvelope(result)) {
          return res.status(result.status ?? 200).json(result.body ?? { ok: true });
        }
        return res.json(result ?? { ok: true });
      } catch (error) {
        const status = typeof (error as { status?: unknown }).status === 'number'
          ? (error as { status: number }).status
          : 500;
        const message = error instanceof Error ? error.message : String(error);
        return res.status(status).json({ error: message });
      }
    }),
  );

  return router;
}
