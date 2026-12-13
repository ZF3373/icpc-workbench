import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button, Result } from 'antd';

/**
 * 路由级错误边界。
 *
 * 此前整棵树没有 ErrorBoundary：任一页面渲染抛错（markdown 异常、antd 兼容、
 * 脏数据）都会卸掉根节点白屏，用户只能手动刷新。这里包住 Routes，让错误
 * 停在当前内容区，侧栏与主题仍在，并提供「重试 / 回首页」。
 */
interface State {
  error: Error | null;
}

export default class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  private reset = (): void => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Result
        status="error"
        title="页面出错了"
        subTitle={error.message || '渲染时发生未知错误'}
        extra={[
          <Button key="retry" type="primary" onClick={this.reset}>
            重试
          </Button>,
          <Button
            key="home"
            onClick={() => {
              window.location.hash = '';
              window.location.assign('/');
            }}
          >
            回首页
          </Button>,
        ]}
      />
    );
  }
}
