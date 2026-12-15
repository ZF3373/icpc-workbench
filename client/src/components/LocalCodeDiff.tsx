import { useState } from 'react'
import { App, Button, Col, Input, Modal, Row, Space, Tag, Typography } from 'antd'
import { compareCode, type DiffLine } from './codeDiff'

export default function LocalCodeDiff() {
  const { message } = App.useApp()
  const [open, setOpen] = useState(false)
  const [before, setBefore] = useState('')
  const [after, setAfter] = useState('')
  const [lines, setLines] = useState<DiffLine[] | null>(null)
  const removed = lines?.filter(line => line.kind === 'remove').length ?? 0
  const added = lines?.filter(line => line.kind === 'add').length ?? 0

  const calculate = () => {
    try { setLines(compareCode(before, after)) }
    catch (error) { message.error((error as Error).message) }
  }

  return <>
    <Button size="small" onClick={() => setOpen(true)}>本地代码 Diff</Button>
    <Modal open={open} onCancel={() => setOpen(false)} onOk={calculate} okText="比较代码" cancelText="关闭"
      title="本地代码 Diff" width={1000} destroyOnHidden>
      <Space direction="vertical" style={{ width: '100%' }} size="middle">
        <Typography.Text type="secondary">粘贴两个版本的源码，在当前页面内逐行比较。源码不会上传或写入训练记录。</Typography.Text>
        <Row gutter={12}>
          <Col xs={24} md={12}><Input.TextArea aria-label="比较前的代码" value={before} onChange={event => setBefore(event.target.value)}
            placeholder="比较前的代码" rows={12} spellCheck={false} style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)' }} /></Col>
          <Col xs={24} md={12}><Input.TextArea aria-label="比较后的代码" value={after} onChange={event => setAfter(event.target.value)}
            placeholder="比较后的代码" rows={12} spellCheck={false} style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)' }} /></Col>
        </Row>
        {lines && <>
          <Space><Tag color="red">删除 {removed} 行</Tag><Tag color="green">新增 {added} 行</Tag></Space>
          <pre style={{ maxHeight: 320, overflow: 'auto', margin: 0, padding: 12, borderRadius: 8,
            background: 'var(--surface-2)', fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 12 }}>
            {lines.map((line, index) => <span key={index} style={{ display: 'block', whiteSpace: 'pre-wrap',
              color: line.kind === 'add' ? 'var(--green)' : line.kind === 'remove' ? 'var(--red)' : 'var(--text-2)',
              background: line.kind === 'add' ? 'var(--green-soft)' : line.kind === 'remove' ? 'color-mix(in srgb, var(--red) 12%, transparent)' : undefined }}>
              {line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '− ' : '  '}{line.text || ' '}
            </span>)}
          </pre>
        </>}
      </Space>
    </Modal>
  </>
}
