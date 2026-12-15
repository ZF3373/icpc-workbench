import { Router } from 'express';
import type { PlatformId } from '../../../shared/src/index.ts';
import { listPlatformIds } from '../platform/registry.ts';
import type { Db } from '../db/index.ts';
import { DEFAULT_USER_ID } from '../constants.ts';
import { computeLearningRoadmap } from '../learning/roadmap.ts';

export function learningRoutes(db: Db): Router {
  const router = Router();
  router.get('/roadmap', (req, res) => {
    const platform = req.query.platform;
    const account = req.query.account;
    if (platform !== undefined && (typeof platform !== 'string' || !listPlatformIds().includes(platform))) {
      res.status(400).json({ error: '平台参数无效' });
      return;
    }
    if (account !== undefined && (typeof account !== 'string' || !account.trim() || account.length > 200 || !platform)) {
      res.status(400).json({ error: '账号过滤必须同时指定平台，且账号不能为空' });
      return;
    }
    res.json(computeLearningRoadmap(db, DEFAULT_USER_ID, {
      ...(platform ? { platform: platform as PlatformId } : {}),
      ...(account ? { account: account as string } : {}),
    }));
  });
  return router;
}
