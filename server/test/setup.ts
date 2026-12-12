/**
 * 全局测试前置（`node --import ./test/setup.ts --test ...`）。
 *
 * 主程序不再内置任何 OJ，测试进程启动时由这里注册夹具平台
 * （`helpers/fixturePlatforms.ts`），等价于「官方插件全部装好」。
 */
import { registerFixturePlatforms } from './helpers/fixturePlatforms.ts';

const result = registerFixturePlatforms();
if (result.rejected.length > 0) {
  throw new Error(`[test-setup] 夹具平台注册失败: ${JSON.stringify(result.rejected)}`);
}
