// 共享选表器与数据表探索组件：宽容器双栏独立滚动，窄容器原位主从切换并保留返回位置与焦点。
import {
  type ReactElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { TableMapping } from '../api/dataTables';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { EmptyState } from '../ui/EmptyState';
import { GData, IconPlus } from '../ui/icons';
import { ConfirmIdentityDialog } from './ConfirmIdentityDialog';
import {
  type TableBrowseActionContext,
  TableDetailPane,
  type TablePreviewSlotContext,
} from './TableDetailPane';
import { TableListPane } from './TableListPane';
import styles from './TablePicker.module.css';
import { buildTablePickerScopeKey } from './tablePickerStateStore';
import { TableSettingsDialog } from './TableSettingsDialog';
import {
  type TablePickerConnectionTrigger,
  type TableSelectionPayload,
  useTablePickerController,
} from './useTablePickerController';
import type { TableProfileLoader } from './useTablePickerData';

export type {
  TableBrowseActionContext,
  TablePickerConnectionTrigger,
  TableProfileLoader,
  TableSelectionPayload,
};

const COMPACT_LAYOUT_BREAKPOINT = 880;

export interface TablePickerProps {
  mode?: 'browse' | 'select';
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  canRead?: boolean;
  isAdmin?: boolean;
  stateKey?: string;
  inUseFilter?: boolean | null;
  initialConnectionFilter?: TablePickerConnectionTrigger | null;
  onConnectionFilterConsumed?: (token: number) => void;
  initialTableId?: string | null;
  /** 允许重新选用当前对象已经映射的本表，其余已用表仍不可选。 */
  allowedInUseTableId?: string | null;
  /** 可选自定义统计加载器，建模模式可注入复用的 /modeling/proposals 统计替代默认 /profile。 */
  loadProfile?: TableProfileLoader;
  onSelect?: (payload: TableSelectionPayload, candidateKey?: string) => void;
  selectActionLabel?: string;
  /** 浏览模式表详情顶部动作插槽，供所属业务页注入当前表的后续动作。 */
  renderBrowseActions?: (context: TableBrowseActionContext) => ReactNode;
  renderAuthorizedPreview?: (context: TablePreviewSlotContext) => ReactNode;
  /** 浏览模式下打开已发布挂接定义的回调（点击时再按权限与真实类型核实）。 */
  openingDefinitionId?: string | null;
  onOpenMappingDefinition?: (mapping: TableMapping) => void;
  /** 尚未登记任何连接时，在空态原位触发连接登记弹窗。 */
  onRegisterConnection?: () => void;
  onNavigateConnections?: () => void;
  className?: string;
}

interface TablePickerContentProps {
  mode: 'browse' | 'select';
  stateKey: string;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  isAdmin: boolean;
  inUseFilter: boolean | null;
  initialConnectionFilter: TablePickerConnectionTrigger | null;
  onConnectionFilterConsumed?: (token: number) => void;
  initialTableId: string | null;
  allowedInUseTableId: string | null;
  loadProfile?: TableProfileLoader;
  onSelect?: (payload: TableSelectionPayload, candidateKey?: string) => void;
  selectActionLabel: string;
  renderBrowseActions?: (context: TableBrowseActionContext) => ReactNode;
  renderAuthorizedPreview?: (context: TablePreviewSlotContext) => ReactNode;
  openingDefinitionId?: string | null;
  onOpenMappingDefinition?: (mapping: TableMapping) => void;
  onRegisterConnection?: () => void;
  onNavigateConnections?: () => void;
  className?: string;
}

/** 测量选表器容器实际可用宽度；宽度不足时切换为原位主从视图，避免列表将详情顶出首屏。 */
function useCompactPickerLayout(rootRef: RefObject<HTMLDivElement | null>): boolean {
  const [isCompact, setIsCompact] = useState(false);

  useEffect(() => {
    const element = rootRef.current;
    if (!element) {
      return;
    }

    const updateWidth = (width: number): void => {
      // 宽度为 0（例如非布局环境）时保持默认双栏，避免误入窄态
      setIsCompact(width > 0 && width < COMPACT_LAYOUT_BREAKPOINT);
    };

    updateWidth(element.getBoundingClientRect().width);

    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [rootRef]);

  return isCompact;
}

function TablePickerContent({
  mode,
  stateKey,
  requestClient,
  queryScope,
  domainId,
  isAdmin,
  inUseFilter,
  initialConnectionFilter,
  onConnectionFilterConsumed,
  initialTableId,
  allowedInUseTableId,
  loadProfile,
  onSelect,
  selectActionLabel,
  renderBrowseActions,
  renderAuthorizedPreview,
  openingDefinitionId = null,
  onOpenMappingDefinition,
  onRegisterConnection,
  onNavigateConnections,
  className,
}: TablePickerContentProps): ReactElement {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const isCompact = useCompactPickerLayout(rootRef);
  const [focusRestoreTick, setFocusRestoreTick] = useState(0);

  const controller = useTablePickerController({
    mode,
    stateKey,
    requestClient,
    queryScope,
    domainId,
    isAdmin,
    inUseFilter,
    initialConnectionFilter,
    onConnectionFilterConsumed,
    initialTableId,
    allowedInUseTableId,
    loadProfile,
    onSelect,
  });

  const { handleReturnToList } = controller;
  const handleBackToList = useCallback(() => {
    handleReturnToList();
    setFocusRestoreTick((tick) => tick + 1);
  }, [handleReturnToList]);

  const showCompactDetail =
    isCompact && controller.compactPane === 'detail' && Boolean(controller.selectedTableId);
  const hideListPane = showCompactDetail;
  const hideDetailPane = isCompact && !showCompactDetail;

  if (controller.isWholeCatalogEmpty) {
    const emptyMessage = controller.hasNoConnections
      ? isAdmin
        ? '尚未登记数据连接。'
        : '当前尚未登记可用的数据连接。'
      : isAdmin && onNavigateConnections
        ? '暂无数据表，可在连接页同步元数据。'
        : '当前暂无可用的数据表。';

    const emptyAction = controller.hasNoConnections ? (
      isAdmin && onRegisterConnection ? (
        <Button kind="primary" icon={IconPlus} onClick={onRegisterConnection}>
          登记连接
        </Button>
      ) : isAdmin && onNavigateConnections ? (
        <Button kind="primary" onClick={onNavigateConnections}>
          前往连接页
        </Button>
      ) : undefined
    ) : isAdmin && onNavigateConnections ? (
      <Button kind="primary" onClick={onNavigateConnections}>
        前往连接页
      </Button>
    ) : undefined;

    return (
      <div
        ref={rootRef}
        className={cx(styles.pickerRoot, styles.pickerRootEmpty, className)}
        data-testid="table-picker"
        data-picker-mode={mode}
      >
        <EmptyState icon={GData} message={emptyMessage} action={emptyAction} />
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      className={cx(styles.pickerRoot, className)}
      data-testid="table-picker"
      data-picker-mode={mode}
      data-compact-layout={isCompact ? 'true' : 'false'}
    >
      <div
        className={cx(styles.splitLayout, isCompact && styles.splitLayoutCompact)}
      >
        <TableListPane
          mode={mode}
          isAdmin={isAdmin}
          hidden={hideListPane}
          focusRestoreTick={focusRestoreTick}
          getSavedScrollTop={controller.getSavedScrollTop}
          connections={controller.connectionOptions}
          connectionsLoading={controller.connectionsQuery.isPending}
          namespaces={controller.namespaceOptions}
          namespacesLoading={
            Boolean(controller.connectionId) && controller.namespacesQuery.isPending
          }
          namespacesError={controller.namespacesQuery.error}
          selectedConnectionId={controller.connectionId}
          selectedNamespace={controller.namespace}
          searchInput={controller.searchInput}
          isComposing={controller.isComposing}
          tables={controller.tables}
          selectedTableId={controller.selectedTableId}
          hasNoConnections={controller.hasNoConnections}
          isPending={controller.tablesQuery.isPending || controller.isWaitingInitialEmptyCheck}
          isFetching={controller.tablesQuery.isFetching}
          isListStale={controller.isListStale}
          error={controller.tablesQuery.error}
          pageIndex={controller.pageIndex}
          hasNextPage={Boolean(controller.nextCursor)}
          initialScrollTop={controller.initialScrollTop}
          onSearchInputChange={controller.handleSearchInputChange}
          onSearchCompositionStart={controller.handleSearchCompositionStart}
          onSearchCompositionEnd={controller.handleSearchCompositionEnd}
          onSearchSubmit={controller.handleSearchSubmit}
          onConnectionChange={controller.handleConnectionChange}
          onNamespaceChange={controller.handleNamespaceChange}
          onClearFilters={controller.handleClearFilters}
          onRefresh={controller.handleRefreshAll}
          onSelectTable={controller.handleSelectTable}
          onPrevPage={controller.handlePrevPage}
          onNextPage={controller.handleNextPage}
          onResetPage={controller.handleResetPage}
          onScrollTopChange={controller.handleScrollTopChange}
          onRegisterConnection={onRegisterConnection}
          onNavigateConnections={onNavigateConnections}
        />

        <TableDetailPane
          mode={mode}
          isAdmin={isAdmin}
          requestClient={mode === 'browse' ? requestClient : undefined}
          queryScope={mode === 'browse' ? queryScope : undefined}
          domainId={domainId}
          isCompact={isCompact}
          hidden={hideDetailPane}
          selectedTableId={controller.selectedTableId}
          selectedSummary={controller.selectedSummary}
          detailRecord={controller.activeDetailRecord}
          detailLoading={controller.detailLoading}
          detailError={controller.detailQuery.error}
          profileEligible={controller.profileEligible}
          profile={controller.activeProfile}
          profileLoading={controller.profileLoading}
          profileSnapshotMismatch={controller.profileSnapshotMismatch}
          profileError={controller.profileQuery.error}
          mappings={controller.activeMappings}
          mappingsLoading={
            Boolean(controller.selectedTableId) && controller.mappingsQuery.isPending
          }
          mappingsFetching={controller.mappingsQuery.isFetching}
          mappingsError={controller.mappingsQuery.error}
          selectedCandidateKey={controller.selectedCandidateKey}
          returnToTableId={controller.returnToTableId}
          allowedInUseTableId={allowedInUseTableId}
          selectActionLabel={selectActionLabel}
          confirmDisabled={controller.isListStale || controller.detailQuery.isFetching}
          renderBrowseActions={renderBrowseActions}
          renderAuthorizedPreview={renderAuthorizedPreview}
          openingDefinitionId={openingDefinitionId}
          onOpenMappingDefinition={onOpenMappingDefinition}
          onBackToList={handleBackToList}
          onRetryDetail={() => {
            void controller.refetchDetail();
          }}
          onRetryProfile={controller.handleRetryProfile}
          onRetryMappings={() => {
            void controller.refetchMappings();
          }}
          onSelectCandidateKey={controller.handleSelectCandidateKey}
          onConfirmSelect={
            mode === 'select' && onSelect ? controller.handleConfirmSelect : undefined
          }
          onOpenConfirmIdentity={() => {
            if (controller.canConfirmActive) {
              controller.setConfirmDialogOpen(true);
            }
          }}
          onOpenSettings={
            mode === 'browse' && isAdmin
              ? () => {
                  controller.setSettingsDialogOpen(true);
                }
              : undefined
          }
          onReloadTableDetail={controller.handleReloadSelectedTable}
          onInspectPreviousTable={controller.handleInspectPreviousTable}
          onReturnToCurrentTable={controller.handleReturnToCurrentTable}
        />
      </div>

      {isAdmin && (
        <ConfirmIdentityDialog
          open={controller.confirmDialogOpen && controller.canConfirmActive}
          detailRecord={controller.activeDetailRecord}
          requestClient={requestClient}
          onOpenChange={controller.setConfirmDialogOpen}
          onReloadLatest={controller.handleReloadSelectedTable}
          onConfirmed={controller.handleIdentityConfirmed}
        />
      )}

      {mode === 'browse' && isAdmin && (
        <TableSettingsDialog
          open={
            controller.settingsDialogOpen &&
            controller.activeDetailRecord?.data.table.status === 'listed'
          }
          detailRecord={controller.activeDetailRecord}
          requestClient={requestClient}
          queryScope={queryScope}
          domainId={domainId}
          onOpenChange={controller.setSettingsDialogOpen}
          onReloadLatest={controller.handleReloadSelectedTable}
          onSaved={controller.handleSettingsSaved}
        />
      )}
    </div>
  );
}

/** 共享选表器与表探索入口：通过作用域键隔离身份、授权代次、分组、发布、草稿与筛选上下文。 */
export function TablePicker({
  mode: modeProp,
  requestClient,
  queryScope,
  domainId,
  canRead = true,
  isAdmin = false,
  stateKey: stateKeyProp,
  inUseFilter = null,
  initialConnectionFilter = null,
  onConnectionFilterConsumed,
  initialTableId = null,
  allowedInUseTableId = null,
  loadProfile,
  onSelect,
  selectActionLabel = '确认选择此表',
  renderBrowseActions,
  renderAuthorizedPreview,
  openingDefinitionId = null,
  onOpenMappingDefinition,
  onRegisterConnection,
  onNavigateConnections,
  className,
}: TablePickerProps): ReactElement {
  const mode: 'browse' | 'select' = modeProp ?? (onSelect ? 'select' : 'browse');
  const stateKey = stateKeyProp ?? mode;
  const effectiveCanRead = canRead && (isAdmin || Boolean(domainId));

  const scopeKey = useMemo(
    () => buildTablePickerScopeKey(queryScope, stateKey, inUseFilter),
    [inUseFilter, queryScope, stateKey],
  );

  if (!effectiveCanRead) {
    return (
      <div className={cx(styles.pickerRoot, styles.pickerRootEmpty, className)}>
        <EmptyState icon={GData} message="当前分组下没有查看数据表的权限。" />
      </div>
    );
  }

  return (
    <TablePickerContent
      key={scopeKey}
      mode={mode}
      stateKey={stateKey}
      requestClient={requestClient}
      queryScope={queryScope}
      domainId={domainId}
      isAdmin={isAdmin}
      inUseFilter={inUseFilter}
      initialConnectionFilter={initialConnectionFilter}
      onConnectionFilterConsumed={onConnectionFilterConsumed}
      initialTableId={initialTableId}
      allowedInUseTableId={allowedInUseTableId}
      loadProfile={loadProfile}
      onSelect={onSelect}
      selectActionLabel={selectActionLabel}
      renderBrowseActions={renderBrowseActions}
      renderAuthorizedPreview={renderAuthorizedPreview}
      openingDefinitionId={openingDefinitionId}
      onOpenMappingDefinition={onOpenMappingDefinition}
      onRegisterConnection={onRegisterConnection}
      onNavigateConnections={onNavigateConnections}
      className={className}
    />
  );
}
