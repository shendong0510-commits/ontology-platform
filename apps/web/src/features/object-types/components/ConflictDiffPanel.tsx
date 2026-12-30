// HTTP 412 更新冲突对照面板：明确标出“最新版本 / 我的输入”，默认主操作采用最新版本，覆盖保存前写出后果并要求二次确认。
import { type ReactElement, useState } from 'react';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../../shared/ui/icons';
import type { DraftConflictState } from '../hooks/useObjectDraftAutoSave';
import type { ConflictDiffEntry } from '../model/draftModel';
import styles from './ConflictDiffPanel.module.css';

export interface ConflictDiffPanelProps {
  conflict: DraftConflictState;
  onReloadLatest: () => void;
  onAcceptLatest: () => void;
  onOverwriteWithLocal: () => void;
}

function getEntryKindLabel(kind: ConflictDiffEntry['kind']): string {
  switch (kind) {
    case 'added':
      return '仅我的输入有';
    case 'removed':
      return '最新版本有、我的输入已移除';
    default:
      return '内容不同';
  }
}

/** 渲染对象草稿 412 冲突对照与显式恢复区，禁止不经确认直接覆盖他人刚保存的版本。 */
export function ConflictDiffPanel({
  conflict,
  onReloadLatest,
  onAcceptLatest,
  onOverwriteWithLocal,
}: ConflictDiffPanelProps): ReactElement {
  // 按最新版本标识绑定确认态，重新读取最新后自动撤销未完成的覆盖确认
  const [confirmingEtag, setConfirmingEtag] = useState<string | null>(null);
  const currentEtagKey = conflict.latestServerEtag ?? '__no_etag__';
  const isConfirmingOverwrite = confirmingEtag === currentEtagKey && !conflict.loadingLatest;
  const hasDifferences = conflict.diffEntries.length > 0;
  const hasScopedIdentifierConflict = conflict.diffEntries.some((entry) =>
    entry.fields.some((field) => field.field === 'scopedIdentifier' && field.kind === 'changed'),
  );

  return (
    <section
      className={styles.panel}
      role="alert"
      aria-label="更新冲突处理"
      data-testid="object-conflict-panel"
    >
      <div className={styles.header}>
        <div className={styles.headerText}>
          <h3 className={styles.title}>这份草稿已在其他位置更新</h3>
          <p className={styles.desc}>
            你的本地输入已保留，请先对照“最新版本”与“我的输入”。
          </p>
        </div>
        <Button
          size="sm"
          kind="secondary"
          icon={IconRefresh}
          loading={conflict.loadingLatest}
          onClick={onReloadLatest}
        >
          重新读取最新
        </Button>
      </div>

      {conflict.latestError && (
        <ErrorNotice
          message={conflict.latestError.detail || conflict.latestError.title}
          requestId={conflict.latestError.requestId ?? undefined}
        />
      )}

      {conflict.loadingLatest ? (
        <div className={styles.loading} role="status">
          正在读取最新版本以便对照…
        </div>
      ) : conflict.latestServerDetail ? (
        <>
          <div className={styles.diffArea} aria-label="最新版本与我的输入对照">
            {!hasDifferences ? (
              <p className={styles.emptyDiff}>
                我的输入与最新版本没有差异，可直接采用最新版本继续编辑。
              </p>
            ) : (
              <div className={styles.entryList}>
                {conflict.diffEntries.map((entry) => (
                  <div key={entry.id} className={styles.entry}>
                    <div className={styles.entryHead}>
                      <span className={styles.entryCategory}>{entry.category}</span>
                      <span className={styles.entryName}>{entry.name}</span>
                      <span className={styles.entryKind}>{getEntryKindLabel(entry.kind)}</span>
                    </div>

                    <div className={styles.tableWrap}>
                      <table className={styles.diffTable}>
                        <thead>
                          <tr>
                            <th scope="col" className={styles.colField}>
                              字段
                            </th>
                            <th scope="col" className={styles.colValue}>
                              最新版本
                            </th>
                            <th scope="col" className={styles.colValue}>
                              我的输入
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {entry.fields.map((field) => (
                            <tr key={`${entry.id}-${field.field}`}>
                              <th scope="row" className={styles.fieldCell}>
                                {field.label}
                              </th>
                              <td className={cx(styles.valueCell, styles.latestCell)}>
                                {field.latestValue}
                              </td>
                              <td className={cx(styles.valueCell, styles.localCell)}>
                                {field.localValue}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {!isConfirmingOverwrite ? (
            <div className={styles.footer}>
              <p className={styles.consequenceNote}>
                {hasScopedIdentifierConflict
                  ? '采用最新版本会丢弃本次输入；编号末段须整项选用其一，不可拆分合并。'
                  : hasDifferences
                    ? '采用最新版本会丢弃本次输入。'
                    : '采用最新版本后可继续编辑。'}
              </p>
              <div className={styles.actions}>
                {hasDifferences && (
                  <Button
                    size="sm"
                    kind="secondary"
                    data-testid="object-conflict-request-overwrite"
                    onClick={() => setConfirmingEtag(currentEtagKey)}
                  >
                    用我的输入覆盖
                  </Button>
                )}
                <Button
                  size="sm"
                  kind="primary"
                  data-testid="object-conflict-accept-server"
                  onClick={onAcceptLatest}
                >
                  采用最新版本
                </Button>
              </div>
            </div>
          ) : (
            <div className={styles.confirmBox} role="region" aria-label="确认覆盖最新版本">
              <p className={styles.confirmWarning}>
                确认用我的输入覆盖？将替换其他位置刚保存的最新版本，无法自动合并。
              </p>
              <div className={styles.actions}>
                <Button
                  size="sm"
                  kind="ghost"
                  onClick={() => setConfirmingEtag(null)}
                >
                  返回对照
                </Button>
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={onAcceptLatest}
                >
                  改为采用最新版本
                </Button>
                <Button
                  size="sm"
                  kind="danger"
                  data-testid="object-conflict-overwrite-local"
                  onClick={onOverwriteWithLocal}
                >
                  确认覆盖保存
                </Button>
              </div>
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
