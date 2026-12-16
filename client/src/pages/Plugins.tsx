/**
 * 「插件」页：按需扩展工作台能力（OJ 平台 / AI 提供商 / 复习排期算法）。
 *
 * 2026-12 从设置页独立出来：插件决定的是「软件有哪些能力」，不是某项偏好配置，
 * 放在设置里既难找也和「设置」页的其它卡片不是一回事。侧边栏入口在「扩展」组。
 */
import PageHeader from '../components/PageHeader'
import PluginsPanel from './plugins/PluginsPanel'

export default function Plugins() {
  return (
    <div>
      <PageHeader
        title="插件"
        description="按 OJ 平台、功能模块、AI 提供商与复习排期算法分类管理；卸载只删插件文件，已有刷题数据保留"
      />
      {/* 容器查询宿主：面板按内容区自身宽度决定是否分两列 */}
      <div className="plugins-panel-host">
        <PluginsPanel />
      </div>
    </div>
  )
}
