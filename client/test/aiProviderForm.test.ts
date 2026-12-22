import assert from 'node:assert/strict'
import { test } from 'node:test'
import { providerConnection, providerPresets, savedPresetKey } from '../src/pages/settings/aiProviderForm.ts'

const draft = { baseURL: ' https://gateway.example/v1 ', apiKey: ' key ', proxy: 'proxy' }

test('同一地址切换自定义协议，保存后按协议回显', () => {
  for (const [presetKey, protocol] of [['custom', 'chat'], ['anthropic', 'anthropic']]) {
    const connection = providerConnection({ ...draft, presetKey })
    assert.deepEqual(connection, { protocol, baseURL: draft.baseURL.trim(), apiKey: 'key' })
    assert.equal(savedPresetKey(connection), presetKey)
  }
})

test('协议优先于预设地址，旧配置按地址回显', () => {
  const baseURL = providerPresets.find((item) => item.key === 'openai')!.baseURL
  assert.equal(savedPresetKey({ baseURL }), 'openai')
  assert.equal(savedPresetKey({ baseURL, protocol: 'chatgpt' }), 'chatgpt')
  assert.equal(savedPresetKey({ baseURL, protocol: 'anthropic' }), 'anthropic')
})

test('空密钥不覆盖已存密钥，免密钥预设不发送草稿密钥', () => {
  const connection = providerConnection({ ...draft, presetKey: 'anthropic', apiKey: ' ' })
  assert.ok(!JSON.stringify(connection).includes('apiKey'))
  assert.deepEqual(providerConnection({ ...draft, presetKey: 'codex' }), {
    protocol: 'codex', baseURL: '', proxy: 'proxy',
  })
})
