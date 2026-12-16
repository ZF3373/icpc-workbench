import { useEffect, useState } from 'react'
import { Alert, App, Button, Input, Modal, Space, Tag, Typography } from 'antd'
import { ClockCircleOutlined, CodeOutlined } from '@ant-design/icons'
import { isTauriShell } from '../externalLinks'
import { get } from '../api'
import CodeEditor from './CodeEditor'
import type { TrainingSession } from '../../../shared/src/training.ts'

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>
type RunResult = { mode?: string; result?: { ok: boolean; timedOut?: boolean; stdout?: string; stderr?: string; code?: number | null; stress?: boolean; completed?: number; mismatch?: unknown; matches?: boolean }; stage?: string; stdout?: string; stderr?: string }

function invoke(): Invoke | null {
  const value = (window as unknown as { __TAURI__?: { core?: { invoke?: Invoke } } }).__TAURI__
  return value?.core?.invoke ?? null
}

const SAMPLE = '#include <bits/stdc++.h>\nusing namespace std;\nint main(){ long long x; if(cin>>x) cout<<x*x<<"\\n"; }'

function remainingLabel(deadlineAt: string, now: number): string {
  const seconds = Math.max(0, Math.ceil((Date.parse(deadlineAt) - now) / 1000))
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value) => String(value).padStart(2, '0')).join(':')
}

/** 桌面端本地编译运行入口。源码和输入只发给本机 Tauri command，不经过服务器。 */
export default function LocalCodeRunner({ open: controlledOpen, onOpenChange, showTrigger = true }: {
  /** 受控模式：插件宿主等外部入口打开弹窗时传入 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 是否显示组件自带的「本地编译运行」按钮 */
  showTrigger?: boolean
} = {}) {
  const { message } = App.useApp()
  const [innerOpen, setInnerOpen] = useState(false)
  const [cwd, setCwd] = useState('')
  const [source, setSource] = useState(SAMPLE)
  const [input, setInput] = useState('')
  const [timeoutMs, setTimeoutMs] = useState('3000')
  const [expected, setExpected] = useState('')
  const [generator, setGenerator] = useState('')
  const [referenceSource, setReferenceSource] = useState('')
  const [iterations, setIterations] = useState('100')
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<RunResult | null>(null)
  const [virtualSession, setVirtualSession] = useState<TrainingSession | null>(null)
  const [now, setNow] = useState(Date.now())
  const desktop = isTauriShell()
  const open = controlledOpen ?? innerOpen

  function setOpen(value: boolean) {
    if (controlledOpen === undefined) setInnerOpen(value)
    onOpenChange?.(value)
  }

  useEffect(() => {
    if (!open) return
    let active = true
    const loadVirtualSession = async () => {
      try {
        const { sessions } = await get<{ sessions: TrainingSession[] }>('/api/training/sessions/recent/virtual')
        if (!active) return
        setVirtualSession(sessions.find((session) => session.status !== 'finished') ?? null)
        setNow(Date.now())
      } catch {
        // 浏览器版未登录、后端不可用或没有虚拟参赛功能时不显示倒计时，不影响本地编译。
        if (active) setVirtualSession(null)
      }
    }
    void loadVirtualSession()
    const tick = window.setInterval(() => setNow(Date.now()), 1000)
    const poll = window.setInterval(() => void loadVirtualSession(), 15_000)
    return () => {
      active = false
      window.clearInterval(tick)
      window.clearInterval(poll)
    }
  }, [open])

  async function run() {
    const call = invoke()
    if (!desktop || !call) { message.info('本地编译仅在 Windows 桌面版可用，浏览器版不会执行本机程序'); return }
    setRunning(true); setResult(null)
    try {
      const value = await call('run_local_cpp', { request: { cwd, source, input, expected: expected || undefined,
        generator: generator || undefined, referenceSource: referenceSource || undefined,
        iterations: Number(iterations) || 100, timeoutMs: Number(timeoutMs) || 3000 } }) as RunResult
      setResult(value)
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)) }
    finally { setRunning(false) }
  }

  async function chooseDirectory() {
    const call = invoke()
    if (!desktop || !call) { message.info('目录选择器仅在桌面版可用'); return }
    try {
      const selected = await call('plugin:dialog|open', { options: { directory: true, multiple: false, title: '选择 C++ 工作目录' } })
      if (typeof selected === 'string') setCwd(selected)
    } catch (error) { message.error(error instanceof Error ? error.message : String(error)) }
  }

  return <>
    {showTrigger && <Button size="small" icon={<CodeOutlined />} onClick={() => setOpen(true)}>本地编译运行</Button>}
    <Modal open={open} onCancel={() => setOpen(false)} footer={null} width={920} title="本地编译运行（桌面版）" destroyOnHidden>
      <Space direction="vertical" style={{ width: '100%' }} size="middle">
        {!desktop && <Alert type="info" showIcon message="当前是浏览器版" description="为避免网页获得本机执行权限，编译、运行与对拍只在 Windows 桌面壳中提供。" />}
        {desktop && <Alert type="warning" showIcon message="本地代码会以当前 Windows 用户权限执行" description="请只运行自己信任的源码。当前提供超时终止，但不提供独立容器、网络隔离或可靠内存上限。不要运行来源不明的程序。" />}
        <Typography.Text type="secondary">选择一个本机工作目录（例如 D:\\code\\demo）。程序会在该目录的 .icpc-workbench-run 临时目录编译，结束后清理源码与可执行文件。</Typography.Text>
        <Space.Compact style={{ width: '100%' }}><Input aria-label="工作目录" value={cwd} onChange={e => setCwd(e.target.value)} placeholder="选择工作目录或填写绝对路径" /><Button onClick={() => void chooseDirectory()}>选择文件夹</Button></Space.Compact>
        <div>
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 6 }}>C++ 源码 · 支持语法高亮与 Tab 关键字补全</Typography.Text>
          <CodeEditor ariaLabel="C++ 源码" language="cpp" value={source} onChange={setSource} height={260} placeholder="C++ 源码" enableCppCompletion />
        </div>
        <Input.TextArea aria-label="期望输出" value={expected} onChange={e => setExpected(e.target.value)} rows={2} placeholder="可选：样例期望输出，留空则只运行" />
        <details><summary>随机对拍设置（可选）</summary><Space direction="vertical" style={{ width: '100%', marginTop: 8 }}>
          <Typography.Text type="secondary">生成器需从标准输入读取轮次编号并向标准输出生成一组输入。程序将与暴力对照程序比较标准输出。</Typography.Text>
          <CodeEditor ariaLabel="随机数据生成器" language="cpp" value={generator} onChange={setGenerator} height={150} placeholder="C++ 随机数据生成器" enableCppCompletion />
          <CodeEditor ariaLabel="暴力对照程序" language="cpp" value={referenceSource} onChange={setReferenceSource} height={150} placeholder="C++ 暴力解" enableCppCompletion />
        </Space></details>
        <div className="local-runner-actions">
          <div className="local-runner-controls">
            <Space wrap>
              <Input aria-label="标准输入" value={input} onChange={e => setInput(e.target.value)} placeholder="标准输入" style={{ minWidth: 260 }} />
              <Input aria-label="超时毫秒" value={timeoutMs} onChange={e => setTimeoutMs(e.target.value)} addonAfter="ms" style={{ width: 150 }} />
              {generator && referenceSource && <Input aria-label="对拍轮数" value={iterations} onChange={e => setIterations(e.target.value)} addonAfter="轮" style={{ width: 130 }} />}
              <Button type="primary" loading={running} disabled={!cwd.trim() || !source.trim()} onClick={() => void run()}>编译并运行</Button>
            </Space>
          </div>
          {virtualSession && <VirtualCountdown session={virtualSession} now={now} />}
        </div>
        {result && <CardResult result={result} />}
      </Space>
    </Modal>
  </>
}

function VirtualCountdown({ session, now }: { session: TrainingSession; now: number }) {
  const left = Date.parse(session.deadlineAt) - now
  const elapsed = session.status === 'elapsed' || left <= 0
  return <span className={`local-runner-countdown${left <= 5 * 60_000 ? ' is-urgent' : ''}`} title={session.title}>
    <ClockCircleOutlined />
    {elapsed ? '虚拟参赛 · 待结算' : <>虚拟参赛剩余 <strong>{remainingLabel(session.deadlineAt, now)}</strong></>}
  </span>
}

function CardResult({ result }: { result: RunResult }) {
  const compileError = result.stage === 'compile'
  const run = result.result
  const stress = run?.stress === true
  const ok = compileError ? false : run?.ok === true
  return <div style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 12 }}>
    <Space><Tag color={ok ? 'success' : 'error'}>{compileError ? '编译失败' : stress ? ok ? '对拍通过' : '发现差异' : run?.matches === true ? '样例通过' : run?.timedOut ? '超时' : ok ? '运行成功' : '运行失败'}</Tag>
      {run?.completed != null && <Typography.Text type="secondary">已完成 {String(run.completed)} 轮</Typography.Text>}
      {run?.code != null && <Typography.Text type="secondary">退出码 {run.code}</Typography.Text>}</Space>
    {stress && !ok && <pre style={{ whiteSpace: 'pre-wrap', margin: '10px 0 0' }}>{JSON.stringify(run.mismatch, null, 2)}</pre>}
    {!!(result.stdout ?? run?.stdout) && <pre style={{ whiteSpace: 'pre-wrap', margin: '10px 0 0' }}>{result.stdout ?? run?.stdout}</pre>}
    {!!(result.stderr ?? run?.stderr) && <pre style={{ whiteSpace: 'pre-wrap', margin: '10px 0 0', color: 'var(--red)' }}>{result.stderr ?? run?.stderr}</pre>}
  </div>
}
