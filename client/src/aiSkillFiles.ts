import JSZip from 'jszip'
import { AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS, type AiCustomPrompt } from '../../shared/src/index.ts'

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.skill', '.prompt', '.rst', '.adoc', '.tex',
  '.json', '.yaml', '.yml', '.toml', '.xml', '.csv', '.tsv', '.ini', '.cfg', '.conf',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.pyi', '.sh', '.bash', '.zsh',
  '.ps1', '.bat', '.cmd', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hxx', '.java',
  '.go', '.rs', '.rb', '.php', '.sql', '.html', '.htm', '.css', '.scss', '.vue', '.svelte',
  '.ipynb', '.kt', '.cs', '.scala', '.lua', '.r', '.swift', '.dart',
])
const DOCUMENT_EXTENSIONS = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.epub'])
const ARCHIVE_EXTENSIONS = new Set(['.zip'])
export const SKILL_TEXT_FILE_MAX_BYTES = 1024 * 1024
export const SKILL_DOCUMENT_FILE_MAX_BYTES = 20 * 1024 * 1024
export const SKILL_PDF_FILE_MAX_BYTES = 10 * 1024 * 1024
export const SKILL_ARCHIVE_FILE_MAX_BYTES = 10 * 1024 * 1024
export const SKILL_ARCHIVE_MAX_FILES = 80
export const SKILL_ARCHIVE_MAX_UNPACKED_BYTES = 20 * 1024 * 1024
export const SKILL_PROMPT_MAX_CHARS = 20_000
export const SKILL_UPLOAD_ACCEPT = [...TEXT_EXTENSIONS, ...DOCUMENT_EXTENSIONS, ...ARCHIVE_EXTENSIONS].join(',')

export interface SkillPackageFile {
  path: string
  bytes: Uint8Array
}

export interface SkillPackageGroup {
  title: string
  files: SkillPackageFile[]
}

export interface SkillPromptImportPreview {
  prompts: AiCustomPrompt[]
  added: number
  replaced: number
  skipped: number
  resultingChars: number
}

export function skillFileExtension(filename: string): string {
  const lower = filename.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 ? lower.slice(dot) : ''
}

export function isSkillFileSupported(filename: string): boolean {
  const extension = skillFileExtension(filename)
  return TEXT_EXTENSIONS.has(extension) || DOCUMENT_EXTENSIONS.has(extension)
}

export function isSkillArchive(filename: string): boolean {
  return ARCHIVE_EXTENSIONS.has(skillFileExtension(filename))
}

export function skillFileSizeLimit(filename: string): number {
  const extension = skillFileExtension(filename)
  if (extension === '.pdf') return SKILL_PDF_FILE_MAX_BYTES
  if (DOCUMENT_EXTENSIONS.has(extension)) return SKILL_DOCUMENT_FILE_MAX_BYTES
  if (ARCHIVE_EXTENSIONS.has(extension)) return SKILL_ARCHIVE_FILE_MAX_BYTES
  return SKILL_TEXT_FILE_MAX_BYTES
}

export function decodeSkillText(bytes: Uint8Array): { text: string; warning?: string } {
  const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '').split('\u0000').join('').trim()
  if (!text) throw new Error('没有提取到可用文本')
  return text.includes('\uFFFD')
    ? { text, warning: '检测到无效 UTF-8 字节，部分字符可能显示异常' }
    : { text }
}

export function normalizeSkillPath(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Skill 包含不安全路径：${path}`)
  }
  const segments = normalized.split('/')
  if (segments.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`Skill 包含不安全路径：${path}`)
  }
  return segments.join('/')
}

export function groupSkillPackageFiles(files: SkillPackageFile[], fallbackTitle: string): SkillPackageGroup[] {
  const safeFiles = files.map((file) => ({ ...file, path: normalizeSkillPath(file.path) }))
  const skillRoots = safeFiles
    .filter((file) => file.path.split('/').at(-1)?.toLowerCase() === 'skill.md')
    .map((file) => file.path.split('/').slice(0, -1).join('/'))
  const roots = [...new Set(skillRoots)]
  if (roots.length === 0) return [{ title: fallbackTitle, files: safeFiles }]

  return roots.map((root) => {
    const prefix = root ? `${root}/` : ''
    const grouped = safeFiles
      .filter((file) => (root ? file.path.startsWith(prefix) : !file.path.includes('/')))
      .map((file) => ({ ...file, path: root ? file.path.slice(prefix.length) : file.path }))
      .sort((left, right) => {
        if (left.path.toLowerCase() === 'skill.md') return -1
        if (right.path.toLowerCase() === 'skill.md') return 1
        return left.path.localeCompare(right.path)
      })
    const title = root.split('/').at(-1) || fallbackTitle
    return { title: title.slice(0, 100), files: grouped }
  }).filter((group) => group.files.length > 0)
}

export async function readSkillZip(file: File): Promise<SkillPackageFile[]> {
  if (file.size > SKILL_ARCHIVE_FILE_MAX_BYTES) throw new Error('ZIP 文件超过 10 MiB 上限')
  const zip = await JSZip.loadAsync(file, { checkCRC32: true })
  const entries = Object.values(zip.files).filter((entry) => !entry.dir)
  if (entries.length > SKILL_ARCHIVE_MAX_FILES) throw new Error(`ZIP 文件数量超过 ${SKILL_ARCHIVE_MAX_FILES} 个上限`)

  let unpackedBytes = 0
  for (const entry of entries) {
    normalizeSkillPath(entry.unsafeOriginalName || entry.name)
    const size = (entry as typeof entry & { _data?: { uncompressedSize?: number } })._data?.uncompressedSize
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
      throw new Error(`无法校验 ZIP 内文件大小：${entry.name}`)
    }
    unpackedBytes += size
    if (unpackedBytes > SKILL_ARCHIVE_MAX_UNPACKED_BYTES) {
      throw new Error('ZIP 解压后总大小超过 20 MiB 上限')
    }
    if (isSkillFileSupported(entry.name) && size > skillFileSizeLimit(entry.name)) {
      throw new Error(`ZIP 内「${entry.name}」超过单文件大小上限`)
    }
  }

  const result: SkillPackageFile[] = []
  for (const entry of entries) {
    if (!isSkillFileSupported(entry.name)) continue
    result.push({ path: normalizeSkillPath(entry.unsafeOriginalName || entry.name), bytes: await entry.async('uint8array') })
  }
  if (result.length === 0) throw new Error('ZIP 中没有可导入的 Skill 文本或文档文件')
  return result
}

export function skillPackageToPrompt(title: string, files: Array<{ path: string; text: string }>): AiCustomPrompt {
  const sorted = [...files].sort((left, right) => {
    if (left.path.toLowerCase() === 'skill.md') return -1
    if (right.path.toLowerCase() === 'skill.md') return 1
    return left.path.localeCompare(right.path)
  })
  const content = sorted.map(({ path, text }) => `## 文件：${path}\n\n${text.trim()}`).join('\n\n')
  if (!content.trim()) throw new Error('没有提取到可用文本')
  return skillFileToPrompt(title, content)
}

export function skillFileToPrompt(filename: string, extractedText: string): AiCustomPrompt {
  const body = extractedText.split('\u0000').join('').trim()
  if (!body) throw new Error('没有提取到可用文本')
  const title = filename.trim().slice(0, 100) || 'Skill 文件'
  if (body.length <= SKILL_PROMPT_MAX_CHARS) return { title, content: body, enabled: true }
  const suffix = `\n\n[…文件内容已截断，原文 ${body.length} 字符]`
  return { title, content: body.slice(0, SKILL_PROMPT_MAX_CHARS - suffix.length) + suffix, enabled: true }
}

export function estimatePromptTokens(text: string): number {
  let estimate = 0
  for (const char of text) {
    estimate += /[\u3400-\u9fff\uff00-\uffef]/.test(char) ? 1.4 : 0.28
  }
  return Math.ceil(estimate)
}

export function mergeSkillPromptImports(
  existing: AiCustomPrompt[],
  incoming: AiCustomPrompt[],
  duplicateMode: 'skip' | 'replace',
): SkillPromptImportPreview {
  const prompts = existing.map((prompt) => ({ ...prompt, enabled: prompt.enabled !== false }))
  let added = 0
  let replaced = 0
  let skipped = 0
  let activeChars = prompts.reduce((total, prompt) => total + (prompt.enabled === false ? 0 : prompt.content.length), 0)

  for (const prompt of incoming) {
    const exact = prompts.findIndex((current) => current.content.trim() === prompt.content.trim())
    if (exact >= 0) {
      skipped++
      continue
    }
    const sameTitle = prompts.findIndex((current) => current.title.trim().toLocaleLowerCase() === prompt.title.trim().toLocaleLowerCase())
    if (sameTitle >= 0 && duplicateMode === 'skip') {
      skipped++
      continue
    }
    if (sameTitle >= 0) {
      const current = prompts[sameTitle]!
      const nextChars = activeChars - (current.enabled === false ? 0 : current.content.length) + prompt.content.length
      if (nextChars > AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS) {
        skipped++
        continue
      }
      prompts[sameTitle] = { ...prompt, enabled: true }
      activeChars = nextChars
      replaced++
      continue
    }
    if (prompts.length >= 50) {
      skipped++
      continue
    }
    if (activeChars + prompt.content.length > AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS) {
      skipped++
      continue
    }
    prompts.push({ ...prompt, enabled: true })
    activeChars += prompt.content.length
    added++
  }
  return {
    prompts,
    added,
    replaced,
    skipped,
    resultingChars: prompts.filter((prompt) => prompt.enabled !== false).reduce((total, prompt) => total + prompt.content.length, 0),
  }
}
