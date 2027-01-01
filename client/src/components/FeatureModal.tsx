/**
 * 功能插件宿主弹窗。
 *
 * 插件只提供一个浏览器端 ESM 模块（manifest.feature.ui），宿主动态 import 后调用
 * `mount(container, context)`。这样功能界面属于插件包，卸载插件后入口与界面一起消失；
 * 宿主不需要提前编译任何功能专用组件。
 */
import { useEffect, useRef, useState } from 'react'
import { Alert, Modal, Spin } from 'antd'
import type { FeatureDescriptor } from '../features'
import LocalCodeRunner from './LocalCodeRunner'

interface FeatureMountContext {
  featureId: string
  pluginId: string
  contestId?: string
  apiBase: string
  onClose: () => void
  /** 宿主能力：打开桌面端「本地编译运行」弹窗（浏览器版会提示不可执行） */
  openLocalCodeRunner: () => void
}

interface FeatureUiModule {
  mount?: (container: HTMLElement, context: FeatureMountContext) => void | (() => void) | Promise<void | (() => void)>
  unmount?: (container: HTMLElement) => void
}

export default function FeatureModal({ feature, contestId, open, onClose }: {
  feature: FeatureDescriptor | null
  contestId?: string
  open: boolean
  onClose: () => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [runnerOpen, setRunnerOpen] = useState(false)
  // 父组件每次重渲染都会给一个新函数；放进 effect 依赖会让插件 UI 反复卸载重挂。
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // 只依赖插件标识与地址等原始值：父组件每次重渲染给的新 feature 对象不会触发重复挂载
  const featureId = feature?.id
  const featurePluginId = feature?.pluginId
  const featureUiUrl = feature?.uiUrl

  useEffect(() => {
    if (!open || !featureId || !featureUiUrl || !featurePluginId) return
    let active = true
    let cleanup: (() => void) | undefined
    let moduleRef: FeatureUiModule | null = null
    // 挂载时的宿主容器：cleanup 读这个局部变量而不是 ref.current，避免容器已被卸载后取到 null
    let hostEl: HTMLDivElement | null = null
    let frame: number | undefined
    let attempts = 0
    setLoading(true)
    setError('')

    /**
     * antd Modal 的 body 是延迟挂载的：首帧 effect 里 hostRef 仍可能为 null。
     * 这里用 requestAnimationFrame 等容器出现再 import，避免弹窗永远停在加载态。
     */
    const mountWhenReady = (): void => {
      if (!active) return
      const host = hostRef.current
      if (!host) {
        attempts += 1
        if (attempts > 120) {
          setError('弹窗容器未能就绪')
          setLoading(false)
          return
        }
        frame = window.requestAnimationFrame(mountWhenReady)
        return
      }
      hostEl = host
      host.innerHTML = ''
      void import(/* @vite-ignore */ featureUiUrl)
        .then((module: FeatureUiModule) => {
          if (!active) return
          if (typeof module.mount !== 'function') throw new Error('功能插件 UI 没有导出 mount()')
          moduleRef = module
          return module.mount(host, {
            featureId,
            pluginId: featurePluginId,
            contestId,
            apiBase: `/api/features/${encodeURIComponent(featureId)}`,
            onClose: () => onCloseRef.current(),
            openLocalCodeRunner: () => setRunnerOpen(true),
          })
        })
        .then((result) => {
          if (!active) return
          if (typeof result === 'function') cleanup = result
          setLoading(false)
        })
        .catch((reason: unknown) => {
          if (!active) return
          setError(reason instanceof Error ? reason.message : String(reason))
          setLoading(false)
        })
    }
    frame = window.requestAnimationFrame(mountWhenReady)

    return () => {
      active = false
      if (frame !== undefined) window.cancelAnimationFrame(frame)
      if (cleanup) cleanup()
      else if (hostEl) moduleRef?.unmount?.(hostEl)
      if (hostEl) hostEl.innerHTML = ''
    }
  }, [open, featureId, featurePluginId, featureUiUrl, contestId])

  useEffect(() => {
    if (!open) setRunnerOpen(false)
  }, [open])

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={1000}
      destroyOnHidden
      title={feature ? feature.label : '功能'}
      className="feature-plugin-modal"
      styles={{ body: { minHeight: 520, maxHeight: '78vh', overflow: 'auto', paddingTop: 8 } }}
    >
      {loading && <div style={{ display: 'flex', justifyContent: 'center', padding: '80px 0' }}><Spin /></div>}
      {error && <Alert type="error" showIcon message="功能插件加载失败" description={error} />}
      <div ref={hostRef} />
      <LocalCodeRunner open={runnerOpen} onOpenChange={setRunnerOpen} showTrigger={false} />
    </Modal>
  )
}
