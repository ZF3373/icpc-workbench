/**
 * 全局助手原生窗口的轻量入口：只有 `?assistantWindow=1` 时才挂载。
 * 真正的窗口界面（含 chatStore 订阅、Assistant 懒加载）单独分包，
 * 主窗口与浏览器模式不会加载这块代码。
 */
import { Suspense, lazy } from 'react'
import { MemoryRouter } from 'react-router-dom'

const AssistantWindow = lazy(() => import('./AssistantWindow'))

export default function AssistantWindowRoot() {
  return (
    <MemoryRouter initialEntries={[{ pathname: '/', search: window.location.search }]}>
      <Suspense fallback={null}>
        <AssistantWindow />
      </Suspense>
    </MemoryRouter>
  )
}
