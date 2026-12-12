import { useEffect, useRef, useState } from 'react'
import { App as AntdApp, Alert, Button, Card, InputNumber, Segmented, Space, Tag, Tooltip } from 'antd'
import { ExperimentOutlined } from '@ant-design/icons'
import { get, post } from '../../api'
import {
  FSRS_DEFAULT_MAX_INTERVAL,
  FSRS_MAX_INTERVAL_MAX,
  FSRS_MAX_INTERVAL_MIN,
  FSRS_RETENTION_MAX,
  FSRS_RETENTION_MIN,
} from '../../../../shared/src/fsrs.ts'
import type { ReviewSchedulerSettings } from '../../../../shared/src/index.ts'

/**
 * 「复习调度」设置卡（issue #76）。
 *
 * 两套算法只能**选一套**，因为排期最终落在同一张 review_items 表上：
 * - 阶梯（默认，原有行为）：3/7/14/30/60/120/240/480 天固定档位 × 留存系数；
 * - FSRS：按记忆稳定度 + 目标保留率算间隔，练习反馈越诚实，排期越贴个人记忆曲线。
 *
 * 三个设计取舍（文案里也写给用户看）：
 * 1. 切换**不重排已有到期日**——下次反馈才按新算法走。否则一按开关，
 *    今天到期的题可能整片被推到一个月后，用户会以为复习库出错了。
 * 2. 目标保留率越高复习越密：0.9 是 FSRS 推荐的折中，0.95 大约要把复习量翻倍。
 * 3. 数字框**改完点保存**，而不是每敲一个字符就写一次设置：InputNumber 的
 *    onChange 在输入过程中会给出中间值（比如想输 120 会先出现 1、12），
 *    逐次落库既打日志也把「1 天」这种半截配置真的写进库。
 */
export function ReviewSchedulerCard() {
  const { message } = AntdApp.useApp()
  const [settings, setSettings] = useState<ReviewSchedulerSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 数字框的草稿值：null = 与服务器一致；有值 = 用户改过但还没保存 */
  const [draft, setDraft] = useState<{ retention: number | null; maxInterval: number | null }>({
    retention: null,
    maxInterval: null,
  })
  const dirty = draft.retention !== null || draft.maxInterval !== null
  /** 保存进行中时禁止再次提交：连续点两下会写出两份不同配置 */
  const inFlight = useRef(false)

  useEffect(() => {
    let alive = true
    get<ReviewSchedulerSettings>('/api/reviews/scheduler')
      .then((value) => { if (alive) setSettings(value) })
      .catch((e: Error) => { if (alive) setError(e.message) })
    return () => { alive = false }
  }, [])

  const save = async (patch: Partial<ReviewSchedulerSettings>): Promise<boolean> => {
    if (inFlight.current) return false
    inFlight.current = true
    setSaving(true)
    setError(null)
    try {
      const next = await post<ReviewSchedulerSettings>('/api/reviews/scheduler', patch)
      setSettings(next)
      return true
    } catch (e) {
      setError((e as Error).message)
      return false
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  /** 保存草稿里的数字项（只提交真正改过的那几项） */
  const saveDraft = async () => {
    const patch: Partial<ReviewSchedulerSettings> = {}
    if (draft.retention !== null) patch.retention = draft.retention
    if (draft.maxInterval !== null) patch.maxInterval = draft.maxInterval
    if (await save(patch)) {
      setDraft({ retention: null, maxInterval: null })
      message.success('复习调度已更新')
    }
  }

  const switchScheduler = async (value: ReviewSchedulerSettings['scheduler']) => {
    if (await save({ scheduler: value })) {
      // 切换算法不动已有排期（服务端语义），这里也只清掉数字草稿，避免把
      // 「改了一半的保留率」带到另一种算法上
      setDraft({ retention: null, maxInterval: null })
      message.success(value === 'fsrs' ? '已切到 FSRS，下一次复习反馈起按记忆强度排期' : '已切回固定阶梯')
    }
  }

  const scheduler = settings?.scheduler ?? 'ladder'
  const retention = draft.retention ?? settings?.retention ?? 0.9
  const maxInterval = draft.maxInterval ?? settings?.maxInterval ?? FSRS_DEFAULT_MAX_INTERVAL

  return (
    <Card
      title={<span className="settings-section-title"><ExperimentOutlined />复习调度</span>}
      size="small"
      extra={<Tag color={scheduler === 'fsrs' ? 'geekblue' : 'default'}>{scheduler === 'fsrs' ? 'FSRS' : '固定阶梯'}</Tag>}
    >
      <p className="muted-note">
        <b>固定阶梯</b>：3/7/14/30/60/120/240/480 天八档，困难退两档、掌握进一档、轻松进两档，
        再乘一个由失手次数与知识点掌握度算出的留存系数。
        <b> FSRS</b>：每次反馈只更新「记忆稳定度」与「难度」两个量，再由目标保留率反解下次间隔——
        同一档位不再一刀切，练得熟的题自然拉长、生疏的题自己回来。
      </p>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Space wrap>
          <Segmented
            value={scheduler}
            disabled={saving || settings === null}
            onChange={(value) => void switchScheduler(value as ReviewSchedulerSettings['scheduler'])}
            options={[
              { label: '固定阶梯（默认）', value: 'ladder' },
              { label: 'FSRS 记忆强度', value: 'fsrs' },
            ]}
          />
          <Tooltip title="切换只影响之后的复习反馈；已有到期日不会被重排，避免日历整片抖动。">
            <span className="muted-note">切换不影响已有排期</span>
          </Tooltip>
        </Space>

        <Space wrap size={8}>
          <span>目标保留率</span>
          <InputNumber
            size="small"
            style={{ width: 88 }}
            min={FSRS_RETENTION_MIN}
            max={FSRS_RETENTION_MAX}
            step={0.01}
            value={retention}
            disabled={scheduler !== 'fsrs' || saving}
            onChange={(value) => {
              // 只在值合法时才记草稿：清空输入框会给出 null，那不该把配置改成非法值
              if (typeof value === 'number') setDraft((d) => ({ ...d, retention: value }))
            }}
          />
          <Tooltip title="目标保留率越高，复习排期越密">
            <span className="muted-note">越高越密</span>
          </Tooltip>
          <span style={{ marginLeft: 8 }}>最长间隔</span>
          <InputNumber
            size="small"
            style={{ width: 88 }}
            min={FSRS_MAX_INTERVAL_MIN}
            max={FSRS_MAX_INTERVAL_MAX}
            step={30}
            value={maxInterval}
            disabled={scheduler !== 'fsrs' || saving}
            onChange={(value) => {
              if (typeof value === 'number') setDraft((d) => ({ ...d, maxInterval: value }))
            }}
          />
          <span className="muted-note">天</span>
          <Button size="small" type="primary" disabled={!dirty || saving} loading={saving} onClick={() => void saveDraft()}>
            保存参数
          </Button>
          {dirty && (
            <Button size="small" disabled={saving} onClick={() => setDraft({ retention: null, maxInterval: null })}>
              撤销
            </Button>
          )}
        </Space>

        {scheduler === 'fsrs' && (
          <Alert
            type="info"
            showIcon
            message="FSRS 的三个反馈按钮"
            description={
              <span>
                困难 = 记为遗忘（Again），稳定度回落到失手值；掌握 = 记住（Good）；轻松 = 记得很牢（Easy）。
                按钮悬停提示会给出三种选择各自约几天后再来。首次反馈按当时评级建立初始记忆状态，
                此前的复习记录仍然计入失手统计。
              </span>
            }
          />
        )}
        {error && <Alert type="error" showIcon message={error} />}
      </Space>
    </Card>
  )
}
