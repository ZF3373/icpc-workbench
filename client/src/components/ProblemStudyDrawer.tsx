import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Descriptions, Drawer, Space, Spin, Tag } from 'antd';
import { StarFilled, StarOutlined, AimOutlined } from '@ant-design/icons';
import { get, post, put } from '../api';
import { notifyStudyChanged, OPEN_STUDY_EVENT, STUDY_CHANGED_EVENT, type StudyIdentity } from '../studyEvents';
import PlatformTag from './PlatformTag';
import NoteWriterModal from './NoteWriterModal';
import Markdown from './Markdown';
import { shouldHideDifficulty, shouldHideTags, useProblemVisibility } from '../problemVisibility';

interface StudyState {
  identity: string;
  problem: StudyIdentity & { id: number; title: string; url: string | null; difficulty: number | null; tags: string[] };
  note: string; noteRevision: number; favorite: boolean; queuedAt: string | null;
  stats: { attempts: number; accepted: number | null; firstAcceptedAt: string | null; lastAcceptedAt: string | null };
  review: { id: number; stage: number; nextDueOn: string } | null;
}

export default function ProblemStudyDrawer({ initialTarget }: { initialTarget?: StudyIdentity | null }) {
  const visibility = useProblemVisibility();
  const { message, modal } = App.useApp();
  // 宿主在首次打开事件发生后才挂载本组件（避免首屏提前加载 Markdown/CodeMirror），
  // 因此首次目标经 prop 传入；挂载后的后续打开仍走 OPEN_STUDY_EVENT。
  const [target, setTarget] = useState<StudyIdentity | null>(initialTarget ?? null);
  const [state, setState] = useState<StudyState | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const dirty = !!state && draft !== state.note;
  const dirtyRef = useRef(dirty); dirtyRef.current = dirty;
  const sequence = useRef(0);
  const targetRef = useRef(target); targetRef.current = target;

  const confirmDiscard = (next: () => void) => {
    if (!dirtyRef.current) return next();
    modal.confirm({ title: '笔记尚未保存', content: '离开会丢弃当前草稿，请先保存或复制需要保留的内容。',
      okText: '丢弃草稿', cancelText: '继续编辑', onOk: next });
  };
  useEffect(() => {
    const open = (event: Event) => {
      const problem = (event as CustomEvent<StudyIdentity>).detail;
      if (!problem?.platform || !problem.problemKey) return;
      if (targetRef.current?.platform === problem.platform && targetRef.current.problemKey === problem.problemKey) return;
      confirmDiscard(() => setTarget(problem));
    };
    window.addEventListener(OPEN_STUDY_EVENT, open);
    return () => window.removeEventListener(OPEN_STUDY_EVENT, open);
  // The handler reads live draft/target refs, rather than registering once per keystroke.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modal]);

  useEffect(() => {
    if (!target) { sequence.current++; return; }
    const seq = ++sequence.current;
    const controller = new AbortController();
    setState(null); setDraft(''); setEditing(false); setLoading(true); setSaving(false); setError(''); setChangedElsewhere(false);
    get<StudyState>(`/api/study/problem?platform=${encodeURIComponent(target.platform)}&problemKey=${encodeURIComponent(target.problemKey)}`,
      { signal: controller.signal }).then(data => {
      if (seq !== sequence.current || controller.signal.aborted) return;
      setState(data); setDraft(data.note);
    }).catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [target]);

  useEffect(() => {
    const changed = () => { if (targetRef.current) setChangedElsewhere(true); };
    const beforeUnload = (event: BeforeUnloadEvent) => { if (dirtyRef.current) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener(STUDY_CHANGED_EVENT, changed);
    window.addEventListener('beforeunload', beforeUnload);
    return () => { window.removeEventListener(STUDY_CHANGED_EVENT, changed); window.removeEventListener('beforeunload', beforeUnload); };
  }, []);

  const update = async (body: Record<string, unknown>) => {
    if (!target || !state || saving) return;
    const seq = sequence.current;
    const identity = target;
    setSaving(true);
    try {
      const next = await put<StudyState>('/api/study/problem', { ...identity, ...body });
      if (sequence.current !== seq) return;
      setState(current => current ? { ...next, note: Object.hasOwn(body, 'note') ? next.note : current.note,
        noteRevision: Object.hasOwn(body, 'note') ? next.noteRevision : current.noteRevision } : next);
      if (Object.hasOwn(body, 'note')) setDraft(current => current === body.note ? next.note : current);
      if (Object.hasOwn(body, 'note')) setEditing(false);
      setError('');
      setChangedElsewhere(false);
      notifyStudyChanged();
      setChangedElsewhere(false);
      message.success(Object.hasOwn(body, 'note') ? '笔记已保存，各入口共用同一份内容' : '题目状态已更新');
    } catch (e) { if (sequence.current === seq) setError((e as Error).message); }
    finally { if (sequence.current === seq) setSaving(false); }
  };
  const reload = () => confirmDiscard(() => { if (target) setTarget({ ...target }); });

  return <Drawer open={!!target} title={state ? `${state.problem.problemKey} · ${state.problem.title}` : '题目笔记与目标'}
    width={880} onClose={() => { if (!saving) confirmDiscard(() => setTarget(null)); }}
    extra={<Button disabled={!state} onClick={() => setEditing(true)}>编辑笔记</Button>}>
    {loading && <Spin />}
    {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }}
      action={<Button onClick={reload} size="small">重新加载</Button>} />}
    {state && <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Space wrap><PlatformTag id={state.problem.platform} />
        {!shouldHideDifficulty(visibility, state.stats.accepted ?? 0) && state.problem.difficulty != null && <Tag>CF 标尺 {state.problem.difficulty}</Tag>}
        {!shouldHideTags(visibility, state.stats.accepted ?? 0) && state.problem.tags.map(tag => <Tag key={tag}>{tag}</Tag>)}
      </Space>
      <Space wrap>
        {state.problem.url && <Button href={state.problem.url} target="_blank" rel="noreferrer">打开原题</Button>}
        <Button disabled={saving} icon={state.favorite ? <StarFilled /> : <StarOutlined />}
          onClick={() => void update({ favorite: !state.favorite })}>{state.favorite ? '已收藏' : '收藏'}</Button>
        <Button disabled={saving} icon={<AimOutlined />} onClick={() => void update({ queued: !state.queuedAt })}>
          {state.queuedAt ? '移出目标题单' : '加入目标题单'}</Button>
        <Button disabled={saving || !!state.review} onClick={async () => {
          const seq = sequence.current;
          try {
            const result = await post<{ nextDueOn: string }>('/api/reviews', state.problem);
            message.success(`已加入复习，下次到期 ${result.nextDueOn}`);
            if (seq === sequence.current && !dirtyRef.current) setTarget(current => current && { ...current });
            else if (seq === sequence.current) setState(current => current && { ...current,
              review: { id: 0, stage: 0, nextDueOn: result.nextDueOn } });
          } catch (e) { message.error((e as Error).message); }
        }}>{state.review ? `复习到期 ${state.review.nextDueOn}` : '加入复习库'}</Button>
      </Space>
      <Descriptions size="small" column={3} items={[
        { key: 'attempts', label: '全部账号提交', children: state.stats.attempts },
        { key: 'ac', label: 'AC 次数', children: state.stats.accepted ?? 0 },
        { key: 'mirrors', label: '题目记录', children: '原题 / 镜像共用' },
      ]} />
      {changedElsewhere && <Alert type="info" showIcon message="学习数据已有更新，当前笔记草稿已保留。"
        action={<Button size="small" onClick={reload}>加载最新内容</Button>} />}
      {state.note ? <Markdown text={state.note} /> : <span className="muted-note">还没有题目笔记。</span>}
      {editing && <NoteWriterModal kind="problem" subject={state.problem.title} value={draft}
        onChange={setDraft} saving={saving} maxLength={20000}
        onClose={() => { if (!saving) confirmDiscard(() => { setDraft(state.note); setEditing(false); }); }}
        onSave={() => void update({ note: draft, noteRevision: state.noteRevision })} />}
      <span style={{ color: 'var(--text-3)', fontSize: 12 }}>笔记随本地数据库备份。收藏、目标题单和复习排期分别保存；加入目标不会自动创建有日期的计划任务。</span>
    </Space>}
  </Drawer>;
}
