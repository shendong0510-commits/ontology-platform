import { memo, useEffect, useRef, useState, type ReactElement } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import { ApiProblemError, isAbortOrStaleError } from '../../../shared/api/requests';
import {
  type FunctionImplementation,
  type FunctionSourcePreview,
  getFunctionSource,
} from '../../../shared/api/rules';
import { Button, ErrorNotice, IconChevronRight } from '../../../shared/ui';
import styles from '../RulesPage.module.css';

interface Props {
  stableId: string;
  implementation: FunctionImplementation;
  change: string | null;
  release: number | null;
  onReloadDetail: () => void;
}

type PreviewState =
  | { status: 'closed' | 'loading' }
  | { status: 'error'; message: string; action: 'retry' | 'reload' | null }
  | { status: 'ready'; preview: FunctionSourcePreview };

// 仅为关键词、注释和字符串着色。所有源文本都由 React 转义，保留原始空白。
const tokens = /(#.*|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\b(?:def|class|return|if|else|elif|for|while|in|is|not|and|or|from|import|as|with|try|except|finally|raise|pass|yield|async|await|None|True|False|true|false|null)\b)/g;

const SourceLines = memo(function SourceLines({ preview }: { preview: FunctionSourcePreview }) {
  const lines = preview.source.split(/\r\n?|\n/);
  if (lines.at(-1) === '') lines.pop();
  return (
    <pre
      className={styles.sourceCode}
      aria-label={preview.kind === 'python' ? 'Python 源码' : '表达式 JSON'}
      tabIndex={0}
    >
      <code>{lines.map((line, index) => (
        <span className={styles.sourceLine} key={index} data-line={preview.startLine + index}>
          {line.split(tokens).map((part, i) => {
            if (i % 2 === 0) return part;
            const tone = part.startsWith('#') ? styles.sourceComment
              : /^['"]/.test(part) ? styles.sourceString : styles.sourceKeyword;
            return <span key={i} className={tone}>{part}</span>;
          })}
          {index < lines.length - 1 ? '\n' : null}
        </span>
      ))}</code>
    </pre>
  );
});

/** 只在手动展开时读取，收起、卸载或切换版本时丢弃源码与在途响应。 */
export function FunctionSourcePanel({
  stableId, implementation, change, release, onReloadDetail,
}: Props): ReactElement {
  const client = useRequestClient();
  const request = useRef<AbortController | null>(null);
  const [state, setState] = useState<PreviewState>({ status: 'closed' });
  const label = implementation.kind === 'python' ? '源码预览' : '表达式定义';
  useEffect(() => () => request.current?.abort(), []);

  async function load(): Promise<void> {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setState({ status: 'loading' });
    try {
      const preview = await getFunctionSource(client, stableId, {
        change, release, manifest: implementation.manifest, entry: implementation.entry,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (
        preview?.manifest !== implementation.manifest ||
        preview.entry !== implementation.entry ||
        preview.kind !== implementation.kind ||
        preview.package !== implementation.package ||
        preview.version !== implementation.version
      ) {
        setState({ status: 'error', message: '函数版本已变化，请刷新详情。', action: 'reload' });
        return;
      }
      setState({ status: 'ready', preview });
    } catch (error) {
      if (controller.signal.aborted || isAbortOrStaleError(error)) return;
      const problem = error instanceof ApiProblemError ? error.problem : null;
      const status = problem?.status;
      setState({
        status: 'error',
        message: problem?.detail || problem?.title || '暂时无法读取预览。',
        action: status === 409 || status === 412 ? 'reload'
          : status === 401 || status === 403 || status === 404 ? null : 'retry',
      });
    }
  }

  return (
    <details
      className={styles.techDetails}
      data-testid="function-source"
      onToggle={(event) => {
        if (event.currentTarget.open) {
          void load();
        } else {
          request.current?.abort();
          setState({ status: 'closed' });
        }
      }}
    >
      <summary className={styles.techSummary}>
        <span className={styles.techSummaryLeft}>
          <IconChevronRight size={14} className={styles.techChevron} />
          {label}
        </span>
        {state.status === 'ready' && <span className={styles.metaLabel}>只读</span>}
      </summary>
      {state.status === 'loading' && <div role="status" className={styles.sourceInfo}>正在读取…</div>}
      {state.status === 'error' && (
        <div className={styles.techBody}>
          <ErrorNotice
            message={state.message}
            action={state.action ? (
              <Button size="sm" kind="secondary" onClick={state.action === 'reload' ? onReloadDetail : () => void load()}>
                {state.action === 'reload' ? '刷新详情' : '重试'}
              </Button>
            ) : undefined}
          />
        </div>
      )}
      {state.status === 'ready' && (
        <>
          <div className={styles.sourceInfo}>
            <code>{state.preview.path}</code>
            <code>{state.preview.package} · {state.preview.version}</code>
          </div>
          <SourceLines preview={state.preview} />
          {state.preview.truncated && (
            <div className={styles.sourceInfo}>仅显示部分内容，完整定义请在来源仓库查看。</div>
          )}
        </>
      )}
    </details>
  );
}
