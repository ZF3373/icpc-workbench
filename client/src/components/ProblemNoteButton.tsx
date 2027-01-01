/**
 * 题目 / 比赛 独立笔记的编辑入口（issue #71）。
 *
 * 与「复习笔记」的区别在于**归属**：复习笔记挂在复习条目上，移出队列就跟着没了；
 * 这里的笔记挂在题目身份 / 比赛 key 上（后端 /api/notes），与复习队列彻底解耦。
 *
 * 组件形态：一个图标按钮（默认「笔记」），点击读库 → 空则直接开写、有内容则先给
 * 查看卡片（与复习库同一套阅读/写作外壳，见 NoteCardModal / NoteWriterModal）。
 * 有笔记时按钮带一个小圆点，一眼能看出这题/这场记过东西。
 */
import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Button, Tooltip } from 'antd'
import { ReadOutlined } from '@ant-design/icons'
import { get, put } from '../api'
import type { NoteKind } from '../noteView'

// 查看卡片与写作弹窗分别带 Markdown 渲染和 CodeMirror：只在用户点开时加载，
// 不随题目列表 / 首页历史一起进入首屏 bundle。
const NoteCardModal = lazy(() => import('./NoteCardModal'))
const NoteWriterModal = lazy(() => import('./NoteWriterModal'))

/** GET/PUT /api/notes/* 的响应（服务端 routes/notes.ts） */
interface NoteResponse {
  identity: string;
  text: string;
  hasNote: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  revision?: number;
}

export interface NoteTargetProps {
  /** 题目笔记传 platform+problemKey；比赛笔记传 contestKey */
  target: { platform: string; problemKey: string } | { contestKey: string };
  /** 卡片标题里的归属说明：`[1919C] Two Binary Strings` / `CF Round 900` */
  subject?: string;
  /** 依附展示：icon = 只显示图标按钮（行内操作列），text = 显示「笔记」文字按钮 */
  variant?: 'icon' | 'text';
  /** 保存成功后回调（列表据此刷新摘要角标） */
  onSaved?: (hasNote: boolean) => void;
  /** 列表批量摘要预取的结果；undefined = 未预取，由按钮按需拉取（兼容旧服务端） */
  initialHasNote?: boolean;
}

const isProblemTarget = (t: NoteTargetProps['target']): t is { platform: string; problemKey: string } =>
  (t as { platform?: string }).platform !== undefined;

function notePath(target: NoteTargetProps['target']): string {
  if (isProblemTarget(target)) {
    return `/api/notes/problem/${encodeURIComponent(target.platform)}/${encodeURIComponent(target.problemKey)}`;
  }
  return `/api/notes/contest/${encodeURIComponent(target.contestKey)}`;
}

export default function ProblemNoteButton({ target, subject, variant = 'icon', onSaved, initialHasNote }: NoteTargetProps) {
  const { message } = AntdApp.useApp()
  const [text, setText] = useState('');
  const [revision, setRevision] = useState<number>();
  /** 本行读/写后的最新状态；undefined = 尚未读过，沿用批量摘要的 initialHasNote */
  const [localHasNote, setLocalHasNote] = useState<boolean>();
  const [viewing, setViewing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false)

  const path = notePath(target);
  const kind: NoteKind = isProblemTarget(target) ? 'problem' : 'contest'

  // 切换题目时清掉上一行的全文/状态，避免组件实例复用后角标串到另一道题。
  useEffect(() => {
    setText('');
    setRevision(undefined);
    setLocalHasNote(undefined);
  }, [path]);

  // 列表已批量取回摘要（initialHasNote 已定义）时不再逐行拉全文；
  // 只有旧服务端 / 摘要请求失败导致 undefined 时，才回退到原来的单条摘要读取。
  useEffect(() => {
    if (initialHasNote !== undefined) return;
    let alive = true;
    get<NoteResponse>(path)
      .then((r) => {
        if (!alive) return;
        setText(r.text ?? '');
        setRevision(r.revision);
        setLocalHasNote(r.hasNote ?? (r.text ?? '').trim() !== '');
      })
      .catch(() => {
        // 读失败按「没有笔记」处理：入口仍可点，写入时才会报错
        if (alive) setLocalHasNote(false);
      });
    return () => { alive = false; };
  }, [path, initialHasNote]);

  const open = useCallback(async () => {
    try {
      const latest = await get<NoteResponse>(path);
      setText(latest.text ?? '');
      setRevision(latest.revision);
      setLocalHasNote(latest.hasNote ?? (latest.text ?? '').trim() !== '');
      if (latest.hasNote) setViewing(true);
      else { setDraft(''); setEditing(true); }
    } catch (cause) {
      message.error((cause as Error).message);
    }
  }, [message, path]);

  const save = async () => {
    setSaving(true);
    try {
      const r = await put<NoteResponse>(path, { text: draft, revision });
      setText(r.text ?? '');
      setRevision(r.revision);
      setLocalHasNote(r.hasNote ?? (r.text ?? '').trim() !== '');
      setEditing(false);
      message.success(r.hasNote ? '笔记已保存' : '笔记已清空');
      onSaved?.(r.hasNote ?? (r.text ?? '').trim() !== '');
    } catch (e) {
      message.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const hasNote = localHasNote ?? initialHasNote ?? false;
  const loaded = localHasNote !== undefined || initialHasNote !== undefined;
  const label = kind === 'problem' ? '题目笔记' : '比赛笔记';

  return (
    <>
      <Tooltip title={!loaded ? label : hasNote ? `查看/编辑${label}` : `添加${label}（Markdown，与复习队列无关）`}>
        <Button
          size="small"
          type="text"
          className={loaded && hasNote ? 'note-dot-btn is-written' : 'note-dot-btn'}
          icon={<ReadOutlined />}
          aria-label={hasNote ? `查看${label}` : `添加${label}`}
          onClick={open}
        >
          {variant === 'text' ? '笔记' : null}
        </Button>
      </Tooltip>

      {viewing && (
        <Suspense fallback={null}>
          <NoteCardModal
            kind={kind}
            subject={subject ?? null}
            text={text}
            onEdit={() => {
              setViewing(false);
              setDraft(text);
              setEditing(true);
            }}
            onClose={() => setViewing(false)}
          />
        </Suspense>
      )}

      {editing && (
        <Suspense fallback={null}>
          <NoteWriterModal
            kind={kind}
            subject={subject ?? null}
            value={draft}
            onChange={setDraft}
            saving={saving}
            onSave={() => void save()}
            onClose={() => setEditing(false)}
            maxLength={20000}
            placeholder={
              kind === 'problem'
                ? '从题面发现的关键性质、最初的卡点、纠偏过程、下次先看什么……（Markdown，可直接粘贴 / 拖入截图）'
                : '选题与换题的判断、赛场策略、赛后复盘结论……（Markdown）'
            }
          />
        </Suspense>
      )}
    </>
  );
}
