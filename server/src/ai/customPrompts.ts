import type { Db } from '../db/index.ts';
import { AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS, type AiCustomPrompt } from '../../../shared/src/index.ts';

export const CUSTOM_PROMPTS_KEY = 'ai.customPrompts';

export function readCustomPrompts(db: Db): AiCustomPrompt[] {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(CUSTOM_PROMPTS_KEY) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as AiCustomPrompt[] : [];
}

export function appendCustomPrompts(system: string, prompts: AiCustomPrompt[]): string {
  const active = prompts.filter((prompt) => prompt.enabled !== false);
  if (!active.length) return system;
  let remaining = AI_CUSTOM_PROMPTS_MAX_TOTAL_CHARS;
  const sections: string[] = [];
  let truncated = false;
  for (const prompt of active) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const content = prompt.content.slice(0, remaining);
    sections.push(`### ${sections.length + 1}. ${prompt.title}\n${content}`);
    remaining -= content.length;
    if (content.length < prompt.content.length) truncated = true;
  }
  return `${system}\n\n## 用户自定义追加提示词\n${sections.join('\n\n')}${truncated ? '\n\n（自定义提示词已达到总长度上限，后续内容未注入。）' : ''}`;
}
