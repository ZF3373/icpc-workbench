/**
 * 桌面壳主窗口 → 全局助手窗口的深链转发桥。
 *
 * 兼容两种既有入口：
 * - 直接访问 `/ai?ask=…`：唤起全局窗口并回到原宿主路由；
 * - 命令面板在当前页 URL 上写入 `?plan=/?ask=/?contest=/?problem=`：摘出参数交给
 *   全局窗口后清掉当前页上的 AI 参数，宿主页面自己的 query（如 `?q=`）保持不变。
 */
import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  collectAiDeepLink,
  openGlobalAssistant,
  stripAiDeepLink,
} from './assistantGlobal'

export default function GlobalAssistantBridge() {
  const loc = useLocation()
  const nav = useNavigate()
  const hostPathRef = useRef('/')
  const handledKeyRef = useRef('')

  // 记住进入 /ai 前的宿主路由；/ai 只是深链中转站，不该成为返回目标
  useEffect(() => {
    if (loc.pathname !== '/ai') hostPathRef.current = loc.pathname
  }, [loc.pathname])

  useEffect(() => {
    const isAiRoute = loc.pathname === '/ai'
    const aiSearch = collectAiDeepLink(loc.search)
    if (!isAiRoute && !aiSearch) {
      handledKeyRef.current = ''
      return
    }
    const key = `${loc.pathname}${loc.search}`
    if (handledKeyRef.current === key) return
    handledKeyRef.current = key

    if (isAiRoute) {
      openGlobalAssistant(aiSearch ?? undefined)
      const rest = stripAiDeepLink(loc.search)
      nav({ pathname: hostPathRef.current, search: rest }, { replace: true })
      return
    }

    openGlobalAssistant(aiSearch ?? undefined)
    const rest = stripAiDeepLink(loc.search)
    nav({ pathname: loc.pathname, search: rest }, { replace: true })
  }, [loc.pathname, loc.search, nav])

  return null
}
