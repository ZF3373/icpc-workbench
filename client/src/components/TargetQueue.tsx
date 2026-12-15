import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Empty, List, Pagination, Segmented, Space, Tag } from 'antd';
import type { PlatformId } from '../../../shared/src/index.ts';
import { get, put } from '../api';
import { notifyStudyChanged, openProblemStudy, STUDY_CHANGED_EVENT } from '../studyEvents';
import PlatformTag from './PlatformTag';
interface QueueRow { identity: string; queuedAt: string | null; completed: boolean; problem: {
  platform: PlatformId; problemKey: string; title: string; difficulty: number | null; url: string | null } }
export default function TargetQueue() {
  const [view, setView] = useState<'queue' | 'favorite'>('queue');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ total: number; items: QueueRow[] }>({ total: 0, items: [] });
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const load = useCallback((signal?: AbortSignal) => {
    setLoading(true);
    return get<typeof data>(`/api/study/queue?view=${view}&page=${page}&pageSize=10`, { signal }).then(result => {
      if (!signal?.aborted) { setData(result); setError(''); if (page > 1 && !result.items.length) setPage(page - 1); }
    }).catch((e: Error) => { if (!signal?.aborted) setError(e.message); })
      .finally(() => { if (!signal?.aborted) setLoading(false); });
  }, [page, view]);
  useEffect(() => {
    let controller = new AbortController();
    void load(controller.signal);
    const refresh = () => { controller.abort(); controller = new AbortController(); void load(controller.signal); };
    window.addEventListener(STUDY_CHANGED_EVENT, refresh);
    return () => { controller.abort(); window.removeEventListener(STUDY_CHANGED_EVENT, refresh); };
  }, [load]);
  return <Card size="small" title={`${view === 'queue' ? '目标题单' : '收藏题目'} · ${data.total}`}
    extra={<Segmented<'queue' | 'favorite'> value={view} options={[{ label: '目标', value: 'queue' }, { label: '收藏', value: 'favorite' }]}
      onChange={next => { setView(next); setPage(1); }} />} style={{ marginBottom: 16 }}>
    <p style={{ color: 'var(--text-3)', marginTop: 0 }}>{view === 'queue' ? '加入目标后的 AC 会标记为完成。' : '收藏的题目可以随时回看或加入目标。'}</p>
    {error && <Alert type="error" message={error} action={<Button onClick={() => void load()}>重试</Button>} />}
    <List loading={loading} dataSource={data.items} locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={view === 'queue' ? '暂无目标题目' : '暂无收藏题目'} /> }}
      renderItem={row => <List.Item actions={[
        <Button size="small" key="note" onClick={() => openProblemStudy(row.problem)}>笔记与目标</Button>,
        <Button size="small" key="remove" onClick={() => void put('/api/study/problem', { ...row.problem, ...(view === 'queue' ? { queued: false } : { favorite: false }) })
          .then(notifyStudyChanged).catch((e: Error) => setError(e.message))}>{view === 'queue' ? '移出' : '取消收藏'}</Button>,
      ]}><Space wrap><PlatformTag id={row.problem.platform} />
        {row.problem.url ? <a href={row.problem.url} target="_blank" rel="noreferrer" style={{ textDecoration: view === 'queue' && row.completed ? 'line-through' : undefined }}>
          {row.problem.problemKey} · {row.problem.title}</a> : <span>{row.problem.problemKey} · {row.problem.title}</span>}
        {row.problem.difficulty != null && <Tag>{row.problem.difficulty}</Tag>}
        {view === 'queue' && row.completed && <Tag color="success">已完成本次目标</Tag>}
      </Space></List.Item>} />
    {data.total > 10 && <Pagination current={page} pageSize={10} total={data.total} onChange={setPage} showSizeChanger={false} />}
  </Card>;
}
