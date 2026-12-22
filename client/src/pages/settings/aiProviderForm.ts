import {
  AI_PROVIDER_CUSTOM_PRESET,
  AI_PROVIDER_CUSTOM_PRESETS,
  AI_PROVIDER_PRESETS,
  isKeylessProtocol,
  type AiProviderView,
} from '../../../../shared/src/index.ts'

export const providerPresets = [...AI_PROVIDER_PRESETS, ...AI_PROVIDER_CUSTOM_PRESETS]
const byKey = new Map(providerPresets.map((preset) => [preset.key, preset]))

export function providerPreset(key: string) {
  return byKey.get(key) ?? AI_PROVIDER_CUSTOM_PRESET
}

/** 同一地址可提供不同协议，只有普通 chat 预设能单凭地址回显。 */
export function savedPresetKey({ protocol, baseURL }: Pick<AiProviderView, 'protocol' | 'baseURL'>) {
  const preset = protocol && protocol !== 'chat'
    ? providerPresets.find((item) => item.protocol === protocol)
    : AI_PROVIDER_PRESETS.find((item) => !item.protocol && item.baseURL === baseURL)
  return (preset ?? AI_PROVIDER_CUSTOM_PRESET).key
}

type ConnectionDraft = { presetKey: string; baseURL: string; apiKey: string; proxy: string }

/** 保存、测试、模型查询使用同一协议。空密钥不覆盖旧值，空代理则明确清除。 */
export function providerConnection(draft: ConnectionDraft) {
  const protocol = providerPreset(draft.presetKey).protocol ?? 'chat'
  const baseURL = protocol === 'codex' ? '' : draft.baseURL.trim()
  return isKeylessProtocol(protocol)
    ? { protocol, baseURL, proxy: draft.proxy.trim() }
    : { protocol, baseURL, apiKey: draft.apiKey.trim() || undefined }
}
