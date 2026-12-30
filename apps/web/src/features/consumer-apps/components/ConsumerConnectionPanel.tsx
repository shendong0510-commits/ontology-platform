// 接入地址直接显示，签发方、受众与权限范围按需展开。各项只复制服务端返回的值。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { shouldIgnoreReadError, toUiError } from '../../../shared/api/accessApi';
import {
  buildConsumerConnectionQueryKey,
  getConsumerConnection,
} from '../../../shared/api/consumers';
import { Button, ErrorNotice, IconCheck, IconCopy, useToast } from '../../../shared/ui';
import { copyToClipboard } from '../model/consumerValidation';
import styles from '../ConsumerAppsPage.module.css';

export interface ConsumerConnectionPanelProps {
  appId: string;
  /** 默认页只露出同一份 MCP 地址，其余参数仍在接入页。 */
  summaryAction?: ReactElement;
}

interface ConnectionRow {
  key: string;
  label: string;
  value: string;
  copyValue: string;
}

/** 渲染服务端下发的 MCP/REST 接入参数，不硬编码本体 ID、受众或地址。 */
export function ConsumerConnectionPanel({ appId, summaryAction }: ConsumerConnectionPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();
  const { show: showToast } = useToast();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setCopiedKey(null);
  }, [appId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const query = useQuery({
    queryKey: buildConsumerConnectionQueryKey(queryScope, appId),
    queryFn: ({ signal }) => getConsumerConnection(requestClient, appId, signal),
  });

  async function handleCopy(row: ConnectionRow): Promise<void> {
    const ok = await copyToClipboard(row.copyValue);
    if (!ok) {
      showToast({ title: `复制${row.label}失败，请手动复制`, tone: 'warn' });
      return;
    }
    setCopiedKey(row.key);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((prev) => (prev === row.key ? null : prev));
      copyTimerRef.current = null;
    }, 1800);
  }

  if (query.isError && !shouldIgnoreReadError(query.error)) {
    const parsed = toUiError(query.error, '接入信息加载失败。');
    return (
      <ErrorNotice
        message={parsed.message}
        requestId={parsed.requestId ?? undefined}
        action={
          <Button
            size="sm"
            onClick={() => {
              void query.refetch();
            }}
          >
            重试
          </Button>
        }
      />
    );
  }

  if (query.isPending || query.isError || !query.data) {
    return (
      <div role="status" className={styles.loadingState}>
        正在加载接入信息…
      </div>
    );
  }

  const conn = query.data;
  const addresses: ConnectionRow[] = [
    { key: 'mcpUrl', label: 'MCP 地址', value: conn.mcpUrl, copyValue: conn.mcpUrl },
    { key: 'restUrl', label: 'REST 地址', value: conn.restUrl, copyValue: conn.restUrl },
  ];
  const parameters: ConnectionRow[] = [
    { key: 'ontology', label: '本体 ID', value: conn.ontology, copyValue: conn.ontology },
    { key: 'issuer', label: '签发方', value: conn.issuer, copyValue: conn.issuer },
    { key: 'mcpAudience', label: 'MCP 受众', value: conn.mcpAudience, copyValue: conn.mcpAudience },
    {
      key: 'restAudience',
      label: 'REST 受众',
      value: conn.restAudience,
      copyValue: conn.restAudience,
    },
    {
      key: 'readScopes',
      label: '读取范围',
      value: conn.readScopes.length > 0 ? conn.readScopes.join(' ') : '无',
      copyValue: conn.readScopes.join(' '),
    },
    {
      key: 'submitScopes',
      label: '提交范围',
      value: conn.submitScopes.length > 0 ? conn.submitScopes.join(' ') : '无',
      copyValue: conn.submitScopes.join(' '),
    },
  ];

  function renderRows(rows: ConnectionRow[]): ReactElement {
    return (
      <dl className={styles.connectionList}>
        {rows.map((row) => {
          const isCopied = copiedKey === row.key;
          const canCopy = row.copyValue.length > 0;
          return (
            <div key={row.key} className={styles.connectionRow}>
              <dt className={styles.connectionTerm}>{row.label}</dt>
              <dd className={styles.connectionDetail}>
                <code className={styles.connectionValue}>{row.value}</code>
                {canCopy && (
                  <Button
                    size="sm"
                    kind="secondary"
                    icon={isCopied ? IconCheck : IconCopy}
                    aria-label={`复制${row.label}`}
                    onClick={() => {
                      void handleCopy(row);
                    }}
                  >
                    <span aria-live="polite">{isCopied ? '已复制' : '复制'}</span>
                  </Button>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    );
  }

  return (
    <div className={summaryAction ? styles.connectionSummary : styles.sectionBlock}>
      {renderRows(summaryAction ? addresses.filter(row => row.key === 'mcpUrl') : addresses)}
      {summaryAction ?? (
        <details key={appId} className={styles.advancedConnection}>
          <summary>高级接入参数</summary>
          {renderRows(parameters)}
        </details>
      )}
    </div>
  );
}
