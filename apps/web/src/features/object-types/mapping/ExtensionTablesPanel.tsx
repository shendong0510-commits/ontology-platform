// 高级扩展表配置面板：按需展开查询同连接扩展候选表、同类型键选择、样本内匹配预览与依赖提示移除。
import { type ReactElement, useMemo, useState } from 'react';
import type { DataTableDetail, SourceColumn } from '../../../shared/api/definitions';
import type { ParsedProblem } from '../../../shared/api/requests';
import { mapSourceColumnBaseType } from '../../../shared/data-assets';
import {
  Button,
  cx,
  ErrorNotice,
  IconChevronDown,
  IconChevronRight,
  IconPlus,
  IconRefresh,
  Input,
  Select,
  type SelectOption,
  StatusDot,
} from '../../../shared/ui';
import {
  formatExtensionMatchDisplay,
  getExtensionDependentProperties,
  type MappingWizardState,
} from './mappingModel';
import {
  buildExtensionPreviewMapKey,
  type ExtensionPreviewEntry,
} from './useTableMappingWizard';
import styles from './TableMappingWizard.module.css';

export interface ExtensionTablesPanelProps {
  state: MappingWizardState;
  mainKeyBaseType: 'string' | 'integer' | null;
  open: boolean;
  onToggleOpen: (open: boolean) => void;
  canQueryExtensions: boolean;
  searchInput: string;
  onSearchChange: (value: string) => void;
  candidates: readonly DataTableDetail[];
  loading: boolean;
  error: ParsedProblem | null;
  pageIndex: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
  onNextPage: () => void;
  onPrevPage: () => void;
  onRetryCandidates: () => void;
  previews: Readonly<Record<string, ExtensionPreviewEntry>>;
  onPreviewKey: (extDetail: DataTableDetail, keyColumn: SourceColumn) => void;
  onAddExtension: (extDetail: DataTableDetail, keyColumn: SourceColumn) => void;
  onRemoveExtension: (extensionTableId: string) => void;
  extensionReviewErrors: Readonly<Record<string, ParsedProblem>>;
  onRetryExtensionReview: (extensionTableId: string) => void;
}

const BASE_TYPE_ZH: Record<'string' | 'integer', string> = {
  string: '文本',
  integer: '整数',
};

/** 渲染“高级：扩展表”折叠区；展开后才按主表主键分页检索同连接扩展表并按需预览样本匹配。 */
export function ExtensionTablesPanel({
  state,
  mainKeyBaseType,
  open,
  onToggleOpen,
  canQueryExtensions,
  searchInput,
  onSearchChange,
  candidates,
  loading,
  error,
  pageIndex,
  hasNextPage,
  hasPrevPage,
  onNextPage,
  onPrevPage,
  onRetryCandidates,
  previews,
  onPreviewKey,
  onAddExtension,
  onRemoveExtension,
  extensionReviewErrors,
  onRetryExtensionReview,
}: ExtensionTablesPanelProps): ReactElement {
  const [selectedKeyByTable, setSelectedKeyByTable] = useState<Record<string, string>>({});
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const attachedIds = useMemo(
    () => new Set(state.extensions.map((ext) => ext.table.tableId)),
    [state.extensions],
  );

  const availableCandidates = useMemo(
    () => candidates.filter((item) => !attachedIds.has(item.table.id)),
    [attachedIds, candidates],
  );

  return (
    <section className={styles.disclosure} data-testid="mapping-extensions-panel">
      <button
        type="button"
        className={styles.disclosureTrigger}
        aria-expanded={open}
        onClick={() => onToggleOpen(!open)}
      >
        <span className={styles.disclosureHeading}>
          {open ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
          <span>扩展表</span>
        </span>
        {state.extensions.length > 0 && (
          <span className={styles.disclosureMeta}>已接入 {state.extensions.length} 张</span>
        )}
      </button>

      {open && (
        <div className={styles.disclosureBody}>
          {/* 已挂接的扩展表与依赖说明 */}
          {state.extensions.length > 0 && (
            <div className={styles.extAttachedList}>
              {state.extensions.map((ext) => {
                const dependents = getExtensionDependentProperties(state, ext.table.tableId);
                const reviewError = extensionReviewErrors[ext.table.tableId];
                const isConfirming = confirmRemoveId === ext.table.tableId;
                const keyWarning =
                  ext.keyReview && ext.keyReview.status !== 'ok' ? ext.keyReview.message : null;

                return (
                  <div key={ext.table.tableId} className={styles.extCard}>
                    <div className={styles.extCardHeader}>
                      <div className={styles.extCardInfo}>
                        <div className={styles.extCardTitle}>
                          {ext.table.namespace}.{ext.table.name}
                        </div>
                        <div className={styles.extCardMeta}>
                          关联键：{ext.keyBinding.name}（{ext.keyBinding.nativeType} ·{' '}
                          {BASE_TYPE_ZH[ext.baseType]}）
                          {dependents.length > 0 ? ` · 依赖属性 ${dependents.length} 个` : ''}
                        </div>
                      </div>
                      {!isConfirming ? (
                        <Button
                          kind="ghost"
                          size="sm"
                          onClick={() => {
                            if (dependents.length === 0) {
                              onRemoveExtension(ext.table.tableId);
                            } else {
                              setConfirmRemoveId(ext.table.tableId);
                            }
                          }}
                        >
                          移除扩展表
                        </Button>
                      ) : (
                        <div className={styles.inlineActions}>
                          <Button
                            kind="danger"
                            size="sm"
                            onClick={() => {
                              setConfirmRemoveId(null);
                              onRemoveExtension(ext.table.tableId);
                            }}
                          >
                            确认移除
                          </Button>
                          <Button
                            kind="secondary"
                            size="sm"
                            onClick={() => setConfirmRemoveId(null)}
                          >
                            保留
                          </Button>
                        </div>
                      )}
                    </div>

                    {dependents.length > 0 && (
                      <div className={styles.extDependencyNote}>
                        依赖属性：
                        {dependents
                          .slice(0, 6)
                          .map((p) => p.name || p.columnBinding?.name || '未命名')
                          .join('、')}
                        {dependents.length > 6 ? ` 等 ${dependents.length} 项` : ''}
                        {isConfirming
                          ? '。移除后，新建属性将一并清除，已落库属性会转为待重选来源。'
                          : ''}
                      </div>
                    )}

                    {keyWarning && <div className={styles.inlineWarn}>{keyWarning}</div>}

                    {reviewError && (
                      <ErrorNotice
                        message={reviewError.title}
                        requestId={reviewError.requestId ?? undefined}
                        action={
                          <Button
                            kind="secondary"
                            size="sm"
                            icon={IconRefresh}
                            onClick={() => onRetryExtensionReview(ext.table.tableId)}
                          >
                            重试读取
                          </Button>
                        }
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 查找可添加的同连接扩展表 */}
          {!canQueryExtensions || !mainKeyBaseType ? (
            <p className={styles.mutedText}>
              请先选择主表主键，再查找同连接扩展表。
            </p>
          ) : (
            <div className={styles.extSearchSection}>
              <div className={styles.extSearchHeader}>
                <Input
                  value={searchInput}
                  onChange={(event) => onSearchChange(event.target.value)}
                  placeholder="搜索同连接扩展表名"
                  aria-label="搜索同连接扩展表名"
                  size="sm"
                  wrapperClassName={styles.extSearchInput}
                />
                <span className={styles.extTypeHint}>
                  扩展键类型须与主键一致（{BASE_TYPE_ZH[mainKeyBaseType]}）
                </span>
              </div>

              {error && (
                <ErrorNotice
                  message={error.title}
                  requestId={error.requestId ?? undefined}
                  action={
                    <Button
                      kind="secondary"
                      size="sm"
                      icon={IconRefresh}
                      onClick={onRetryCandidates}
                    >
                      重试
                    </Button>
                  }
                />
              )}

              {loading && availableCandidates.length === 0 ? (
                <p className={styles.mutedText}>正在查找同连接扩展表…</p>
              ) : availableCandidates.length === 0 ? (
                <p className={styles.mutedText}>
                  {searchInput.trim()
                    ? '当前筛选条件下没有可接入的空闲扩展表。'
                    : '同连接下暂无可接入的空闲扩展表。'}
                </p>
              ) : (
                <div className={styles.extCandidateList}>
                  {availableCandidates.map((detail) => {
                    const eligibleCols = detail.columns.filter(
                      (col) => col.supported && mapSourceColumnBaseType(col) === mainKeyBaseType,
                    );
                    const chosenName =
                      selectedKeyByTable[detail.table.id] ?? eligibleCols[0]?.name ?? '';
                    const chosenCol =
                      eligibleCols.find((col) => col.name === chosenName) ?? null;

                    const keyOptions: SelectOption<string>[] = eligibleCols.map((col) => ({
                      value: col.name,
                      label: col.name,
                      description: `${col.nativeType}${col.comment ? ` · ${col.comment}` : ''}`,
                    }));

                    const previewKey = chosenCol
                      ? buildExtensionPreviewMapKey(detail.table.id, chosenCol.name)
                      : '';
                    const previewState = previewKey ? previews[previewKey] : undefined;
                    const matchDisplay = formatExtensionMatchDisplay(previewState?.match ?? null);

                    return (
                      <div key={detail.table.id} className={styles.extCard}>
                        <div className={styles.extCandidateTop}>
                          <div className={styles.extCardInfo}>
                            <div className={styles.extCardTitle}>
                              {detail.table.namespace}.{detail.table.name}
                            </div>
                            <div className={styles.extCardMeta}>
                              共 {detail.columns.filter((c) => c.supported).length} 个支持列
                              {detail.table.snapshotId ? '' : ' · 无可用快照'}
                            </div>
                          </div>

                          <div className={styles.extControls}>
                            <Select
                              size="sm"
                              aria-label={`${detail.table.name} 扩展键列`}
                              options={keyOptions}
                              value={chosenName || null}
                              onValueChange={(nextColName) => {
                                if (!nextColName) {
                                  return;
                                }
                                setSelectedKeyByTable((prev) => ({
                                  ...prev,
                                  [detail.table.id]: nextColName,
                                }));
                                const nextCol = eligibleCols.find((c) => c.name === nextColName);
                                if (nextCol) {
                                  onPreviewKey(detail, nextCol);
                                }
                              }}
                              placeholder="选择关联键列"
                              disabled={eligibleCols.length === 0}
                              className={styles.extKeySelect}
                            />
                            <Button
                              kind="secondary"
                              size="sm"
                              disabled={!chosenCol || previewState?.status === 'loading'}
                              onClick={() => {
                                if (chosenCol) {
                                  onPreviewKey(detail, chosenCol);
                                }
                              }}
                            >
                              {previewState?.status === 'loading'
                                ? '核验中…'
                                : previewState?.status === 'loaded'
                                  ? '重新核验'
                                  : '核验匹配'}
                            </Button>
                            <Button
                              kind="primary"
                              size="sm"
                              icon={IconPlus}
                              disabled={!chosenCol}
                              onClick={() => {
                                if (chosenCol) {
                                  onAddExtension(detail, chosenCol);
                                }
                              }}
                            >
                              添加扩展表
                            </Button>
                          </div>
                        </div>

                        {previewState?.error ? (
                          <ErrorNotice
                            message={previewState.error.title}
                            requestId={previewState.error.requestId ?? undefined}
                            action={
                              chosenCol ? (
                                <Button
                                  kind="secondary"
                                  size="sm"
                                  icon={IconRefresh}
                                  onClick={() => onPreviewKey(detail, chosenCol)}
                                >
                                  重试核验
                                </Button>
                              ) : undefined
                            }
                          />
                        ) : (
                          <div
                            className={cx(
                              styles.sampleBox,
                              matchDisplay.tone === 'ok' && styles.sampleOk,
                              matchDisplay.tone === 'warn' && styles.sampleWarn,
                              matchDisplay.tone === 'idle' && styles.sampleIdle,
                            )}
                          >
                            <div className={styles.sampleSummary}>
                              <StatusDot
                                tone={
                                  matchDisplay.tone === 'ok'
                                    ? 'ok'
                                    : matchDisplay.tone === 'warn'
                                      ? 'warn'
                                      : 'idle'
                                }
                                label={
                                  previewState?.status === 'loading'
                                    ? '正在读取样本匹配…'
                                    : matchDisplay.summary
                                }
                              />
                            </div>
                            <div className={styles.sampleDetail}>{matchDisplay.detail}</div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {(hasPrevPage || hasNextPage) && (
                <div className={styles.extPager}>
                  <Button
                    kind="secondary"
                    size="sm"
                    disabled={!hasPrevPage || loading}
                    onClick={onPrevPage}
                  >
                    上一页
                  </Button>
                  <span className={styles.extPagerInfo}>第 {pageIndex + 1} 页</span>
                  <Button
                    kind="secondary"
                    size="sm"
                    disabled={!hasNextPage || loading}
                    onClick={onNextPage}
                  >
                    下一页
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
