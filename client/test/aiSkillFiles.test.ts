import assert from 'node:assert/strict'
import { test } from 'node:test'
import JSZip from 'jszip'
import {
  decodeSkillText,
  estimatePromptTokens,
  groupSkillPackageFiles,
  isSkillArchive,
  isSkillFileSupported,
  mergeSkillPromptImports,
  normalizeSkillPath,
  readSkillZip,
  skillFileSizeLimit,
  skillFileToPrompt,
  skillPackageToPrompt,
  SKILL_ARCHIVE_MAX_FILES,
  SKILL_ARCHIVE_MAX_UNPACKED_BYTES,
  SKILL_DOCUMENT_FILE_MAX_BYTES,
  SKILL_PDF_FILE_MAX_BYTES,
  SKILL_PROMPT_MAX_CHARS,
  SKILL_TEXT_FILE_MAX_BYTES,
} from '../src/aiSkillFiles.ts'

test('skill upload accepts common instructions, source, config and document formats case-insensitively', () => {
  for (const name of ['SKILL.md', 'guide.txt', 'rules.yaml', 'config.toml', 'helper.py', 'tool.ts', 'book.mdx', 'main.cxx', 'manual.pdf', 'guide.docx', 'data.xlsx', 'slides.pptx', 'book.epub']) {
    assert.equal(isSkillFileSupported(name), true, name)
  }
  for (const name of ['image.png', 'program.exe', 'no-extension']) assert.equal(isSkillFileSupported(name), false, name)
  assert.equal(isSkillArchive('skill.ZIP'), true)
  assert.equal(isSkillFileSupported('skill.zip'), false)
})

test('skill file size caps match plain text, PDF, and Office document extractors', () => {
  assert.equal(skillFileSizeLimit('SKILL.md'), SKILL_TEXT_FILE_MAX_BYTES)
  assert.equal(skillFileSizeLimit('guide.pdf'), SKILL_PDF_FILE_MAX_BYTES)
  assert.equal(skillFileSizeLimit('guide.docx'), SKILL_DOCUMENT_FILE_MAX_BYTES)
})

test('skill file becomes a titled prompt and oversized text is truncated to server limit', () => {
  assert.deepEqual(skillFileToPrompt('SKILL.md', '  instructions  '), { title: 'SKILL.md', content: 'instructions', enabled: true })
  const prompt = skillFileToPrompt('large.md', 'x'.repeat(SKILL_PROMPT_MAX_CHARS + 500))
  assert.equal(prompt.content.length, SKILL_PROMPT_MAX_CHARS)
  assert.match(prompt.content, /原文 20500 字符/)
})

test('skill file rejects empty or binary-like extracted text', () => {
  assert.throws(() => skillFileToPrompt('empty.md', ' \n '), /没有提取到可用文本/)
  assert.throws(() => skillFileToPrompt('binary.md', '\0\0\0'), /没有提取到可用文本/)
})

test('skill file title respects the custom-prompt title length limit', () => {
  const prompt = skillFileToPrompt('a'.repeat(120) + '.md', 'useful instructions')
  assert.equal(prompt.title.length, 100)
})

test('text decoder strips BOM and reports malformed UTF-8', () => {
  assert.deepEqual(decodeSkillText(new TextEncoder().encode('\uFEFF# Skill')), { text: '# Skill' })
  const invalid = decodeSkillText(new Uint8Array([0xff, 0xfe, 0x41]))
  assert.match(invalid.text, /A/)
  assert.match(invalid.warning ?? '', /UTF-8/)
})

test('skill package groups each SKILL.md root and preserves relative references', () => {
  const text = (value: string) => new TextEncoder().encode(value)
  const groups = groupSkillPackageFiles([
    { path: 'packs/a/SKILL.md', bytes: text('instructions') },
    { path: 'packs/a/references/style.md', bytes: text('style') },
    { path: 'packs/b/SKILL.md', bytes: text('other') },
  ], 'fallback')
  assert.deepEqual(groups.map((group) => [group.title, group.files.map((file) => file.path)]), [
    ['a', ['SKILL.md', 'references/style.md']],
    ['b', ['SKILL.md']],
  ])
  const prompt = skillPackageToPrompt(groups[0]!.title, [
    { path: 'references/style.md', text: 'style' },
    { path: 'SKILL.md', text: 'instructions' },
  ])
  assert.match(prompt.content, /文件：SKILL\.md[\s\S]*文件：references\/style\.md/)
})

test('ZIP import preserves package paths and rejects unsafe paths', async () => {
  const zip = new JSZip()
  zip.file('demo/SKILL.md', '# Instructions')
  zip.file('demo/references/rules.md', 'Keep the references together')
  const bytes = await zip.generateAsync({ type: 'uint8array' })
  const file = new File([bytes.slice().buffer as ArrayBuffer], 'demo.zip')
  const entries = await readSkillZip(file)
  const groups = groupSkillPackageFiles(entries, 'demo')
  assert.equal(groups.length, 1)
  assert.deepEqual(groups[0]!.files.map((entry) => entry.path), ['SKILL.md', 'references/rules.md'])
  assert.throws(() => normalizeSkillPath('../secret.md'), /不安全路径/)
  assert.throws(() => normalizeSkillPath('C:\\secret.md'), /不安全路径/)
})

test('duplicate import can skip or replace same-name entries and reports the resulting budget', () => {
  const existing = [{ title: 'Rules', content: 'old', enabled: true }, { title: 'Off', content: 'not sent', enabled: false }]
  const incoming = [{ title: 'Rules', content: 'new', enabled: true }, { title: 'Extra', content: 'new item' }]
  const skipped = mergeSkillPromptImports(existing, incoming, 'skip')
  assert.equal(skipped.added, 1)
  assert.equal(skipped.skipped, 1)
  assert.equal(skipped.prompts.length, 3)
  assert.equal(skipped.resultingChars, 'old'.length + 'new item'.length)
  const replaced = mergeSkillPromptImports(existing, incoming, 'replace')
  assert.equal(replaced.replaced, 1)
  assert.equal(replaced.prompts[0]!.content, 'new')
  assert.equal(replaced.resultingChars, 'new'.length + 'new item'.length)
})

test('import preview skips entries that would exceed the active prompt budget', () => {
  const existing = [{ title: 'Base', content: 'x'.repeat(30000), enabled: true }]
  const incoming = [
    { title: 'First', content: 'a'.repeat(10000) },
    { title: 'Second', content: 'b'.repeat(1) },
  ]
  const preview = mergeSkillPromptImports(existing, incoming, 'skip')
  assert.equal(preview.added, 1)
  assert.equal(preview.skipped, 1)
  assert.equal(preview.resultingChars, 40000)
})

test('package limits remain finite and token estimate is nonzero for CJK and source text', () => {
  assert.equal(SKILL_ARCHIVE_MAX_FILES, 80)
  assert.equal(SKILL_ARCHIVE_MAX_UNPACKED_BYTES, 20 * 1024 * 1024)
  assert.ok(estimatePromptTokens('算法 instruction') > 0)
})
