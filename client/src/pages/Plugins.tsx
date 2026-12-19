/**
 * 「插件」页：按需扩展工作台能力（OJ 平台 / AI 提供商 / 复习排期算法）。
 *
 * 2026-12 从设置页独立出来：插件决定的是「软件有哪些能力」，不是某项偏好配置，
 * 放在设置里既难找也和「设置」页的其它卡片不是一回事。侧边栏入口在「扩展」组。
 *
 * 页面是纯单栏：顶部筛选栏 + 应用商店式网格 + 底部悬浮搜索，
 * 全部由 PluginsPanel 提供；这里只负责页头。
 */
import PageHeader from '../components/PageHeader'
import PluginsPanel from './plugins/PluginsPanel'

export default function Plugins() {
  return (
    <div>
      <PageHeader
        title="插件"
        description="按平台 / 功能分类管理；卸载只删插件文件，已有刷题数据保留"
      />
      <PluginsPanel />
    </div>
  )
}
