import { useEffect, useRef, useState } from 'react'
import { Alert, App, Button, Card, Form, Input, Modal, Popconfirm, Radio, Space, Spin, Switch, Typography } from 'antd'
import { ArrowDownOutlined, ArrowUpOutlined, FolderOpenOutlined, UploadOutlined } from '@ant-design/icons'
import type { AiCustomPrompt } from '../../../shared/src/index.ts'
import { AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS } from '../../../shared/src/index.ts'
import { extractDocumentText, get, post } from '../api'
import {
  decodeSkillText,
  estimatePromptTokens,
  groupSkillPackageFiles,
  isSkillArchive,
  isSkillFileSupported,
  mergeSkillPromptImports,
  readSkillZip,
  skillFileExtension,
  skillFileSizeLimit,
  skillFileToPrompt,
  skillPackageToPrompt,
  SKILL_ARCHIVE_MAX_FILES,
  SKILL_PROMPT_MAX_CHARS,
  SKILL_UPLOAD_ACCEPT,
  type SkillPackageFile,
  type SkillPromptImportPreview,
} from '../aiSkillFiles'

const DOC_EXTRACT_EXTENSIONS = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.epub', '.html', '.htm', '.csv', '.json', '.xml'])

interface PendingImport {
  prompts: AiCustomPrompt[]
  warnings: string[]
}

function activePromptChars(prompts: AiCustomPrompt[]): number {
  return prompts.reduce((total, prompt) => total + (prompt.enabled === false ? 0 : prompt.content.length), 0)
}

function normalizePrompts(prompts: AiCustomPrompt[]): AiCustomPrompt[] {
  return prompts.map((prompt) => ({ ...prompt, enabled: prompt.enabled !== false }))
}

export default function AiCustomPromptsCard() {
  const { message } = App.useApp()
  const [prompts, setPrompts] = useState<AiCustomPrompt[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [editing, setEditing] = useState<number | null>(null)
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null)
  const [duplicateMode, setDuplicateMode] = useState<'skip' | 'replace'>('skip')
  const [form] = Form.useForm<AiCustomPrompt>()
  const fileInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)

  const load = () => {
    void get<AiCustomPrompt[]>('/api/settings/ai/custom-prompts').then((value) => {
      setPrompts(normalizePrompts(value))
      setLoaded(true)
    }).catch((e: Error) => message.error(e.message))
  }
  useEffect(load, [message])

  const save = async (next: AiCustomPrompt[]) => {
    const activeChars = activePromptChars(next)
    if (activeChars > AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS) {
      message.error(`已启用提示词共 ${activeChars.toLocaleString()} 字，超过 ${AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS.toLocaleString()} 字上限。请关闭部分条目或精简内容。`)
      return false
    }
    setBusy(true)
    try {
      setPrompts(normalizePrompts(await post<AiCustomPrompt[]>('/api/settings/ai/custom-prompts', { prompts: next })))
      message.success('自定义提示词已保存，下次发送消息时生效')
      return true
    } catch (e) {
      message.error((e as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }

  const readOneFile = async (file: File, path = file.name): Promise<string> => {
    const extension = skillFileExtension(path)
    if (file.size > skillFileSizeLimit(path)) {
      throw new Error(`超过 ${Math.round(skillFileSizeLimit(path) / 1024 / 1024)} MiB 上限`)
    }
    if (DOC_EXTRACT_EXTENSIONS.has(extension)) {
      const source = path === file.name ? file : new File([await file.arrayBuffer()], path.split('/').at(-1) || file.name)
      return (await extractDocumentText(source)).text
    }
    const decoded = decodeSkillText(new Uint8Array(await file.arrayBuffer()))
    if (decoded.warning) message.warning(`「${path}」${decoded.warning}`)
    return decoded.text
  }

  const packageFilesToPrompt = async (title: string, files: SkillPackageFile[]): Promise<AiCustomPrompt> => {
    if (files.length > SKILL_ARCHIVE_MAX_FILES) throw new Error(`文件数量超过 ${SKILL_ARCHIVE_MAX_FILES} 个上限`)
    const usable = files.filter((file) => isSkillFileSupported(file.path))
    if (usable.length === 0) throw new Error('文件夹内没有支持的 Skill 文件')
    const totalBytes = usable.reduce((total, file) => total + file.bytes.byteLength, 0)
    if (totalBytes > 20 * 1024 * 1024) throw new Error('Skill 文件夹总大小超过 20 MiB 上限')
    const extracted: Array<{ path: string; text: string }> = []
    for (const file of usable) {
      if (file.bytes.byteLength > skillFileSizeLimit(file.path)) throw new Error(`「${file.path}」超过单文件大小上限`)
      const extension = skillFileExtension(file.path)
      let text: string
      if (DOC_EXTRACT_EXTENSIONS.has(extension)) {
        const source = new File([file.bytes.slice().buffer as ArrayBuffer], file.path.split('/').at(-1) || 'document')
        text = (await extractDocumentText(source)).text
      } else {
        const decoded = decodeSkillText(file.bytes)
        text = decoded.text
        if (decoded.warning) message.warning(`「${file.path}」${decoded.warning}`)
      }
      extracted.push({ path: file.path, text })
    }
    return skillPackageToPrompt(title, extracted)
  }

  const prepareImport = async (files: FileList | null, fromFolder = false) => {
    if (!files?.length) return
    setUploading(true)
    const incoming: AiCustomPrompt[] = []
    const warnings: string[] = []
    try {
      const selected = Array.from(files)
      const folderFiles = selected.filter((file) => Boolean((file as File & { webkitRelativePath?: string }).webkitRelativePath))
      const looseFiles = selected.filter((file) => !folderFiles.includes(file))

      if (folderFiles.length > 0 || fromFolder) {
        const packed: SkillPackageFile[] = []
        for (const file of folderFiles) {
          const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
          if (!isSkillFileSupported(path)) {
            warnings.push(`已跳过不支持的文件「${path}」`)
            continue
          }
          if (file.size > skillFileSizeLimit(path)) {
            warnings.push(`「${path}」超过单文件大小上限，已跳过`)
            continue
          }
          if (packed.length >= SKILL_ARCHIVE_MAX_FILES || packed.reduce((total, entry) => total + entry.bytes.byteLength, 0) + file.size > 20 * 1024 * 1024) {
            throw new Error('文件夹超过 80 个文件或 20 MiB 总大小上限')
          }
          packed.push({ path, bytes: new Uint8Array(await file.arrayBuffer()) })
        }
        if (packed.length > 0) {
          const groups = groupSkillPackageFiles(packed, folderFiles[0]?.name.replace(/\.[^.]+$/, '') || 'Skill 文件夹')
          for (const group of groups) {
            try {
              incoming.push(await packageFilesToPrompt(group.title, group.files))
            } catch (error) {
              warnings.push(`「${group.title}」导入失败：${error instanceof Error ? error.message : String(error)}`)
            }
          }
        }
      }

      for (const file of looseFiles) {
        try {
          if (isSkillArchive(file.name)) {
            const archiveEntries = await readSkillZip(file)
            for (const group of groupSkillPackageFiles(archiveEntries, file.name.replace(/\.zip$/i, ''))) {
              incoming.push(await packageFilesToPrompt(group.title, group.files))
            }
          } else if (isSkillFileSupported(file.name)) {
            const text = await readOneFile(file)
            if (text.length > SKILL_PROMPT_MAX_CHARS) warnings.push(`「${file.name}」超过 ${SKILL_PROMPT_MAX_CHARS.toLocaleString()} 字，将在保存时截断`)
            incoming.push(skillFileToPrompt(file.name, text))
          } else {
            warnings.push(`已跳过不支持的文件「${file.name}」`)
          }
        } catch (error) {
          warnings.push(`「${file.name}」导入失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      if (incoming.length === 0) {
        if (warnings.length) message.warning(warnings.slice(0, 3).join('；'))
        else message.info('没有找到可导入的 Skill 文件')
        return
      }
      setDuplicateMode('skip')
      setPendingImport({ prompts: incoming, warnings })
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error))
    } finally {
      setUploading(false)
      if (fileInput.current) fileInput.current.value = ''
      if (folderInput.current) folderInput.current.value = ''
    }
  }

  const applyImport = async () => {
    if (!pendingImport) return
    const preview = mergeSkillPromptImports(prompts, pendingImport.prompts, duplicateMode)
    if (preview.resultingChars > AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS) {
      message.error(`导入后启用内容为 ${preview.resultingChars.toLocaleString()} 字，超过总量上限。请先关闭部分已有提示词。`)
      return
    }
    if (await save(preview.prompts)) setPendingImport(null)
  }

  const promptPreview: SkillPromptImportPreview | null = pendingImport
    ? mergeSkillPromptImports(prompts, pendingImport.prompts, duplicateMode)
    : null
  const currentChars = activePromptChars(prompts)
  const currentTokens = estimatePromptTokens(prompts.filter((prompt) => prompt.enabled !== false).map((prompt) => prompt.content).join('\n'))

  return <Card title="追加 AI 提示词" size="small" style={{ marginTop: 16 }}>
    <p className="muted-note">每次 AI 辅导时，已启用的提示词按列表顺序合并后发送给当前配置的模型服务。上传内容保存在本地设置中，但会随 AI 请求发送。</p>
    <Space direction="vertical" size={8} style={{ width: '100%', marginBottom: 12 }}>
      <input ref={fileInput} type="file" multiple accept={SKILL_UPLOAD_ACCEPT} style={{ display: 'none' }}
        onChange={(event) => { void prepareImport(event.currentTarget.files) }} />
      <input ref={folderInput} type="file" multiple accept={SKILL_UPLOAD_ACCEPT} style={{ display: 'none' }}
        onChange={(event) => { void prepareImport(event.currentTarget.files, true) }} />
      <Space wrap>
        <Button icon={<UploadOutlined />} loading={uploading} disabled={busy || uploading || !loaded}
          onClick={() => fileInput.current?.click()}>上传文件 / ZIP</Button>
        <Button icon={<FolderOpenOutlined />} loading={uploading} disabled={busy || uploading || !loaded}
          onClick={() => { folderInput.current?.setAttribute('webkitdirectory', ''); folderInput.current?.click() }}>导入 Skill 文件夹</Button>
        <Button disabled={busy || prompts.length >= 50} onClick={() => { form.resetFields(); form.setFieldsValue({ enabled: true }); setEditing(prompts.length) }}>添加提示词</Button>
      </Space>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        文件夹或 ZIP 会按 SKILL.md 归组并保留相对路径，最多 80 个文件、解压后 20 MiB。支持 Markdown、TXT、常见代码/配置、PDF、DOCX、XLSX、PPTX、EPUB。单条最多 20,000 字。
      </Typography.Text>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        当前启用 {currentChars.toLocaleString()} / {AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS.toLocaleString()} 字，约 {currentTokens.toLocaleString()} tokens。估算仅供参考；关闭的提示词不会发送。
      </Typography.Text>
    </Space>
    {!loaded ? <Space><Spin /><Button onClick={load}>重新加载</Button></Space> : <Space direction="vertical" style={{ width: '100%' }}>
      {prompts.map((prompt, index) => <div key={`${prompt.title}-${index}`} style={{ borderBottom: '1px solid var(--border-color, #d9d9d9)', padding: '8px 0 12px' }}>
        <Space wrap style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
          <Space wrap><Switch size="small" checked={prompt.enabled !== false} disabled={busy} aria-label={`启用${prompt.title}`}
            onChange={(enabled) => { const next = [...prompts]; next[index] = { ...prompt, enabled }; void save(next) }} />
            <strong style={{ overflowWrap: 'anywhere' }}>{prompt.title}</strong>
            <Typography.Text type="secondary">{prompt.content.length.toLocaleString()} 字</Typography.Text>
          </Space>
          <Space>
            <Button size="small" icon={<ArrowUpOutlined />} aria-label="上移" disabled={busy || index === 0}
              onClick={() => { const next = [...prompts]; [next[index - 1], next[index]] = [next[index]!, next[index - 1]!]; void save(next) }} />
            <Button size="small" icon={<ArrowDownOutlined />} aria-label="下移" disabled={busy || index === prompts.length - 1}
              onClick={() => { const next = [...prompts]; [next[index + 1], next[index]] = [next[index]!, next[index + 1]!]; void save(next) }} />
            <Button size="small" disabled={busy} onClick={() => { form.setFieldsValue(prompt); setEditing(index) }}>编辑</Button>
            <Popconfirm title="删除这条提示词？" onConfirm={() => save(prompts.filter((_, i) => i !== index))}>
              <Button size="small" danger disabled={busy}>删除</Button>
            </Popconfirm>
          </Space>
        </Space>
        <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 160, overflowY: 'auto', opacity: prompt.enabled === false ? 0.55 : 1 }}>{prompt.content}</div>
      </div>)}
    </Space>}
    <Modal title={editing === prompts.length ? '添加提示词' : '编辑提示词'} open={editing !== null} confirmLoading={busy}
      onCancel={() => { if (!busy) setEditing(null) }} onOk={async () => {
        const value = await form.validateFields().catch(() => null)
        if (!value || editing === null) return
        const next = [...prompts]
        next[editing] = { ...value, enabled: value.enabled !== false }
        if (await save(next)) setEditing(null)
      }}>
      <Form form={form} layout="vertical" initialValues={{ enabled: true }}>
        <Form.Item name="title" label="标题" rules={[{ required: true, whitespace: true, max: 100 }]}><Input maxLength={100} /></Form.Item>
        <Form.Item name="content" label="提示词内容" rules={[{ required: true, whitespace: true, max: 20000 }]}><Input.TextArea rows={8} maxLength={20000} showCount /></Form.Item>
        <Form.Item name="enabled" label="启用此提示词" valuePropName="checked"><Switch /></Form.Item>
      </Form>
    </Modal>
    <Modal title="确认导入 Skill 内容" open={pendingImport !== null} confirmLoading={busy}
      okButtonProps={{ disabled: Boolean(promptPreview && promptPreview.resultingChars > AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS) }}
      onCancel={() => { if (!busy) setPendingImport(null) }} onOk={() => { void applyImport() }}>
      {pendingImport && promptPreview && <Space direction="vertical" style={{ width: '100%' }}>
        <Typography.Text>新增 {promptPreview.added} 条，更新 {promptPreview.replaced} 条，跳过 {promptPreview.skipped} 条。</Typography.Text>
        <Typography.Text>导入后启用内容 {promptPreview.resultingChars.toLocaleString()} / {AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS.toLocaleString()} 字。</Typography.Text>
        <Radio.Group value={duplicateMode} onChange={(event) => setDuplicateMode(event.target.value)}>
          <Radio value="skip">同名条目跳过</Radio><Radio value="replace">同名条目更新</Radio>
        </Radio.Group>
        {pendingImport.warnings.length > 0 && <Alert type="warning" showIcon message="部分文件未导入" description={pendingImport.warnings.slice(0, 8).join('\n')} />}
        <div style={{ maxHeight: 220, overflowY: 'auto' }}>
          {pendingImport.prompts.map((prompt, index) => <div key={`${prompt.title}-${index}`} style={{ padding: '6px 0', borderBottom: '1px solid var(--border-color, #d9d9d9)' }}>
            <strong>{prompt.title}</strong><Typography.Text type="secondary"> · {prompt.content.length.toLocaleString()} 字</Typography.Text>
            <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 72, overflowY: 'auto' }}>{prompt.content.slice(0, 500)}{prompt.content.length > 500 ? '…' : ''}</div>
          </div>)}
        </div>
      </Space>}
    </Modal>
  </Card>
}
