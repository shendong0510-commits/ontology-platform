// 从表建对象向导第 2 步：以紧凑单表确认属性、主键、标题、业务粒度与真实样本统计，按需展开跳过列与扩展表。
import { Fragment, type ReactElement, useMemo, useState } from 'react';
import type {
  DataProfile,
  DataTableDetail,
  ObjectProposal,
  SourceColumn,
} from '../../../shared/api/definitions';
import type { ParsedProblem } from '../../../shared/api/requests';
import {
  getSourceColumnPrimaryKeyEligibility,
  mapSourceColumnBaseType,
  matchColumnProfile,
} from '../../../shared/data-assets';
import { suggestApiName } from '../../../shared/reusable';
import {
  Button,
  cx,
  ErrorNotice,
  IconAlertCircle,
  IconChevronDown,
  IconChevronRight,
  IconPlus,
  IconRefresh,
  Input,
  Select,
  type SelectOption,
  StatusDot,
  Switch,
} from '../../../shared/ui';
import {
  canChangeObjectPrimaryKey,
  getPrimaryKeyEligibility,
  getTitleEligibility,
  PROPERTY_BASE_TYPE_LABELS,
  type PropertyBaseType,
  validatePropertyApiName,
} from '../model/draftModel';
import { ExtensionTablesPanel } from './ExtensionTablesPanel';
import {
  buildDraftFromWizardState,
  formatMainKeySampleStatus,
  type MappingWizardState,
  resolveEffectiveGrain,
  type WizardCommitValidation,
  type WizardMappingProperty,
} from './mappingModel';
import type { ExtensionPreviewEntry } from './useTableMappingWizard';
import styles from './TableMappingWizard.module.css';

export interface TableKeyStepProps {
  state: MappingWizardState;
  proposal: ObjectProposal | null;
  proposalLoading: boolean;
  proposalError: ParsedProblem | null;
  onRetryProposal: () => void;
  mainProfile: DataProfile | null;
  titlePreviewTitles?: readonly string[];
  validation: WizardCommitValidation;
  reviewLoading: boolean;
  reviewError: ParsedProblem | null;
  onRetryReview: () => void;
  onChangeMainTable: () => void;
  onGrainChange: (grain: string) => void;
  onPrimaryKeyChange: (rowKey: string | null) => void;
  onTitleChange: (rowKey: string | null) => void;
  onUpdateProperty: (
    rowKey: string,
    updater: (prop: WizardMappingProperty) => WizardMappingProperty,
  ) => void;
  onTogglePropertySelected: (rowKey: string, selected: boolean) => void;
  onAddActionProperty: () => void;
  onRemoveActionProperty: (rowKey: string) => void;
  onBindPropertyToColumn: (rowKey: string, tableId: string, column: SourceColumn) => void;
  onConvertPropertyToAction: (rowKey: string) => void;
  onAcceptRenamedColumn: (rowKey: string) => void;
  onSelectAllSupportedColumns: (selected: boolean) => void;
  // 扩展表相关属性透传
  extensionsPanelOpen: boolean;
  onToggleExtensionsPanel: (open: boolean) => void;
  canQueryExtensions: boolean;
  extSearchInput: string;
  onExtSearchChange: (value: string) => void;
  extCandidates: readonly DataTableDetail[];
  extLoading: boolean;
  extError: ParsedProblem | null;
  extPageIndex: number;
  extHasNextPage: boolean;
  extHasPrevPage: boolean;
  onNextExtPage: () => void;
  onPrevExtPage: () => void;
  onRetryExtCandidates: () => void;
  extensionPreviews: Readonly<Record<string, ExtensionPreviewEntry>>;
  onPreviewExtensionKey: (extDetail: DataTableDetail, keyColumn: SourceColumn) => void;
  onAddExtension: (extDetail: DataTableDetail, keyColumn: SourceColumn) => void;
  onRemoveExtension: (extensionTableId: string) => void;
  extensionReviewErrors: Readonly<Record<string, ParsedProblem>>;
  onRetryExtensionReview: (extensionTableId: string) => void;
}

const BASE_TYPE_LABELS: Record<string, string> = PROPERTY_BASE_TYPE_LABELS;

const EDITABLE_PROPERTY_TYPE_OPTIONS: readonly SelectOption<string>[] = [
  { value: 'string', label: PROPERTY_BASE_TYPE_LABELS.string },
  { value: 'integer', label: PROPERTY_BASE_TYPE_LABELS.integer },
  { value: 'decimal', label: PROPERTY_BASE_TYPE_LABELS.decimal },
  { value: 'boolean', label: PROPERTY_BASE_TYPE_LABELS.boolean },
  { value: 'date', label: PROPERTY_BASE_TYPE_LABELS.date },
  { value: 'timestamp', label: PROPERTY_BASE_TYPE_LABELS.timestamp },
];

interface BindableColumnOption {
  readonly value: string;
  readonly tableId: string;
  readonly tableLabel: string;
  readonly column: SourceColumn;
  readonly baseType: PropertyBaseType | null;
}

/** 渲染向导第 3 步：单表确认属性名、API 名、类型、主键与标题，并展示业务粒度、真实样本与按需扩展能力。 */
export function TableKeyStep({
  state,
  proposal,
  proposalLoading,
  proposalError,
  onRetryProposal,
  mainProfile,
  titlePreviewTitles = [],
  validation,
  reviewLoading,
  reviewError,
  onRetryReview,
  onChangeMainTable,
  onGrainChange,
  onPrimaryKeyChange,
  onTitleChange,
  onUpdateProperty,
  onTogglePropertySelected,
  onAddActionProperty,
  onRemoveActionProperty,
  onBindPropertyToColumn,
  onConvertPropertyToAction,
  onAcceptRenamedColumn,
  onSelectAllSupportedColumns,
  extensionsPanelOpen,
  onToggleExtensionsPanel,
  canQueryExtensions,
  extSearchInput,
  onExtSearchChange,
  extCandidates,
  extLoading,
  extError,
  extPageIndex,
  extHasNextPage,
  extHasPrevPage,
  onNextExtPage,
  onPrevExtPage,
  onRetryExtCandidates,
  extensionPreviews,
  onPreviewExtensionKey,
  onAddExtension,
  onRemoveExtension,
  extensionReviewErrors,
  onRetryExtensionReview,
}: TableKeyStepProps): ReactElement {
  const [propFilter, setPropFilter] = useState('');
  const [apiNamesOpen, setApiNamesOpen] = useState(false);
  const [remappingRowKey, setRemappingRowKey] = useState<string | null>(null);
  const [tzRowKey, setTzRowKey] = useState<string | null>(null);
  const [skippedExpanded, setSkippedExpanded] = useState(false);

  const candidateDraft = useMemo(() => buildDraftFromWizardState(state), [state]);
  const isPublished = Boolean(state.existingBaseDraft?.isPublished);
  const canChangePk = state.existingBaseDraft
    ? canChangeObjectPrimaryKey(state.existingBaseDraft)
    : { eligible: true, reason: null };

  const mainTableId = state.mainTableBinding?.tableId ?? null;
  const mainTableDetail = state.mainTableDetail;
  const hasExtensions = state.extensions.length > 0;
  const hasSnapshot = Boolean(mainTableDetail?.table.snapshotId?.trim());

  const selectedPkProp = useMemo(
    () => state.properties.find((prop) => prop.rowKey === state.primaryKeyRowKey) ?? null,
    [state.primaryKeyRowKey, state.properties],
  );

  const mainColumnProps = useMemo(
    () =>
      state.properties.filter(
        (prop) => prop.origin === 'main-column' && prop.columnBinding?.tableId === mainTableId,
      ),
    [mainTableId, state.properties],
  );

  const extensionNameByTableId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ext of state.extensions) {
      map.set(ext.table.tableId, ext.table.name);
    }
    return map;
  }, [state.extensions]);

  // 全部可用于绑定或改映射的主表及扩展表支持列
  const bindableColumns = useMemo<BindableColumnOption[]>(() => {
    const list: BindableColumnOption[] = [];
    if (mainTableDetail) {
      const mainId = mainTableDetail.table.id;
      const mainLabel = hasExtensions
        ? `主表 · ${mainTableDetail.table.name}`
        : mainTableDetail.table.name;
      for (const col of mainTableDetail.columns) {
        if (!col.supported) {
          continue;
        }
        list.push({
          value: `${mainId}::${col.fieldId ?? col.name}`,
          tableId: mainId,
          tableLabel: mainLabel,
          column: col,
          baseType: mapSourceColumnBaseType(col),
        });
      }
    }
    for (const ext of state.extensions) {
      if (!ext.detail) {
        continue;
      }
      const extId = ext.detail.table.id;
      const extLabel = `扩展表 · ${ext.detail.table.name}`;
      for (const col of ext.detail.columns) {
        if (!col.supported) {
          continue;
        }
        list.push({
          value: `${extId}::${col.fieldId ?? col.name}`,
          tableId: extId,
          tableLabel: extLabel,
          column: col,
          baseType: mapSourceColumnBaseType(col),
        });
      }
    }
    return list;
  }, [hasExtensions, mainTableDetail, state.extensions]);

  // 合并建议与表结构中的非支持跳过列
  const skippedColumns = useMemo<SourceColumn[]>(() => {
    const map = new Map<string, SourceColumn>();
    for (const col of mainTableDetail?.columns ?? []) {
      if (!col.supported) {
        map.set(typeof col.fieldId === 'number' ? `f:${col.fieldId}` : `n:${col.name}`, col);
      }
    }
    for (const col of proposal?.skipped ?? []) {
      map.set(typeof col.fieldId === 'number' ? `f:${col.fieldId}` : `n:${col.name}`, col);
    }
    return Array.from(map.values());
  }, [mainTableDetail?.columns, proposal?.skipped]);

  // 未选定主键时提取可点击的主表候选主键列
  const quickKeyCandidates = useMemo(() => {
    if (!canChangePk.eligible || state.primaryKeyRowKey) {
      return [];
    }
    const names = proposal?.keyCandidates ?? [];
    const seen = new Set<string>();
    const result: Array<{
      rowKey: string;
      label: string;
      hasSampleAnomaly: boolean;
    }> = [];
    for (const colName of names) {
      if (seen.has(colName)) {
        continue;
      }
      seen.add(colName);
      const prop = mainColumnProps.find((p) => p.columnBinding?.name === colName);
      if (!prop || !prop.columnBinding) {
        continue;
      }
      const eligible =
        !prop.sensitive &&
        (prop.baseType === 'string' || prop.baseType === 'integer') &&
        prop.review?.status !== 'typeChanged' &&
        prop.review?.status !== 'recreated' &&
        prop.review?.status !== 'removed' &&
        prop.review?.status !== 'unsupported';
      if (!eligible) {
        continue;
      }
      let hasSampleAnomaly = false;
      if (mainProfile && mainProfile.rows > 0 && mainTableDetail) {
        const srcCol = mainTableDetail.columns.find((c) =>
          typeof prop.columnBinding?.fieldId === 'number'
            ? c.fieldId === prop.columnBinding.fieldId
            : c.name === colName,
        );
        const stats = srcCol ? matchColumnProfile(srcCol, mainProfile) : null;
        if (stats && (stats.nulls > 0 || stats.blanks > 0 || stats.distinct < mainProfile.rows)) {
          hasSampleAnomaly = true;
        }
      }
      result.push({ rowKey: prop.rowKey, label: colName, hasSampleAnomaly });
    }
    return result;
  }, [
    canChangePk.eligible,
    mainColumnProps,
    mainProfile,
    mainTableDetail,
    proposal?.keyCandidates,
    state.primaryKeyRowKey,
  ]);

  const eligiblePkColumnProps = useMemo(
    () =>
      mainColumnProps.filter(
        (prop) =>
          !prop.sensitive &&
          (prop.baseType === 'string' || prop.baseType === 'integer') &&
          prop.review?.status !== 'typeChanged' &&
          prop.review?.status !== 'recreated' &&
          prop.review?.status !== 'removed' &&
          prop.review?.status !== 'unsupported',
      ),
    [mainColumnProps],
  );

  // 既有手工或已发布主键尚未绑定新主表列时的就地重绑定选项
  const rebindPkOptions = useMemo<SelectOption<string>[]>(() => {
    if (!selectedPkProp || selectedPkProp.origin !== 'unmapped-existing' || !mainTableDetail) {
      return [];
    }
    const requiredType =
      isPublished && (selectedPkProp.baseType === 'string' || selectedPkProp.baseType === 'integer')
        ? selectedPkProp.baseType
        : null;

    return mainTableDetail.columns
      .filter((col) => col.supported)
      .map((col) => {
        const pkCheck = getSourceColumnPrimaryKeyEligibility(col);
        const colType = mapSourceColumnBaseType(col);
        const typeMismatch = requiredType !== null && colType !== requiredType;
        const disabled = !pkCheck.eligible || typeMismatch;
        const reason = !pkCheck.eligible
          ? pkCheck.reason
          : requiredType !== null && colType !== requiredType
            ? `需保持原主键类型（${BASE_TYPE_LABELS[requiredType]}）`
            : `${colType ? BASE_TYPE_LABELS[colType] : ''} · ${col.nativeType}`;
        return {
          value: col.name,
          label: col.name,
          description: reason ?? col.nativeType,
          disabled,
        };
      });
  }, [isPublished, mainTableDetail, selectedPkProp]);

  const selectedPkSourceColumn = useMemo<SourceColumn | null>(() => {
    if (!selectedPkProp?.columnBinding || !mainTableDetail) {
      return null;
    }
    const binding = selectedPkProp.columnBinding;
    if (typeof binding.fieldId === 'number') {
      const byId = mainTableDetail.columns.find((col) => col.fieldId === binding.fieldId);
      if (byId) {
        return byId;
      }
    }
    return mainTableDetail.columns.find((col) => col.name === binding.name) ?? null;
  }, [mainTableDetail, selectedPkProp?.columnBinding]);

  const mainKeySample = useMemo(
    () => formatMainKeySampleStatus(selectedPkSourceColumn, mainProfile),
    [mainProfile, selectedPkSourceColumn],
  );

  const mainKeyBaseType: 'string' | 'integer' | null =
    selectedPkProp &&
    selectedPkProp.origin === 'main-column' &&
    (selectedPkProp.baseType === 'string' || selectedPkProp.baseType === 'integer')
      ? selectedPkProp.baseType
      : null;

  const filteredProperties = useMemo(() => {
    const q = propFilter.trim().toLowerCase();
    if (!q) {
      return state.properties;
    }
    return state.properties.filter((prop) => {
      const colName = prop.columnBinding?.name.toLowerCase() ?? '';
      return (
        colName.includes(q) ||
        prop.name.toLowerCase().includes(q) ||
        prop.apiName.toLowerCase().includes(q)
      );
    });
  }, [propFilter, state.properties]);

  const effectiveGrain = useMemo(() => resolveEffectiveGrain(state), [state]);
  const hasPrimaryKey = Boolean(state.primaryKeyRowKey);
  const showGrainInput = hasPrimaryKey || Boolean(state.userEditedGrain && state.grain.trim());

  const stepBlockingMessages = useMemo(() => {
    const items = validation.blockingItems
      .filter((item) => item.step === 'properties')
      .map((item) => item.message);
    // 尚未选择主键时由单次“选择主键”引导处理，实际选择非法或存在其他校验错误时再报错
    if (!state.primaryKeyRowKey) {
      return items.filter((msg) => msg !== '请先指定一个主表文本或整数列作为主键。');
    }
    return items;
  }, [state.primaryKeyRowKey, validation.blockingItems]);

  const selectedCount = useMemo(
    () => state.properties.filter((prop) => prop.selected).length,
    [state.properties],
  );

  const apiNameErrors = useMemo(() => {
    const errors = new Map<string, string>();
    for (const prop of candidateDraft.properties) {
      const error = validatePropertyApiName(candidateDraft.properties, prop.rowKey);
      if (error) errors.set(prop.rowKey, error);
    }
    return errors;
  }, [candidateDraft.properties]);
  const showApiNames = apiNamesOpen || apiNameErrors.size > 0;
  const showToolbarFilter = state.properties.length > 8 || propFilter.trim().length > 0;
  const showRemapTrigger = hasExtensions || state.mode !== 'create';

  return (
    <div className={styles.stepContent} data-testid="mapping-step-properties">
      {/* 来源简条与列操作条 */}
      <div className={styles.propHeaderBar}>
        <div className={styles.propSourceSummary}>
          {state.mainTableBinding && (
            <>
              <code className={styles.sourceCode}>
                {state.mainTableBinding.namespace}.{state.mainTableBinding.name}
              </code>
              <span className={styles.sourceMeta}>
                {reviewLoading && !mainTableDetail
                  ? '正在读取表结构…'
                  : `已选 ${selectedCount}/${state.properties.length} 项`}
              </span>
              <button
                type="button"
                className={styles.inlineLink}
                onClick={onChangeMainTable}
              >
                换表
              </button>
            </>
          )}
        </div>

        <div className={styles.propToolbarActions}>
          {showToolbarFilter && (
            <Input
              size="sm"
              value={propFilter}
              onChange={(event) => setPropFilter(event.target.value)}
              placeholder="筛选列"
              aria-label="筛选属性列"
              wrapperClassName={styles.propFilterInput}
            />
          )}
          {showToolbarFilter && (
            <>
              <Button
                kind="ghost"
                size="sm"
                onClick={() => onSelectAllSupportedColumns(true)}
              >
                全选
              </Button>
              <Button
                kind="ghost"
                size="sm"
                onClick={() => onSelectAllSupportedColumns(false)}
              >
                仅留关键列
              </Button>
            </>
          )}
          <Button
            kind="ghost"
            size="sm"
            aria-expanded={showApiNames}
            disabled={apiNameErrors.size > 0}
            onClick={() => setApiNamesOpen(!showApiNames)}
          >
            {showApiNames ? '隐藏 API 名' : '显示 API 名'}
          </Button>
          <Button
            kind="ghost"
            size="sm"
            icon={IconPlus}
            onClick={onAddActionProperty}
          >
            行动属性
          </Button>
        </div>
      </div>

      {reviewError && (
        <ErrorNotice
          message={reviewError.title}
          requestId={reviewError.requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryReview}>
              重试读取表结构
            </Button>
          }
        />
      )}

      {!canChangePk.eligible && (
        <p className={styles.mutedText}>
          {canChangePk.reason ?? '已发布对象类型不可更换主键。'}
        </p>
      )}

      {selectedPkProp?.origin === 'unmapped-existing' && mainTableDetail && (
        <div className={styles.pkRebindBox}>
          <div className={styles.pkRebindTitle}>
            既有主键「{selectedPkProp.name || selectedPkProp.apiName || '未命名'}」尚未绑定主表列
          </div>
          <Select
            aria-label="为既有主键选择主表列"
            options={rebindPkOptions}
            value={null}
            placeholder="选择主表列绑定为原主键"
            onValueChange={(colName) => {
              if (!colName) {
                return;
              }
              const col = mainTableDetail.columns.find((c) => c.name === colName);
              if (col) {
                onBindPropertyToColumn(selectedPkProp.rowKey, mainTableDetail.table.id, col);
              }
            }}
          />
        </div>
      )}

      {/* 属性与键/标题确认表 */}
      <div className={styles.propTableWrap}>
        <table className={styles.propTable}>
          <thead>
            <tr>
              <th className={styles.colCheck} aria-label="包含" />
              <th className={styles.colSource}>源字段</th>
              <th className={styles.colName}>显示名称</th>
              {showApiNames && <th className={styles.colApi}>API 名</th>}
              <th className={styles.colType}>类型</th>
              <th className={styles.colRadio}>主键 *</th>
              <th className={styles.colRadio}>标题</th>
            </tr>
          </thead>
          <tbody data-testid="mapping-properties-list">
            {filteredProperties.map((prop) => {
              const isPk = prop.rowKey === state.primaryKeyRowKey;
              const isTitle = prop.rowKey === state.titleRowKey;
              const colLabel = prop.columnBinding?.name || prop.name || '未命名属性';
              const selectionLocked =
                isPk ||
                Boolean(prop.isPublished) ||
                prop.origin === 'action' ||
                prop.origin === 'unmapped-existing';

              const propApiError = apiNameErrors.get(prop.rowKey);

              const editableCandidate = candidateDraft.properties.find(
                (p) => p.rowKey === prop.rowKey,
              ) ?? {
                rowKey: prop.rowKey,
                stableId: prop.stableId,
                status: prop.status,
                isPublished: prop.isPublished,
                name: prop.name,
                apiName: prop.apiName,
                description: prop.description,
                baseType: prop.baseType,
                sourceKind:
                  prop.origin === 'action'
                    ? ('action' as const)
                    : prop.columnBinding
                      ? ('column' as const)
                      : ('' as const),
                sourceRequired: prop.sourceRequired,
                columnBinding: prop.columnBinding,
                role: prop.role,
                unitFixed: prop.unitFixed,
                displayFormat: prop.displayFormat,
                visibility: prop.visibility,
                searchable: prop.searchable,
                filterable: prop.filterable,
                aggregatable: prop.aggregatable,
                sensitive: prop.sensitive,
              };

              const pkCheck = getPrimaryKeyEligibility(candidateDraft, editableCandidate);
              const reviewBlocksPk = Boolean(
                prop.review &&
                  (prop.review.status === 'typeChanged' ||
                    prop.review.status === 'recreated' ||
                    prop.review.status === 'removed' ||
                    prop.review.status === 'unsupported'),
              );
              const pkSelectable = canChangePk.eligible && pkCheck.eligible && !reviewBlocksPk;
              const pkDisabledReason = !canChangePk.eligible
                ? (canChangePk.reason ?? '已发布对象不可更换主键')
                : reviewBlocksPk
                  ? (prop.review?.message ?? '列结构待复核')
                  : pkCheck.reason;

              const titleCheck = getTitleEligibility(editableCandidate);

              const needsManualColumnPick =
                prop.origin === 'unmapped-existing' ||
                Boolean(
                  prop.review &&
                    (prop.review.status === 'typeChanged' ||
                      prop.review.status === 'recreated' ||
                      prop.review.status === 'removed' ||
                      prop.review.status === 'unsupported'),
                );
              const isRemapExpanded = !needsManualColumnPick && remappingRowKey === prop.rowKey;
              const showColumnRebindBar = needsManualColumnPick || isRemapExpanded;
              const isTimestampCol =
                prop.selected && prop.baseType === 'timestamp' && Boolean(prop.columnBinding);
              const isTzExpanded =
                isTimestampCol &&
                (tzRowKey === prop.rowKey || Boolean(prop.columnBinding?.sourceTimezone?.trim()));
              const hasRenamedReview = prop.review?.status === 'renamed';
              const hasReviewIssue = Boolean(prop.review && prop.review.status !== 'ok');

              const compatibleColumnOptions: SelectOption<string>[] = showColumnRebindBar
                ? bindableColumns.map((opt) => {
                    const lockedTypeMismatch =
                      Boolean(prop.isPublished) &&
                      Boolean(prop.baseType) &&
                      opt.baseType !== prop.baseType;
                    return {
                      value: opt.value,
                      label: `${opt.column.name}（${opt.tableLabel}）`,
                      description: lockedTypeMismatch
                        ? `已发布属性需保持 ${BASE_TYPE_LABELS[prop.baseType] ?? prop.baseType} 类型`
                        : `${opt.baseType ? BASE_TYPE_LABELS[opt.baseType] : ''} · ${opt.column.nativeType}`,
                      disabled: lockedTypeMismatch,
                    };
                  })
                : [];

              const currentBoundOptValue = prop.columnBinding
                ? `${prop.columnBinding.tableId}::${prop.columnBinding.fieldId ?? prop.columnBinding.name}`
                : null;

              const isActionProp = prop.origin === 'action';
              const hasSubRow =
                hasRenamedReview || showColumnRebindBar || isTzExpanded || isActionProp;

              return (
                <Fragment key={prop.rowKey}>
                  <tr
                    className={cx(
                      !prop.selected && styles.propRowOff,
                      hasReviewIssue && styles.propRowWarn,
                    )}
                  >
                    <td className={styles.colCheck}>
                      <input
                        type="checkbox"
                        checked={prop.selected}
                        disabled={selectionLocked}
                        aria-label={`包含 ${colLabel}`}
                        onChange={(event) =>
                          onTogglePropertySelected(prop.rowKey, event.target.checked)
                        }
                      />
                    </td>

                    <td className={styles.colSource}>
                      <div className={styles.sourceCellInner}>
                        {prop.origin === 'extension-column' && (
                          <span className={styles.sourceBadge}>
                            {extensionNameByTableId.get(prop.columnBinding?.tableId ?? '') ?? '扩展'}
                          </span>
                        )}
                        {prop.columnBinding ? (
                          <code
                            className={styles.colCode}
                            title={prop.columnBinding.nativeType}
                          >
                            {prop.columnBinding.name}
                          </code>
                        ) : prop.origin === 'action' ? (
                          <span className={styles.sourceMuted}>行动填写</span>
                        ) : (
                          <span className={styles.sourceWarn}>待绑定列</span>
                        )}
                        {prop.selected &&
                          !needsManualColumnPick &&
                          showRemapTrigger &&
                          bindableColumns.length > 0 && (
                            <button
                              type="button"
                              className={styles.inlineLink}
                              onClick={() =>
                                setRemappingRowKey((curr) =>
                                  curr === prop.rowKey ? null : prop.rowKey,
                                )
                              }
                            >
                              {isRemapExpanded ? '收起' : '改映射'}
                            </button>
                          )}
                        {isTimestampCol && !isTzExpanded && (
                          <button
                            type="button"
                            className={styles.inlineLink}
                            onClick={() => setTzRowKey(prop.rowKey)}
                          >
                            时区
                          </button>
                        )}
                      </div>
                    </td>

                    <td className={styles.colName}>
                      <input
                        type="text"
                        className={styles.cellInput}
                        aria-label={`显示名称 ${colLabel}`}
                        value={prop.name}
                        disabled={!prop.selected}
                        placeholder="显示名称"
                        onChange={(event) => {
                          const value = event.target.value;
                          const otherApiNames = state.properties
                            .filter((item) => item.rowKey !== prop.rowKey)
                            .map((item) => item.apiName);
                          onUpdateProperty(prop.rowKey, (prev) => {
                            const shouldAutoApi =
                              prev.origin === 'action' && !prev.userEditedApiName &&
                              prev.status !== 'active' && prev.status !== 'deprecated';
                            const nextApiName = shouldAutoApi
                              ? value.trim()
                                ? suggestApiName(value, {
                                    style: 'camel',
                                    fallbackPrefix: 'prop',
                                    existingNames: otherApiNames,
                                  })
                                : ''
                              : prev.apiName;
                            return {
                              ...prev,
                              name: value,
                              apiName: nextApiName,
                              userEditedName: true,
                            };
                          });
                        }}
                      />
                    </td>

                    {showApiNames && (
                      <td className={styles.colApi}>
                        <input
                          type="text"
                          className={cx(
                            styles.cellInput,
                            styles.cellInputMono,
                            propApiError && styles.cellInputInvalid,
                          )}
                          aria-label={`API 名 ${colLabel}`}
                          aria-invalid={propApiError ? true : undefined}
                          value={prop.apiName}
                          disabled={!prop.selected || prop.status === 'active' || prop.status === 'deprecated'}
                          placeholder="自动生成"
                          title={propApiError}
                          onFocus={() => setApiNamesOpen(true)}
                          onChange={(event) => {
                            const value = event.target.value;
                            onUpdateProperty(prop.rowKey, (prev) => ({
                              ...prev,
                              apiName: value,
                              userEditedApiName: value.trim().length > 0,
                            }));
                          }}
                        />
                        {propApiError && (
                          <div className={styles.cellError} role="alert">
                            {propApiError}
                          </div>
                        )}
                      </td>
                    )}

                    <td className={styles.colType}>
                      <div className={styles.typeCellInner}>
                        {prop.origin === 'action' ||
                        (prop.origin === 'unmapped-existing' && !prop.isPublished) ? (
                          <Select
                            size="sm"
                            aria-label={`类型 ${colLabel}`}
                            options={EDITABLE_PROPERTY_TYPE_OPTIONS}
                            value={prop.baseType || null}
                            disabled={Boolean(prop.isPublished)}
                            placeholder="类型"
                            onValueChange={(nextType) => {
                              if (!nextType) {
                                return;
                              }
                              onUpdateProperty(prop.rowKey, (prev) => ({
                                ...prev,
                                baseType: nextType as PropertyBaseType,
                              }));
                            }}
                          />
                        ) : (
                          <span
                            className={styles.typeText}
                            title={prop.columnBinding?.nativeType}
                          >
                            {BASE_TYPE_LABELS[prop.baseType] ?? (prop.baseType || '—')}
                          </span>
                        )}
                      </div>
                    </td>

                    <td className={styles.colRadio}>
                      <input
                        type="radio"
                        name="wizard-primary-key"
                        aria-label={`设为主键 ${colLabel}`}
                        checked={isPk}
                        disabled={!pkSelectable}
                        title={pkDisabledReason ?? undefined}
                        onChange={() => onPrimaryKeyChange(prop.rowKey)}
                      />
                    </td>

                    <td className={styles.colRadio}>
                      <input
                        type="radio"
                        name="wizard-title-prop"
                        aria-label={`设为标题 ${colLabel}`}
                        checked={isTitle}
                        disabled={!titleCheck.eligible}
                        title={titleCheck.reason ?? undefined}
                        onChange={() => onTitleChange(prop.rowKey)}
                      />
                    </td>
                  </tr>

                  {hasSubRow && (
                    <tr className={styles.propSubTr}>
                      <td colSpan={showApiNames ? 7 : 6}>
                        <div className={styles.propSubBody}>
                          {hasRenamedReview && prop.review && (
                            <div className={styles.propReviewBar}>
                              <span className={styles.propReviewText}>{prop.review.message}</span>
                              <Button
                                kind="secondary"
                                size="sm"
                                onClick={() => onAcceptRenamedColumn(prop.rowKey)}
                              >
                                更新为新列名
                              </Button>
                            </div>
                          )}

                          {showColumnRebindBar && (
                            <div className={styles.propReviewBar}>
                              {prop.review?.message && (
                                <span className={styles.propReviewText}>
                                  {prop.review.message}
                                </span>
                              )}
                              <div className={styles.propRebindControls}>
                                <Select
                                  size="sm"
                                  aria-label={`为 ${colLabel} 选择来源列`}
                                  options={compatibleColumnOptions}
                                  value={
                                    currentBoundOptValue &&
                                    compatibleColumnOptions.some(
                                      (o) => o.value === currentBoundOptValue,
                                    )
                                      ? currentBoundOptValue
                                      : null
                                  }
                                  placeholder={hasExtensions ? '选择主表或扩展表列' : '选择对应列'}
                                  onValueChange={(val) => {
                                    if (!val) {
                                      return;
                                    }
                                    const matched = bindableColumns.find(
                                      (item) => item.value === val,
                                    );
                                    if (matched) {
                                      onBindPropertyToColumn(
                                        prop.rowKey,
                                        matched.tableId,
                                        matched.column,
                                      );
                                      setRemappingRowKey(null);
                                    }
                                  }}
                                  className={styles.rebindSelect}
                                />
                                {!prop.isPublished && prop.origin !== 'action' && (
                                  <Button
                                    kind="secondary"
                                    size="sm"
                                    onClick={() => {
                                      onConvertPropertyToAction(prop.rowKey);
                                      setRemappingRowKey(null);
                                    }}
                                  >
                                    改为行动填写
                                  </Button>
                                )}
                              </div>
                            </div>
                          )}

                          {isActionProp && (
                            <div className={styles.propTzRow}>
                              <Switch
                                checked={Boolean(prop.sourceRequired)}
                                label="行动必填"
                                onCheckedChange={(checked) =>
                                  onUpdateProperty(prop.rowKey, (prev) => ({
                                    ...prev,
                                    sourceRequired: checked,
                                  }))
                                }
                              />
                              {!prop.stableId && (
                                <button
                                  type="button"
                                  className={styles.inlineLinkDanger}
                                  onClick={() => onRemoveActionProperty(prop.rowKey)}
                                >
                                  删除行动属性
                                </button>
                              )}
                            </div>
                          )}

                          {isTzExpanded && prop.columnBinding && (
                            <div className={styles.propTzRow}>
                              <span className={styles.subRowLabel}>源端时区</span>
                              <Input
                                size="sm"
                                aria-label={`${colLabel} 源端时区`}
                                value={prop.columnBinding.sourceTimezone ?? ''}
                                placeholder="如 UTC，留空沿用表设置"
                                wrapperClassName={styles.timezoneInput}
                                onChange={(event) => {
                                  const tz = event.target.value;
                                  onUpdateProperty(prop.rowKey, (prev) => {
                                    if (!prev.columnBinding) {
                                      return prev;
                                    }
                                    return {
                                      ...prev,
                                      columnBinding: {
                                        ...prev.columnBinding,
                                        sourceTimezone: tz || undefined,
                                      },
                                    };
                                  });
                                }}
                              />
                              {!prop.columnBinding.sourceTimezone?.trim() && (
                                <button
                                  type="button"
                                  className={styles.inlineLink}
                                  onClick={() => setTzRowKey(null)}
                                >
                                  收起
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 业务粒度与样本摘要区：选定主键前仅保留一次主键选择引导，选定后展示粒度与真实样本 */}
      <div className={styles.grainCard}>
        {showGrainInput && (
          <div className={styles.grainRow}>
            <input
              type="text"
              className={styles.grainInput}
              name="wizardGrain"
              aria-label="一条记录代表什么"
              value={effectiveGrain}
              placeholder="每行代表一条记录，用主键区分"
              onChange={(event) => onGrainChange(event.target.value)}
            />
          </div>
        )}

        {!hasPrimaryKey ? (
          proposalError ? (
            <ErrorNotice
              message={proposalError.title}
              requestId={proposalError.requestId ?? undefined}
              action={
                <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryProposal}>
                  重试统计
                </Button>
              }
            />
          ) : proposalLoading && !mainProfile ? (
            <div className={styles.grainMeta} role="status">
              <StatusDot tone="idle" label="正在读取样本统计…" />
            </div>
          ) : mainTableDetail && eligiblePkColumnProps.length === 0 ? (
            <div className={styles.pkEmptyGuide}>
              <span>当前主表没有可作为主键的文本或整数列，请更换主表或在源表补充标识列。</span>
              <Button kind="secondary" size="sm" onClick={onChangeMainTable}>
                更换主表
              </Button>
            </div>
          ) : quickKeyCandidates.length > 0 ? (
            <div className={styles.pkPromptRow}>
              <span className={styles.pkPromptLabel}>选择主键</span>
              <div className={styles.candidateGrid}>
                {quickKeyCandidates.map((item) => (
                  <button
                    key={item.rowKey}
                    type="button"
                    className={styles.candidateChip}
                    onClick={() => onPrimaryKeyChange(item.rowKey)}
                  >
                    <span className={styles.mono}>{item.label}</span>
                    {item.hasSampleAnomaly && (
                      <span className={styles.candidateWarnTag}>样本异常</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className={styles.pkPromptRow}>
              <span className={styles.pkPromptLabel}>选择主键</span>
              <span className={styles.sourceMeta}>在上方「主键」列点选文本或整数列</span>
            </div>
          )
        ) : proposalError ? (
          <ErrorNotice
            message={proposalError.title}
            requestId={proposalError.requestId ?? undefined}
            action={
              <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetryProposal}>
                重试统计
              </Button>
            }
          />
        ) : proposalLoading && !mainProfile ? (
          <div className={styles.grainMeta} role="status">
            <StatusDot tone="idle" label="正在读取样本统计…" />
          </div>
        ) : mainTableDetail && !hasSnapshot && !mainProfile ? (
          <div className={styles.grainMeta}>
            <StatusDot tone="idle" label="暂无样本快照" />
          </div>
        ) : (
          <div className={styles.grainMeta}>
            <StatusDot
              tone={
                mainKeySample.tone === 'ok'
                  ? 'ok'
                  : mainKeySample.tone === 'warn'
                    ? 'warn'
                    : 'idle'
              }
              label={mainKeySample.summary}
            />
            {mainKeySample.detail && (
              <span className={styles.grainMetaNote}>{mainKeySample.detail}</span>
            )}
          </div>
        )}

        {hasPrimaryKey && titlePreviewTitles.length > 0 && (
          <p className={styles.grainPreview} data-testid="mapping-title-preview">
            标题会显示成：{titlePreviewTitles.join('、')}
          </p>
        )}

        {stepBlockingMessages.length > 0 && (
          <ul className={styles.checkList} role="alert">
            {stepBlockingMessages.map((msg) => (
              <li key={msg} className={styles.checkItemBad}>
                <IconAlertCircle size={15} className={styles.iconBad} />
                <span>{msg}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* 按需折叠区：跳过的非支持列与同连接扩展表 */}
      {skippedColumns.length > 0 && (
        <section className={styles.disclosure} data-testid="mapping-skipped-columns">
          <button
            type="button"
            className={styles.disclosureTrigger}
            aria-expanded={skippedExpanded}
            onClick={() => setSkippedExpanded((open) => !open)}
          >
            <span className={styles.disclosureHeading}>
              {skippedExpanded ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
              <span>未自动生成属性的列（{skippedColumns.length}）</span>
            </span>
            <span className={styles.disclosureMeta}>类型暂不支持</span>
          </button>
          {skippedExpanded && (
            <div className={styles.disclosureBody}>
              <ul className={styles.skippedList}>
                {skippedColumns.map((col) => (
                  <li key={col.fieldId ?? col.name} className={styles.skippedItem}>
                    <span className={styles.mono}>{col.name}</span>
                    <span className={styles.skippedType}>{col.nativeType}</span>
                    <span className={styles.skippedReason}>
                      {col.reason?.trim() || '类型暂不支持'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      <ExtensionTablesPanel
        state={state}
        mainKeyBaseType={mainKeyBaseType}
        open={extensionsPanelOpen}
        onToggleOpen={onToggleExtensionsPanel}
        canQueryExtensions={canQueryExtensions}
        searchInput={extSearchInput}
        onSearchChange={onExtSearchChange}
        candidates={extCandidates}
        loading={extLoading}
        error={extError}
        pageIndex={extPageIndex}
        hasNextPage={extHasNextPage}
        hasPrevPage={extHasPrevPage}
        onNextPage={onNextExtPage}
        onPrevPage={onPrevExtPage}
        onRetryCandidates={onRetryExtCandidates}
        previews={extensionPreviews}
        onPreviewKey={onPreviewExtensionKey}
        onAddExtension={onAddExtension}
        onRemoveExtension={onRemoveExtension}
        extensionReviewErrors={extensionReviewErrors}
        onRetryExtensionReview={onRetryExtensionReview}
      />
    </div>
  );
}
