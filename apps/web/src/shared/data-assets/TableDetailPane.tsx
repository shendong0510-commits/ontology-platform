// 数据表上下文详情面板：顶部来源路径与表名定位，首屏双栏呈现来源结构、本体可读版与本体挂接，并联动高亮真实引用列。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';
import { shouldIgnoreReadError, toUiError } from '../api/accessApi';
import {
  buildDataStatusQueryKey,
  type DataStatusPage,
  listDataStatus,
} from '../api/dataStatus';
import type {
  DataMappings,
  DataProfile,
  DataTable,
  DataTableDetail,
  DataTableDetailRecord,
  SourceColumn,
  TableMapping,
} from '../api/dataTables';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { StatusDot } from '../ui/StatusDot';
import { Tabs, type TabItem } from '../ui/Tabs';
import { TableBrowseStatusPanel } from './TableBrowseStatusPanel';
import { TableCandidateKeyBar } from './TableCandidateKeyBar';
import { TableColumnsSection } from './TableColumnsSection';
import { TableContextOverview, type TableBrowseStatusView } from './TableContextOverview';
import { TableMappingsSection } from './TableMappingsSection';
import { evaluateTableUnusedEligibility } from './statusModel';
import {
  canConfirmTableIdentity,
  formatColumnChange,
  formatTableIdentity,
  formatTableStatus,
} from './tableModel';
import styles from './TablePicker.module.css';

type DetailContentTab = 'columns' | 'mappings' | 'status';

export interface TablePreviewSlotContext {
  table: DataTable;
  detail: DataTableDetail;
  columns: SourceColumn[];
  mappings: readonly TableMapping[];
  selectedCandidateKey: string | null;
}

export interface TableBrowseActionContext {
  readonly tableId: string;
  readonly revision: number;
  /** 经可选性、发布依赖与发布一致性统一核实后，当前表是否可用于新建对象。 */
  readonly canUseForNewObject: boolean;
}

export interface TableDetailPaneProps {
  mode: 'browse' | 'select';
  isAdmin: boolean;
  requestClient?: RequestClient;
  queryScope?: QueryKeyScope;
  domainId?: string | null;
  isCompact?: boolean;
  hidden?: boolean;
  selectedTableId: string | null;
  selectedSummary: DataTable | null;
  detailRecord: DataTableDetailRecord | null;
  detailLoading: boolean;
  detailError: unknown;
  profileEligible: boolean;
  profile: DataProfile | null;
  profileLoading: boolean;
  profileSnapshotMismatch?: boolean;
  profileError: unknown;
  mappings: DataMappings | null;
  mappingsLoading: boolean;
  mappingsFetching?: boolean;
  mappingsError: unknown;
  selectedCandidateKey: string | null;
  returnToTableId: string | null;
  allowedInUseTableId?: string | null;
  selectActionLabel: string;
  confirmDisabled?: boolean;
  renderBrowseActions?: (context: TableBrowseActionContext) => ReactNode;
  renderAuthorizedPreview?: (context: TablePreviewSlotContext) => ReactNode;
  openingDefinitionId?: string | null;
  onOpenMappingDefinition?: (mapping: TableMapping) => void;
  onBackToList?: () => void;
  onRetryDetail: () => void;
  onRetryProfile: () => void;
  onRetryMappings: () => void;
  onSelectCandidateKey: (columnName: string | null) => void;
  onConfirmSelect?: () => void;
  onOpenConfirmIdentity: () => void;
  onOpenSettings?: () => void;
  onReloadTableDetail?: () => Promise<DataTableDetailRecord | null>;
  onInspectPreviousTable: (previousTableId: string, currentTableId: string) => void;
  onReturnToCurrentTable: () => void;
}

/** 渲染选中表详情；切表时自动回到顶部并默认定位到“列结构”，窄容器提供“返回列表”原位切换。 */
export function TableDetailPane({
  mode,
  isAdmin,
  requestClient,
  queryScope,
  domainId = null,
  isCompact = false,
  hidden = false,
  selectedTableId,
  selectedSummary,
  detailRecord,
  detailLoading,
  detailError,
  profileEligible,
  profile,
  profileLoading,
  profileSnapshotMismatch = false,
  profileError,
  mappings,
  mappingsLoading,
  mappingsFetching = false,
  mappingsError,
  selectedCandidateKey,
  returnToTableId,
  allowedInUseTableId = null,
  selectActionLabel,
  confirmDisabled = false,
  renderBrowseActions,
  renderAuthorizedPreview,
  openingDefinitionId = null,
  onOpenMappingDefinition,
  onBackToList,
  onRetryDetail,
  onRetryProfile,
  onRetryMappings,
  onSelectCandidateKey,
  onConfirmSelect,
  onOpenConfirmIdentity,
  onOpenSettings,
  onReloadTableDetail,
  onInspectPreviousTable,
  onReturnToCurrentTable,
}: TableDetailPaneProps): ReactElement {
  const [activeTab, setActiveTab] = useState<DetailContentTab>('columns');
  const [highlightedDefinitionId, setHighlightedDefinitionId] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setActiveTab('columns');
    setHighlightedDefinitionId(null);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [selectedTableId]);

  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [activeTab]);

  // 浏览态下统一发起一次单表发布状态查询，供概览条与顶部动作插槽共用同一判定
  const activeDetailTable = detailRecord?.data.table ?? null;
  const canLoadBrowseStatus = Boolean(
    mode === 'browse' &&
      requestClient &&
      queryScope &&
      activeDetailTable &&
      activeDetailTable.status === 'listed',
  );
  const browseStatusQuery = useQuery<DataStatusPage>({
    queryKey:
      queryScope && activeDetailTable
        ? buildDataStatusQueryKey(queryScope, {
            domain: domainId,
            tableIds: [activeDetailTable.id],
          })
        : ['data:status:overview-disabled', selectedTableId ?? ''],
    enabled: canLoadBrowseStatus,
    queryFn: ({ signal }) => {
      if (!requestClient || !activeDetailTable) {
        return Promise.resolve({ release: 0, items: [] });
      }
      return listDataStatus(
        requestClient,
        {
          domain: domainId,
          tableIds: [activeDetailTable.id],
        },
        signal,
      );
    },
  });

  const backButton =
    isCompact && onBackToList ? (
      <Button kind="ghost" size="sm" onClick={onBackToList} className={styles.backToListBtn}>
        返回列表
      </Button>
    ) : null;

  if (!selectedTableId) {
    return (
      <section
        className={cx(styles.detailPane, hidden && styles.paneHidden)}
        hidden={hidden}
        aria-label="数据表详情"
      >
        <div className={styles.detailIdleState}>
          {backButton && <div className={styles.compactBackRow}>{backButton}</div>}
          <p className={styles.detailIdleText}>选择左侧数据表查看详情。</p>
        </div>
      </section>
    );
  }

  const parsedDetailError =
    !detailRecord && detailError && !shouldIgnoreReadError(detailError)
      ? toUiError(detailError, '无法读取该数据表详情，请稍后重试。')
      : null;

  if (!detailRecord && detailLoading) {
    return (
      <section
        className={cx(styles.detailPane, hidden && styles.paneHidden)}
        hidden={hidden}
        aria-label="数据表详情"
      >
        <header className={styles.detailHeader}>
          <div className={styles.detailHeading}>
            {backButton && <div className={styles.compactBackRow}>{backButton}</div>}
            {selectedSummary && (
              <p className={styles.sourceBreadcrumb}>
                <span>{selectedSummary.connectionName}</span>
                <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
                <span>{selectedSummary.namespace}</span>
              </p>
            )}
            <h3 className={styles.detailTitle}>{selectedSummary?.name ?? '正在读取表详情'}</h3>
          </div>
        </header>
        <div className={styles.detailScroll}>
          <div role="status" className={styles.paneStatusBox}>
            正在读取表结构与元数据…
          </div>
        </div>
      </section>
    );
  }

  if (!detailRecord && parsedDetailError) {
    return (
      <section
        className={cx(styles.detailPane, hidden && styles.paneHidden)}
        hidden={hidden}
        aria-label="数据表详情"
      >
        {backButton && (
          <header className={styles.detailHeader}>
            <div className={styles.compactBackRow}>{backButton}</div>
          </header>
        )}
        <div className={styles.detailScroll}>
          <div className={styles.detailBody}>
            {returnToTableId && (
              <div className={styles.replacedNavStrip}>
                <span>当前正在单读历史表。</span>
                <Button kind="ghost" size="sm" onClick={onReturnToCurrentTable}>
                  返回当前表
                </Button>
              </div>
            )}
            <ErrorNotice
              message={parsedDetailError.message}
              requestId={parsedDetailError.requestId ?? undefined}
              action={
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryDetail}>
                  重试
                </Button>
              }
            />
          </div>
        </div>
      </section>
    );
  }

  if (!detailRecord) {
    return (
      <section
        className={cx(styles.detailPane, hidden && styles.paneHidden)}
        hidden={hidden}
        aria-label="数据表详情"
      >
        <div className={styles.detailIdleState}>
          {backButton && <div className={styles.compactBackRow}>{backButton}</div>}
          <p className={styles.detailIdleText}>暂无可展示的表详情。</p>
        </div>
      </section>
    );
  }

  const detail = detailRecord.data;
  const { table } = detail;
  const statusDisplay = formatTableStatus(table.status);
  const identityDisplay = formatTableIdentity(table.identity);
  const hasMappingsError = Boolean(mappingsError && !shouldIgnoreReadError(mappingsError));
  const hasStatusError = Boolean(
    canLoadBrowseStatus && browseStatusQuery.error && !shouldIgnoreReadError(browseStatusQuery.error),
  );
  const browseStatusRelease =
    browseStatusQuery.isSuccess && typeof browseStatusQuery.data?.release === 'number'
      ? browseStatusQuery.data.release
      : null;

  const unusedVerdict = evaluateTableUnusedEligibility({
    table,
    mappings,
    mappingsLoading: mappingsLoading || mappingsFetching,
    hasMappingsError,
    statusChecked: canLoadBrowseStatus,
    statusSucceeded: browseStatusQuery.isSuccess,
    statusFetching: browseStatusQuery.isFetching,
    statusRelease: browseStatusRelease,
    expectedRelease: queryScope?.release ?? null,
    statusItems: browseStatusQuery.data?.items ?? null,
    isInspectingReplacedHistory: Boolean(returnToTableId),
    allowedInUseTableId,
  });
  const { selectability } = unusedVerdict;
  const canPickCandidateKey = mode === 'select' && selectability.selectable;
  const canConfirm = canConfirmTableIdentity(table, isAdmin);
  const isListedPending = table.status === 'listed' && table.identity === 'pending';
  const warningMessage = table.warning?.trim() || null;
  const formattedChanges = detail.changes.map((change, index) =>
    formatColumnChange(change, index),
  );

  const highlightedMapping =
    highlightedDefinitionId && mappings?.available
      ? (mappings.items.find((item) => item.definitionId === highlightedDefinitionId) ?? null)
      : null;

  function handleToggleHighlightDefinition(mapping: TableMapping): void {
    setHighlightedDefinitionId((prev) => {
      if (prev === mapping.definitionId && activeTab === 'columns') {
        return null;
      }
      return mapping.definitionId;
    });
    setActiveTab('columns');
  }

  const showUnselectableBanner =
    mode === 'select' && !selectability.selectable && !isListedPending && Boolean(selectability.reason);

  const showSeparateWarning = Boolean(warningMessage) && !isListedPending;

  const visibleMappingCount =
    mappings?.available && !mappings.hidden && mappings.items.length > 0
      ? mappings.items.length
      : undefined;

  const canShowBrowseStatusTab = mode === 'browse' && Boolean(requestClient && queryScope);
  const canShowAdminSettingsBtn =
    mode === 'browse' && isAdmin && table.status === 'listed' && Boolean(onOpenSettings);

  const browseStatusView: TableBrowseStatusView = {
    enabled: canLoadBrowseStatus,
    isPending: browseStatusQuery.isPending,
    isSuccess: browseStatusQuery.isSuccess,
    hasError: hasStatusError,
    statusItem: unusedVerdict.statusItem,
    hasReleaseMismatch: unusedVerdict.hasReleaseMismatch,
    emptyStatus: unusedVerdict.emptyStatus,
    confirmedUnused: unusedVerdict.confirmedUnused,
    onRetry: () => {
      void browseStatusQuery.refetch();
    },
  };

  const browseActionNodes =
    mode === 'browse' && renderBrowseActions
      ? renderBrowseActions({
          tableId: table.id,
          revision: table.revision,
          canUseForNewObject: !confirmDisabled && unusedVerdict.confirmedUnused,
        })
      : null;

  const detailTabs: readonly TabItem[] = canShowBrowseStatusTab
    ? [
        { id: 'columns', label: '列结构', count: detail.columns.length },
        { id: 'mappings', label: '发布依赖', count: visibleMappingCount },
        { id: 'status', label: '数据状态' },
      ]
    : [
        { id: 'columns', label: '列结构', count: detail.columns.length },
        { id: 'mappings', label: '发布依赖', count: visibleMappingCount },
      ];

  const effectiveTab: DetailContentTab =
    activeTab === 'status' && !canShowBrowseStatusTab ? 'columns' : activeTab;

  return (
    <section
      className={cx(styles.detailPane, hidden && styles.paneHidden)}
      hidden={hidden}
      aria-label={`数据表 ${table.name} 详情`}
      data-testid="table-detail-pane"
      data-table-id={table.id}
    >
      <header className={styles.detailHeader}>
        <div className={styles.detailHeading}>
          {backButton && <div className={styles.compactBackRow}>{backButton}</div>}
          <p className={styles.sourceBreadcrumb} aria-label="来源位置">
            <span>{table.connectionName}</span>
            {isAdmin && table.catalog ? (
              <>
                <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
                <code className={styles.monoInline}>{table.catalog}</code>
              </>
            ) : null}
            <span className={styles.breadcrumbSep} aria-hidden="true">/</span>
            <span>{table.namespace}</span>
          </p>
          <div className={styles.detailTitleRow}>
            <h3 className={styles.detailTitle}>{table.name}</h3>
            {table.status !== 'listed' && (
              <StatusDot tone={statusDisplay.tone} label={statusDisplay.label} />
            )}
            {table.identity === 'pending' && (
              <StatusDot tone={identityDisplay.tone} label={identityDisplay.label} />
            )}
            {table.inUse && <span className={styles.inUseTag}>使用中</span>}
          </div>
        </div>

        {mode === 'select' && onConfirmSelect ? (
          <div className={styles.detailHeaderActions}>
            <Button
              kind="primary"
              size="sm"
              disabled={confirmDisabled || !selectability.selectable}
              onClick={onConfirmSelect}
            >
              {selectActionLabel}
            </Button>
          </div>
        ) : browseActionNodes || canShowAdminSettingsBtn ? (
          <div className={styles.detailHeaderActions}>
            {browseActionNodes}
            {canShowAdminSettingsBtn && (
              <Button kind="secondary" size="sm" onClick={onOpenSettings}>
                表设置
              </Button>
            )}
          </div>
        ) : null}
      </header>

      <div ref={scrollContainerRef} className={styles.detailScroll}>
        <div className={styles.detailBody}>
          {returnToTableId && (
            <div className={styles.replacedNavStrip}>
              <span>正在查看被替换的旧表。</span>
              <Button kind="secondary" size="sm" onClick={onReturnToCurrentTable}>
                返回当前表
              </Button>
            </div>
          )}

          {isListedPending && (
            <div
              role="status"
              className={styles.pendingBanner}
              data-testid="table-pending-identity-banner"
            >
              <div className={styles.pendingBannerContent}>
                {warningMessage ? (
                  <>
                    <p className={styles.pendingBannerReason}>{warningMessage}</p>
                    <p className={styles.bannerText}>
                      {isAdmin
                        ? '读取点已暂停，暂不可选用。'
                        : '读取点已暂停，请联系管理员确认身份。'}
                    </p>
                  </>
                ) : (
                  <p className={styles.pendingBannerReason}>
                    {detail.previousTableId
                      ? '检测到同名新表，读取点已暂停。'
                      : '表身份待确认，读取点已暂停。'}
                    {!isAdmin && '请联系管理员确认身份。'}
                  </p>
                )}
              </div>
              <div className={styles.bannerActions}>
                {!returnToTableId && detail.previousTableId && (
                  <Button
                    kind="ghost"
                    size="sm"
                    onClick={() => onInspectPreviousTable(detail.previousTableId ?? '', table.id)}
                  >
                    查看被替换的旧表
                  </Button>
                )}
                {canConfirm && (
                  <Button kind="secondary" size="sm" onClick={onOpenConfirmIdentity}>
                    确认身份
                  </Button>
                )}
              </div>
            </div>
          )}

          {!isListedPending && !returnToTableId && detail.previousTableId && (
            <div className={styles.replacedNavStrip}>
              <span>已替换同名旧表</span>
              <Button
                kind="ghost"
                size="sm"
                onClick={() => onInspectPreviousTable(detail.previousTableId ?? '', table.id)}
              >
                查看被替换的旧表
              </Button>
            </div>
          )}

          {showUnselectableBanner && selectability.reason && (
            <div
              role="note"
              className={styles.unselectableBanner}
              data-testid="table-unselectable-reason"
            >
              <StatusDot tone="warn" label="当前不可选用" />
              <p className={styles.bannerText}>{selectability.reason}</p>
            </div>
          )}

          {showSeparateWarning && warningMessage && (
            <div role="note" className={styles.warningBanner}>
              <StatusDot tone="warn" label="目录提示" />
              <p className={styles.bannerText}>{warningMessage}</p>
            </div>
          )}

          <TableContextOverview
            mode={mode}
            detail={detail}
            profile={profile}
            mappings={mappings}
            mappingsLoading={mappingsLoading}
            mappingsError={mappingsError}
            browseStatus={browseStatusView}
            highlightedDefinitionId={highlightedMapping?.definitionId ?? null}
            openingDefinitionId={openingDefinitionId}
            onOpenMappingDefinition={mode === 'browse' ? onOpenMappingDefinition : undefined}
            onToggleHighlightDefinition={handleToggleHighlightDefinition}
            onRetryMappings={onRetryMappings}
            onOpenMappingsTab={() => setActiveTab('mappings')}
          />

          <div className={styles.detailTabsBar}>
            <Tabs
              aria-label="表详情内容切换"
              items={detailTabs}
              value={effectiveTab}
              onValueChange={(nextValue) => {
                if (
                  nextValue === 'columns' ||
                  nextValue === 'mappings' ||
                  (nextValue === 'status' && canShowBrowseStatusTab)
                ) {
                  setActiveTab(nextValue);
                }
              }}
            />
          </div>

          {effectiveTab === 'columns' ? (
            <>
              {renderAuthorizedPreview && !hidden && !confirmDisabled &&
                !unusedVerdict.hasReleaseMismatch && !hasMappingsError && mappings?.available &&
                table.status === 'listed' && table.identity === 'confirmed' &&
                renderAuthorizedPreview({
                  table,
                  detail,
                  columns: detail.columns,
                  mappings: mappings.items,
                  selectedCandidateKey,
                })}

              {formattedChanges.length > 0 && (
                <section aria-label="最近结构变化" className={styles.detailSection}>
                  <h4 className={styles.sectionSubTitle}>最近结构变化</h4>
                  <ul className={styles.changeList}>
                    {formattedChanges.map((item) => (
                      <li key={item.key} className={styles.changeItem}>
                        <StatusDot
                          tone={item.tone}
                          label={item.kindLabel}
                          className={styles.compactDot}
                        />
                        <span className={styles.changeSummary}>{item.summary}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {canPickCandidateKey && (
                <TableCandidateKeyBar
                  columns={detail.columns}
                  profile={profile}
                  profileLoading={profileEligible && profileLoading}
                  selectedCandidateKey={selectedCandidateKey}
                  onSelectCandidateKey={onSelectCandidateKey}
                />
              )}

              <TableColumnsSection
                mode={mode}
                canSelectCandidateKey={canPickCandidateKey}
                table={table}
                columns={detail.columns}
                changes={detail.changes}
                mappings={mappings}
                profileEligible={profileEligible}
                profile={profile}
                profileLoading={profileLoading}
                profileSnapshotMismatch={profileSnapshotMismatch}
                profileError={profileError}
                onRetryProfile={onRetryProfile}
                selectedCandidateKey={selectedCandidateKey}
                onSelectCandidateKey={canPickCandidateKey ? onSelectCandidateKey : undefined}
                highlightedMapping={highlightedMapping}
                onClearHighlightedMapping={() => setHighlightedDefinitionId(null)}
              />
            </>
          ) : effectiveTab === 'mappings' ? (
            <TableMappingsSection
              mappings={mappings}
              isLoading={mappingsLoading}
              error={mappingsError}
              onRetry={onRetryMappings}
              highlightedDefinitionId={highlightedMapping?.definitionId ?? null}
              openingDefinitionId={openingDefinitionId}
              onOpenMappingDefinition={mode === 'browse' ? onOpenMappingDefinition : undefined}
              onToggleHighlightDefinition={handleToggleHighlightDefinition}
            />
          ) : requestClient && queryScope ? (
            <TableBrowseStatusPanel
              key={table.id}
              detailRecord={detailRecord}
              mappings={mappings}
              mappingsLoading={mappingsLoading}
              mappingsError={mappingsError}
              requestClient={requestClient}
              queryScope={queryScope}
              domainId={domainId}
              isAdmin={isAdmin}
              onReloadTableDetail={onReloadTableDetail}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}
