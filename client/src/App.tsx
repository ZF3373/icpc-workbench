import { Suspense, lazy, useEffect, useState } from 'react';
import { Layout, Tooltip } from 'antd';
import { IconPanelLeft, IconPanelRight, IconSearch } from './components/icons';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
// 首屏页面保持同步 import：Dashboard 是默认路由，懒加载只会多一次往返
import Dashboard from './pages/Dashboard';
// 其余页面路由级懒加载：recharts / katex / codemirror 等重依赖随之拆出主 chunk
const Problems = lazy(() => import('./pages/Problems'));
const Plans = lazy(() => import('./pages/Plans'));
const Lists = lazy(() => import('./pages/Lists'));
const CalendarPage = lazy(() => import('./pages/Calendar'));
const Settings = lazy(() => import('./pages/Settings'));
const Plugins = lazy(() => import('./pages/Plugins'));
const About = lazy(() => import('./pages/About'));
const Today = lazy(() => import('./pages/Today'));
const Reviews = lazy(() => import('./pages/Reviews'));
const Contests = lazy(() => import('./pages/Contests'));
const Templates = lazy(() => import('./pages/Templates'));
const Mastery = lazy(() => import('./pages/Mastery'));
const ProblemStudyDrawer = lazy(() => import('./components/ProblemStudyDrawer'));
// AI 助手常驻悬浮窗：挂在路由之外，切到任何页面都不卸载（会话/流式回复持续可见）
const AssistantDock = lazy(() => import('./components/AssistantDock'));
import PageSkeleton from './components/PageSkeleton';
import ErrorBoundary from './components/ErrorBoundary';
import Reminder from './Reminder';
import ContestReminder from './ContestReminder';
import UpdateChecker from './UpdateChecker';
import SyncProgressBadge from './SyncProgressBadge';
import { get } from './api';
import SiderMenu from './components/SiderMenu';
import CommandPalette from './components/CommandPalette';
import { MENU } from './menuConfig';
import { dockDeepLinkSearch, requestAssistantOpen } from './components/assistantDockState';
import { isTauriShell } from './externalLinks';
import { subscribeMainNavigate } from './components/assistantGlobal';
import GlobalAssistantBridge from './components/GlobalAssistantBridge';
import { pushRecentPage } from './recentPages';
import ZoomControl from './components/ZoomControl';
import MiniTimerWindow from './components/MiniTimerWindow';
import { OPEN_STUDY_EVENT, type StudyIdentity } from './studyEvents';

const { Sider, Content } = Layout;

export default function App() {
  const nav = useNavigate();
  const loc = useLocation();
  const selected = MENU.some((m) => m.key === loc.pathname) ? loc.pathname : '/';
  const [collapsed, setCollapsed] = useState(false);
  const [version, setVersion] = useState('');
  /** 全局命令面板（Cmd/Ctrl + K） */
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** 首次「查看题目」事件发生前不挂载抽屉，避免首页提前拉取笔记编辑器依赖 */
  const [studyTarget, setStudyTarget] = useState<StudyIdentity | null | undefined>(undefined);

  useEffect(() => {
    const onOpenStudy = (event: Event): void => {
      const detail = (event as CustomEvent<StudyIdentity>).detail;
      if (detail?.platform && detail.problemKey) setStudyTarget(detail);
    };
    window.addEventListener(OPEN_STUDY_EVENT, onOpenStudy);
    return () => window.removeEventListener(OPEN_STUDY_EVENT, onOpenStudy);
  }, []);

  useEffect(() => {
    // 侧边栏版本号取自后端（exe 打包时注入 git tag；源码运行为 dev）
    get<{ version?: string }>('/api/health')
      .then((h) => setVersion(h.version ?? ''))
      .catch(() => {});
  }, []);

  // 记录最近访问（命令面板的第一个分组）；只记已知路由，避免把带 query 的地址记成两个入口
  useEffect(() => {
    if (MENU.some((m) => m.key === loc.pathname)) pushRecentPage(loc.pathname);
  }, [loc.pathname]);

  // 全局助手窗口发来的站内跳转（如「设置 → AI 配置」）：由主窗口路由执行
  useEffect(
    () =>
      subscribeMainNavigate((route) => {
        nav(route);
      }),
    [nav],
  );

  // 快捷键：Cmd/Ctrl + K 唤起命令面板，Esc 由面板自己处理
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (new URLSearchParams(loc.search).get('miniTimer') === '1') return <MiniTimerWindow />;

  return (
    <Layout style={{ minHeight: 'var(--app-viewport-height)' }}>
      <Reminder />
      <ContestReminder />
      {studyTarget !== undefined && (
        <Suspense fallback={null}><ProblemStudyDrawer initialTarget={studyTarget} /></Suspense>
      )}
      {/* 全局同步悬浮卡：切到任何页面都能看到「还在同步」，避免用户误以为卡住而退出 */}
      <SyncProgressBadge />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onNavigate={(path) => {
          // 与侧边栏同一语义：/ai 唤起常驻悬浮窗；带参深链把参数落到当前页 URL 供 Assistant 消费
          if (path.split('?')[0] === '/ai') {
            requestAssistantOpen();
            const search = dockDeepLinkSearch(loc.search, path.split('?')[1] ?? '');
            if (search !== null && loc.pathname !== '/ai') nav({ pathname: loc.pathname, search }, { replace: true });
            return;
          }
          nav(path);
        }}
      />
      {isTauriShell() ? (
        <Suspense fallback={null}><GlobalAssistantBridge /></Suspense>
      ) : (
        <Suspense fallback={null}><AssistantDock /></Suspense>
      )}
      <Sider
        width={198}
        collapsedWidth={60}
        collapsed={collapsed}
        breakpoint="md"
        onBreakpoint={setCollapsed}
        className="app-sider"
      >
        <div className="sider-logo">
          {collapsed ? (
            <Tooltip title="ICPC Workbench" placement="right">
              <span className="sider-logo-badge">
                <img src="/favicon.svg" alt="logo" />
              </span>
            </Tooltip>
          ) : (
            <span className="sider-logo-badge">
              <img src="/favicon.svg" alt="logo" />
            </span>
          )}
          <span className="sider-logo-text">
            ICPC Workbench
            <span className="sider-logo-sub">备赛工作台</span>
          </span>
        </div>
        <SiderMenu
          selected={selected}
          collapsed={collapsed}
          onNavigate={(key) => {
            // AI 助手是常驻悬浮窗（AssistantDock）：菜单项唤起/聚焦，不再整页切换
            if (key === '/ai') requestAssistantOpen();
            else nav(key);
          }}
        />
        <div className="sider-zoom">
          <ZoomControl kind="global" compact={collapsed} />
        </div>
        <div className="sider-footer">
          <button
            type="button"
            className="sider-footer-toggle"
            title={collapsed ? '展开侧栏' : '收起侧栏'}
            onClick={() => setCollapsed((c) => !c)}
          >
            {collapsed ? <IconPanelRight size={16} /> : <IconPanelLeft size={16} />}
          </button>
          {!collapsed && (
            <button
              type="button"
              className="sider-footer-search"
              title="全局搜索（Ctrl/⌘ + K）"
              onClick={() => setPaletteOpen(true)}
            >
              <IconSearch size={14} />
              <span>搜索</span>
              <kbd>⌘K</kbd>
            </button>
          )}
          <span className="sider-footer-version">
            <span className="sider-footer-dot" />
            {version || 'local'}
          </span>
        </div>
      </Sider>
      {/* 内边距与底色统一交给 index.css 的 .app-content（亮色极简版需要更大的留白，
          内联 style 会盖掉主题样式，所以这里不再写死 padding） */}
      <Content className="app-content">
        <UpdateChecker />
        <div className="content-container page-content" key={loc.pathname}>
          {/* Suspense 放 key 容器内层：切路由时 key 先强制重挂载，再按新页面 chunk 加载显示骨架 */}
          <Suspense fallback={<PageSkeleton stats={false} table rows={8} />}>
            <ErrorBoundary>
              <Routes>
                <Route path="/" element={<Dashboard />} />
                <Route path="/today" element={<Today />} />
                {/* /ai 不再是页面路由：Assistant 常驻悬浮窗（AssistantDock），深链 ?ask= 等由它消费 */}
                <Route path="/templates" element={<Templates />} />
                <Route path="/lists" element={<Lists />} />
                <Route path="/problems" element={<Problems />} />
                <Route path="/mastery" element={<Mastery />} />
                <Route path="/plans" element={<Plans />} />
                <Route path="/calendar" element={<CalendarPage />} />
                <Route path="/reviews" element={<Reviews />} />
                <Route path="/contests" element={<Contests />} />
                <Route path="/plugins" element={<Plugins />} />
                <Route path="/settings" element={<Settings />} />
                <Route path="/about" element={<About />} />
              </Routes>
            </ErrorBoundary>
          </Suspense>
        </div>
      </Content>
    </Layout>
  );
}
