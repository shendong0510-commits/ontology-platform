// 从表建对象向导状态转换纯逻辑：初始化、选表与复核、按索引温和合入建议、扩展表增删与单列改映射。
import type {
  DataTableDetail,
  ObjectProposal,
  PropertyDraft,
  SourceColumn,
} from '../../../shared/api/definitions';
import {
  mapSourceColumnBaseType,
  matchColumnProfile,
} from '../../../shared/data-assets';
import { suggestApiName } from '../../../shared/reusable';
import {
  type EditableObjectDraft,
  PROPERTY_API_NAME_PATTERN,
  type PropertyBaseType,
  type PropertyRole,
  resolvePropertyRef,
  sanitizeColumnBinding,
  sanitizeTableBinding,
} from '../model/draftModel';
import {
  buildColumnBindingFromSource,
  buildTableBindingFromDetail,
  buildWizardPropertyFromColumn,
  type ColumnReviewResult,
  isSameColumnBindingTarget,
  type MappingWizardMode,
  type MappingWizardState,
  reviewColumnBindingAgainstDetail,
  toAsciiApiName,
  type WizardExtensionEntry,
  type WizardMappingProperty,
  wizardPropertyFromExisting,
} from './mappingBinding';

export {
  buildColumnBindingFromSource,
  buildTableBindingFromDetail,
  type ColumnReviewResult,
  type ColumnReviewStatus,
  type ExtensionMatchDisplay,
  formatDefaultGrain,
  formatExtensionMatchDisplay,
  formatMainKeySampleStatus,
  type MainKeySampleDisplay,
  type MappingWizardMode,
  type MappingWizardState,
  type MappingWizardStepId,
  resolveEffectiveGrain,
  reviewColumnBindingAgainstDetail,
  toAsciiApiName,
  type WizardBlockingItem,
  type WizardCommitValidation,
  type WizardExtensionEntry,
  type WizardMappingProperty,
} from './mappingBinding';
export {
  buildDraftFromWizardState,
  validateWizardBeforeCommit,
} from './mappingDraftValidation';

/** 初始化从表创建 / 手工草稿补来源 / 已映射对象修改映射的向导状态。 */
export function createInitialMappingWizardState(
  mode: MappingWizardMode,
  domainId: string,
  existingDraft: EditableObjectDraft | null,
): MappingWizardState {
  if (!existingDraft) {
    return {
      mode,
      domainId,
      step: 'table',
      localVersion: 0,
      mainTableDetail: null,
      mainTableEtag: null,
      mainTableBinding: null,
      extensions: [],
      properties: [],
      primaryKeyRowKey: null,
      userEditedPrimaryKey: false,
      titleRowKey: null,
      userEditedTitle: false,
      plantRowKey: null,
      name: '',
      userEditedName: false,
      apiName: '',
      userEditedApiName: false,
      description: '',
      userEditedDescription: false,
      grain: '',
      userEditedGrain: false,
      systemOfRecord: '',
      userEditedSystemOfRecord: false,
      dataScope: '',
      userEditedDataScope: false,
      aliases: [],
      visibility: '',
      appliedProposalSignature: null,
      existingBaseDraft: null,
      pendingCommitPlan: null,
      pendingCommitError: null,
    };
  }

  const tableSource =
    existingDraft.sourceKind === 'table' ? (existingDraft.tableSource ?? null) : null;
  const mainTableId = tableSource?.main.tableId;
  const existingProps = existingDraft.properties.map((prop) =>
    wizardPropertyFromExisting(prop, mainTableId),
  );
  const pkRow = resolvePropertyRef(existingDraft, existingDraft.primaryKey)?.rowKey ?? null;
  const titleRow = resolvePropertyRef(existingDraft, existingDraft.title)?.rowKey ?? null;
  const plantRow = resolvePropertyRef(existingDraft, existingDraft.plantProperty)?.rowKey ?? null;

  const extensions: WizardExtensionEntry[] = (tableSource?.extensions ?? []).map((ext) => ({
    table: sanitizeTableBinding(ext.table),
    detail: null,
    keyBinding: sanitizeColumnBinding(ext.key),
    baseType: ext.baseType,
    keyReview: null,
  }));

  return {
    mode,
    domainId: existingDraft.domainId || domainId,
    step: mode === 'edit' && tableSource ? 'properties' : 'table',
    localVersion: 0,
    mainTableDetail: null,
    mainTableEtag: null,
    mainTableBinding: tableSource ? sanitizeTableBinding(tableSource.main) : null,
    extensions,
    properties: existingProps,
    primaryKeyRowKey: pkRow,
    userEditedPrimaryKey: Boolean(pkRow),
    titleRowKey: titleRow,
    userEditedTitle: Boolean(titleRow),
    plantRowKey: plantRow,
    name: existingDraft.name,
    userEditedName: existingDraft.name.trim().length > 0,
    apiName: existingDraft.apiName,
    icon: existingDraft.icon,
    colorHue: existingDraft.colorHue,
    userEditedApiName: existingDraft.apiName.trim().length > 0,
    description: existingDraft.description,
    userEditedDescription: existingDraft.description.trim().length > 0,
    grain: existingDraft.grain,
    userEditedGrain: existingDraft.grain.trim().length > 0,
    systemOfRecord: existingDraft.systemOfRecord,
    userEditedSystemOfRecord: existingDraft.systemOfRecord.trim().length > 0,
    dataScope: existingDraft.dataScope,
    userEditedDataScope: existingDraft.dataScope !== '',
    aliases: [...existingDraft.aliases],
    visibility: existingDraft.visibility,
    appliedProposalSignature: null,
    existingBaseDraft: existingDraft,
    pendingCommitPlan: null,
    pendingCommitError: null,
  };
}

/** 仅用两端唯一的 API 名匹配。先排除歧义，再判断类型，不用列注释或兜底生成的名称猜测。 */
function matchFirstSourceColumns(
  properties: readonly WizardMappingProperty[],
  detail: DataTableDetail,
): Map<string, SourceColumn> {
  const byApi = new Map<string, WizardMappingProperty | null>();
  for (const prop of properties) {
    const api = prop.apiName.trim().toLowerCase();
    if (api) {
      byApi.set(api, byApi.has(api) ? null : prop);
    }
  }

  const recreated = new Set(detail.changes.filter((c) => c.kind === 'recreated').map((c) => c.name));
  const matches = new Map<string, SourceColumn>();
  const seen = new Set<string>();
  for (const column of detail.columns) {
    const api = toAsciiApiName(column.name, false).toLowerCase();
    const prop = byApi.get(api);
    if (!prop) {
      continue;
    }
    if (seen.has(api)) {
      matches.delete(prop.rowKey);
      continue;
    }
    seen.add(api);
    if (
      prop.origin === 'unmapped-existing' &&
      !prop.columnBinding &&
      !prop.isPublished &&
      !prop.userTouchedSelection &&
      PROPERTY_API_NAME_PATTERN.test(prop.apiName.trim()) &&
      !recreated.has(column.name) &&
      mapSourceColumnBaseType(column) === prop.baseType
    ) {
      matches.set(prop.rowKey, column);
    }
  }
  return matches;
}

/**
 * 选中或复核主表后立即根据 detail.columns 构造可编辑映射（不等待统计或建议）：
 * - 同表复核保留全部既有属性稳定编号与手填项，按 fieldId/nativeType 标出变更列；
 * - 新建或换表保留全部手填对象字段及已有稳定属性，绝不静默默认组合标识列的第一列为主键。
 */
export function applyMainTableSelection(
  prev: MappingWizardState,
  detail: DataTableDetail,
  etag: string | null,
  preselectedCandidateKey?: string,
): MappingWizardState {
  const nextBinding = buildTableBindingFromDetail(detail);
  const nextTableId = detail.table.id;
  const isSameTable = prev.mainTableBinding?.tableId === nextTableId;
  const supportedCols = detail.columns.filter((col) => col.supported);

  if (isSameTable && prev.properties.length > 0) {
    const coveredCols = new Set<SourceColumn>();
    const reviewedProps: WizardMappingProperty[] = prev.properties.map<WizardMappingProperty>(
      (prop) => {
        if (prop.origin === 'main-column' && prop.columnBinding?.tableId === nextTableId) {
          const review = reviewColumnBindingAgainstDetail(prop.columnBinding, detail);
          if (review.matchedColumn) {
            coveredCols.add(review.matchedColumn);
          }
          return { ...prop, review };
        }
        return prop;
      },
    );

    const extraCols = supportedCols
      .filter((col) => !coveredCols.has(col))
      .map((col) => buildWizardPropertyFromColumn(nextTableId, col, 'main-column', false));

    let nextPkRowKey = prev.primaryKeyRowKey;
    let nextUserEditedPk = prev.userEditedPrimaryKey;
    if (preselectedCandidateKey && !prev.existingBaseDraft?.isPublished) {
      const targetProp = [...reviewedProps, ...extraCols].find(
        (p) =>
          p.origin === 'main-column' &&
          p.columnBinding?.name === preselectedCandidateKey &&
          (p.baseType === 'string' || p.baseType === 'integer') &&
          p.review?.status !== 'typeChanged' &&
          p.review?.status !== 'recreated',
      );
      if (targetProp) {
        nextPkRowKey = targetProp.rowKey;
        nextUserEditedPk = true;
      }
    }

    const mergedProps = [...reviewedProps, ...extraCols].map<WizardMappingProperty>((p) =>
      p.rowKey === nextPkRowKey ? { ...p, selected: true } : p,
    );

    return {
      ...prev,
      mainTableDetail: detail,
      mainTableEtag: etag,
      mainTableBinding: nextBinding,
      properties: mergedProps,
      primaryKeyRowKey: nextPkRowKey,
      userEditedPrimaryKey: nextUserEditedPk,
    };
  }

  // 新建、手工草稿补来源或换表：保留已有稳定 ID 属性、行动属性及已手填属性
  const attachDraft = prev.mode === 'attach' ? prev.existingBaseDraft : null;
  const matches =
    attachDraft && !prev.mainTableBinding && !attachDraft.isPublished
      ? matchFirstSourceColumns(prev.properties, detail)
      : new Map<string, SourceColumn>();
  const preservedExisting: WizardMappingProperty[] = [];
  for (const prop of prev.properties) {
    const keepBecauseExisting = Boolean(
      prop.stableId ||
        prop.origin === 'action' ||
        prop.origin === 'unmapped-existing' ||
        prop.userEditedName ||
        prop.userEditedApiName ||
        prop.userEditedDescription,
    );
    if (!keepBecauseExisting) {
      continue;
    }
    const match = matches.get(prop.rowKey);
    if (match) {
      preservedExisting.push({
        ...prop,
        origin: 'main-column',
        sourceTableId: nextTableId,
        columnBinding: buildColumnBindingFromSource(nextTableId, match),
        review: { status: 'ok', matchedColumn: match, message: null },
      });
    } else if (prop.origin === 'action') {
      preservedExisting.push(prop);
    } else {
      preservedExisting.push({
        ...prop,
        origin: 'unmapped-existing',
        sourceTableId: undefined,
        columnBinding: null,
        selected: true,
        review: prev.mainTableBinding
          ? {
              status: 'removed',
              matchedColumn: null,
              message: '已更换主表，请为该已有属性重新选择新表对应列或改由行动填写。',
            }
          : null,
      });
    }
  }

  // 已有命名属性时，补来源默认只保留原范围，其他列留给用户按需选择。
  const covered = new Set(matches.values());
  const selectNew = !attachDraft || !attachDraft.properties.some((p) => p.apiName.trim());
  const generatedFromCols = supportedCols
    .filter((col) => !covered.has(col))
    .map((col) =>
      buildWizardPropertyFromColumn(
        nextTableId, col, 'main-column', selectNew || col.name === preselectedCandidateKey,
      ),
    );
  const allProps = [...preservedExisting, ...generatedFromCols];

  // 保留已发布对象既有主键，以及未发布草稿中用户已手动指定且仍保留的主键属性（供绑定新表列）；
  // 若用户在选表器显式确认了候选键且当前对象未发布，则采纳本次显式改选；未回建议前不静默默认标识列。
  const isPublished = Boolean(prev.existingBaseDraft?.isPublished);
  const preservedPkExists = Boolean(
    prev.primaryKeyRowKey && allProps.some((p) => p.rowKey === prev.primaryKeyRowKey),
  );
  let nextPkRowKey: string | null = isPublished
    ? prev.primaryKeyRowKey
    : preservedPkExists && prev.userEditedPrimaryKey
      ? prev.primaryKeyRowKey
      : null;
  let nextUserEditedPk = isPublished ? prev.userEditedPrimaryKey : Boolean(nextPkRowKey);
  if (!isPublished && preselectedCandidateKey) {
    const chosen = allProps.find((p) => p.columnBinding?.name === preselectedCandidateKey);
    if (chosen && (chosen.baseType === 'string' || chosen.baseType === 'integer')) {
      nextPkRowKey = chosen.rowKey;
      nextUserEditedPk = true;
    }
  }

  const nextName = prev.userEditedName ? prev.name : detail.table.name;
  const nextApiName = prev.userEditedApiName
    ? prev.apiName
    : toAsciiApiName(detail.table.name, true) ||
      suggestApiName(detail.table.name, { style: 'pascal', fallbackPrefix: 'Object' });

  return {
    ...prev,
    mainTableDetail: detail,
    mainTableEtag: etag,
    mainTableBinding: nextBinding,
    extensions: [],
    properties: allProps,
    primaryKeyRowKey: nextPkRowKey,
    userEditedPrimaryKey: nextUserEditedPk,
    titleRowKey:
      prev.titleRowKey && allProps.some((p) => p.rowKey === prev.titleRowKey)
        ? prev.titleRowKey
        : null,
    userEditedTitle:
      prev.titleRowKey && allProps.some((p) => p.rowKey === prev.titleRowKey)
        ? prev.userEditedTitle
        : false,
    plantRowKey:
      prev.plantRowKey && allProps.some((p) => p.rowKey === prev.plantRowKey)
        ? prev.plantRowKey
        : null,
    name: nextName,
    apiName: nextApiName,
    appliedProposalSignature: null,
  };
}

/**
 * 将后端 /modeling/proposals 返回的建议按 O(1) 索引温和合入向导：
 * - 核对当前表 ID 与表修订号，忽略换表或同表旧修订的迟到结果；
 * - 绝不覆盖用户手填的名称、API 名、说明、粒度、权威来源、数据范围、已手选键与既有稳定属性；
 * - 绝不重新勾选用户已取消的属性，也不静默自动选用样本已证实存在空值/空白/重复的列为主键。
 */
export function applyProposalToWizardState(
  prev: MappingWizardState,
  proposal: ObjectProposal,
  tableId: string,
  revision: number,
): MappingWizardState {
  if (prev.mainTableBinding?.tableId !== tableId) {
    return prev;
  }
  if (prev.mainTableDetail && prev.mainTableDetail.table.revision !== revision) {
    return prev;
  }
  const sig = `${tableId}:${revision}`;
  if (prev.appliedProposalSignature === sig) {
    return prev;
  }

  const suggested = proposal.suggested;
  const suggestedProps = suggested.properties ?? [];
  const isFreshCreate = prev.mode === 'create' && !prev.existingBaseDraft;

  // 按字段 ID（无 ID 时按列名）建立 O(1) 建议索引，避免 O(N*M) 扫描
  const suggestedByFieldId = new Map<number, PropertyDraft>();
  const suggestedByName = new Map<string, PropertyDraft>();
  for (const sp of suggestedProps) {
    if (sp.source?.kind !== 'column' || sp.source.tableId !== tableId) {
      continue;
    }
    if (typeof sp.source.fieldId === 'number') {
      suggestedByFieldId.set(sp.source.fieldId, sp);
    } else {
      suggestedByName.set(sp.source.name, sp);
    }
  }

  const existingRows = new Set(prev.existingBaseDraft?.properties.map((p) => p.rowKey));
  const nextProperties = prev.properties.map<WizardMappingProperty>((prop) => {
    if (
      prop.stableId ||
      existingRows.has(prop.rowKey) ||
      prop.origin !== 'main-column' ||
      !prop.columnBinding
    ) {
      return prop;
    }
    const binding = prop.columnBinding;
    const sp =
      typeof binding.fieldId === 'number'
        ? suggestedByFieldId.get(binding.fieldId)
        : suggestedByName.get(binding.name);
    if (!sp) {
      return prop;
    }
    const nextRole: PropertyRole | '' = prop.role || (sp.role ?? '');
    return {
      ...prop,
      name: prop.userEditedName ? prop.name : (sp.name?.trim() || prop.name),
      apiName: prop.userEditedApiName ? prop.apiName : (sp.apiName?.trim() ?? prop.apiName),
      description: prop.userEditedDescription
        ? prop.description
        : (sp.description ?? prop.description),
      role: nextRole,
      searchable: prop.searchable ?? sp.searchable,
      filterable: prop.filterable ?? sp.filterable,
      aggregatable: prop.aggregatable ?? sp.aggregatable,
    };
  });

  // 按字段 ID / 列名建立当前主表属性与源列索引
  const mainPropByFieldId = new Map<number, WizardMappingProperty>();
  const mainPropByName = new Map<string, WizardMappingProperty>();
  for (const prop of nextProperties) {
    if (prop.origin !== 'main-column' || !prop.columnBinding || prop.columnBinding.tableId !== tableId) {
      continue;
    }
    if (typeof prop.columnBinding.fieldId === 'number') {
      mainPropByFieldId.set(prop.columnBinding.fieldId, prop);
    }
    mainPropByName.set(prop.columnBinding.name, prop);
  }

  const sourceColByFieldId = new Map<number, SourceColumn>();
  const sourceColByName = new Map<string, SourceColumn>();
  for (const col of prev.mainTableDetail?.columns ?? []) {
    if (typeof col.fieldId === 'number') {
      sourceColByFieldId.set(col.fieldId, col);
    }
    sourceColByName.set(col.name, col);
  }

  const isSampleCleanForAutoKey = (prop: WizardMappingProperty): boolean => {
    const profile = proposal.profile;
    if (!profile || profile.rows <= 0 || !prop.columnBinding) {
      return true;
    }
    const col =
      typeof prop.columnBinding.fieldId === 'number'
        ? sourceColByFieldId.get(prop.columnBinding.fieldId)
        : sourceColByName.get(prop.columnBinding.name);
    if (!col) {
      return true;
    }
    const stats = matchColumnProfile(col, profile);
    if (!stats) {
      return true;
    }
    return stats.nulls === 0 && stats.blanks === 0 && stats.distinct >= profile.rows;
  };

  const findMainPropBySuggestedIndex = (index: number | undefined): WizardMappingProperty | null => {
    if (typeof index !== 'number' || index < 0 || index >= suggestedProps.length) {
      return null;
    }
    const sp = suggestedProps[index];
    if (!sp || sp.source?.kind !== 'column' || sp.source.tableId !== tableId) {
      return null;
    }
    if (typeof sp.source.fieldId === 'number') {
      return mainPropByFieldId.get(sp.source.fieldId) ?? null;
    }
    return mainPropByName.get(sp.source.name) ?? null;
  };

  const isEligibleAutoPk = (prop: WizardMappingProperty | null): prop is WizardMappingProperty =>
    Boolean(
      prop &&
        prop.selected &&
        !prop.sensitive &&
        (prop.baseType === 'string' || prop.baseType === 'integer') &&
        isSampleCleanForAutoKey(prop),
    );

  // 自动推荐主键仅在用户未手选、未发布且唯一明确时填入：
  // 1) 组合标识列（>1）绝不自动代选；2) 单一标识列合格且样本无异常时自动选用；
  // 3) 无标识列时仅在合格且样本无异常的候选唯一时自动选用，多候选留给用户单点确认。
  let nextPkRowKey = prev.primaryKeyRowKey;
  if (!nextPkRowKey && !prev.userEditedPrimaryKey && !prev.existingBaseDraft?.isPublished) {
    const identifierCols = (prev.mainTableDetail?.columns ?? []).filter((col) => col.identifier);
    if (identifierCols.length === 1) {
      const onlyIdCol = identifierCols[0];
      const idProp = onlyIdCol
        ? ((typeof onlyIdCol.fieldId === 'number'
            ? mainPropByFieldId.get(onlyIdCol.fieldId)
            : mainPropByName.get(onlyIdCol.name)) ?? null)
        : null;
      if (isEligibleAutoPk(idProp)) {
        nextPkRowKey = idProp.rowKey;
      }
    } else if (identifierCols.length === 0) {
      const eligibleCandidates = new Map<string, WizardMappingProperty>();
      for (const colName of proposal.keyCandidates) {
        const hit = mainPropByName.get(colName) ?? null;
        if (isEligibleAutoPk(hit)) {
          eligibleCandidates.set(hit.rowKey, hit);
        }
      }
      const refProp = findMainPropBySuggestedIndex(suggested.propertyRefs?.primaryKey);
      if (isEligibleAutoPk(refProp)) {
        eligibleCandidates.set(refProp.rowKey, refProp);
      }
      if (eligibleCandidates.size === 1) {
        const onlyCandidate = eligibleCandidates.values().next().value;
        nextPkRowKey = onlyCandidate?.rowKey ?? null;
      }
    }
  }

  let nextTitleRowKey = prev.titleRowKey;
  if (!nextTitleRowKey && !prev.userEditedTitle) {
    const titleRefProp = findMainPropBySuggestedIndex(suggested.propertyRefs?.title);
    if (titleRefProp && titleRefProp.selected && !titleRefProp.sensitive) {
      nextTitleRowKey = titleRefProp.rowKey;
    } else {
      const heuristicTitle =
        nextProperties.find(
          (prop) =>
            prop.selected &&
            !prop.sensitive &&
            prop.origin === 'main-column' &&
            prop.rowKey !== nextPkRowKey &&
            Boolean(
              prop.columnBinding?.name &&
                /(?:^|_)(?:name|title|label)$/i.test(prop.columnBinding.name),
            ),
        ) ??
        nextProperties.find(
          (prop) =>
            prop.selected &&
            !prop.sensitive &&
            prop.origin === 'main-column' &&
            prop.rowKey !== nextPkRowKey &&
            Boolean(
              prop.columnBinding?.name &&
                /(?:^|_)(?:no|code)$/i.test(prop.columnBinding.name),
            ),
        ) ??
        null;
      if (heuristicTitle) {
        nextTitleRowKey = heuristicTitle.rowKey;
      } else if (nextPkRowKey) {
        const pkProp = nextProperties.find((prop) => prop.rowKey === nextPkRowKey) ?? null;
        if (pkProp && pkProp.selected && !pkProp.sensitive) {
          nextTitleRowKey = pkProp.rowKey;
        }
      }
    }
  }

  const nextName =
    prev.userEditedName || !isFreshCreate
      ? prev.name
      : (suggested.name?.trim() || prev.name);
  const nextApiName =
    prev.userEditedApiName || !isFreshCreate
      ? prev.apiName
      : (suggested.apiName?.trim() || prev.apiName);
  // 未手填粒度时保持由当前对象名与主键实时派生，避免改选主键后残留旧列名
  const nextGrain = prev.grain;
  // 绝不把来源连接名或目录名猜作权威来源，草稿阶段允许留空
  const proposedSystemOfRecord = suggested.systemOfRecord?.trim() ?? '';
  const connectionName = prev.mainTableDetail?.table.connectionName?.trim() ?? '';
  const catalogName = prev.mainTableDetail?.table.catalog?.trim() ?? '';
  const safeProposedSystemOfRecord =
    proposedSystemOfRecord &&
    proposedSystemOfRecord !== connectionName &&
    proposedSystemOfRecord !== catalogName
      ? proposedSystemOfRecord
      : '';
  const nextSystemOfRecord =
    prev.userEditedSystemOfRecord || !isFreshCreate
      ? prev.systemOfRecord
      : (safeProposedSystemOfRecord || prev.systemOfRecord);

  return {
    ...prev,
    properties: nextProperties,
    primaryKeyRowKey: nextPkRowKey,
    titleRowKey: nextTitleRowKey,
    name: nextName,
    apiName: nextApiName,
    grain: nextGrain,
    systemOfRecord: nextSystemOfRecord,
    appliedProposalSignature: sig,
  };
}

/** 复核已挂接的扩展表结构，标记键列与扩展属性列的变更状态并补充新增支持列。 */
export function applyExtensionDetailReview(
  prev: MappingWizardState,
  extensionDetail: DataTableDetail,
): MappingWizardState {
  const extId = extensionDetail.table.id;
  const targetIndex = prev.extensions.findIndex((ext) => ext.table.tableId === extId);
  if (targetIndex < 0) {
    return prev;
  }
  const existingExt = prev.extensions[targetIndex];
  if (!existingExt) {
    return prev;
  }

  const keyReview = reviewColumnBindingAgainstDetail(existingExt.keyBinding, extensionDetail);
  const updatedExt: WizardExtensionEntry = {
    ...existingExt,
    table: buildTableBindingFromDetail(extensionDetail),
    detail: extensionDetail,
    keyReview,
  };
  const nextExtensions = [...prev.extensions];
  nextExtensions[targetIndex] = updatedExt;

  const coveredCols = new Set<SourceColumn>();
  const reviewedProps = prev.properties.map<WizardMappingProperty>((prop) => {
    if (prop.origin === 'extension-column' && prop.columnBinding?.tableId === extId) {
      const review = reviewColumnBindingAgainstDetail(prop.columnBinding, extensionDetail);
      if (review.matchedColumn) {
        coveredCols.add(review.matchedColumn);
      }
      return { ...prop, review };
    }
    return prop;
  });

  const extraExtCols = extensionDetail.columns
    .filter(
      (col) =>
        col.supported &&
        !coveredCols.has(col) &&
        !isSameColumnBindingTarget(existingExt.keyBinding, col),
    )
    .map((col) => buildWizardPropertyFromColumn(extId, col, 'extension-column', false));

  return {
    ...prev,
    extensions: nextExtensions,
    properties: [...reviewedProps, ...extraExtCols],
  };
}

/** 添加一张扩展表，并将该表的非键支持列加入可选属性列表（默认勾选，避免与扩展键重复）。 */
export function addExtensionTableToWizard(
  prev: MappingWizardState,
  detail: DataTableDetail,
  keyColumn: SourceColumn,
  baseType: 'string' | 'integer',
): MappingWizardState {
  const extTableId = detail.table.id;
  const keyBinding = buildColumnBindingFromSource(extTableId, keyColumn);
  const nextEntry: WizardExtensionEntry = {
    table: buildTableBindingFromDetail(detail),
    detail,
    keyBinding,
    baseType,
    keyReview: { status: 'ok', matchedColumn: keyColumn, message: null },
  };

  const existingIdx = prev.extensions.findIndex((ext) => ext.table.tableId === extTableId);
  const nextExtensions =
    existingIdx >= 0
      ? prev.extensions.map((ext, idx) => (idx === existingIdx ? nextEntry : ext))
      : [...prev.extensions, nextEntry];

  if (existingIdx >= 0) {
    return { ...prev, extensions: nextExtensions };
  }

  const newExtProps = detail.columns
    .filter((col) => col.supported && !isSameColumnBindingTarget(keyBinding, col))
    .map((col) => buildWizardPropertyFromColumn(extTableId, col, 'extension-column', true));

  return {
    ...prev,
    extensions: nextExtensions,
    properties: [...prev.properties, ...newExtProps],
  };
}

/** 列出当前正依赖指定扩展表的属性（用于移除扩展表前明确提示依赖影响）。 */
export function getExtensionDependentProperties(
  state: MappingWizardState,
  extensionTableId: string,
): WizardMappingProperty[] {
  return state.properties.filter(
    (prop) =>
      prop.selected &&
      prop.origin === 'extension-column' &&
      prop.columnBinding?.tableId === extensionTableId,
  );
}

/** 移除扩展表：新生成的扩展属性一并移除；已有稳定 ID 的属性保留身份并转为待重新指定来源。 */
export function removeExtensionTableFromWizard(
  prev: MappingWizardState,
  extensionTableId: string,
): MappingWizardState {
  const nextExtensions = prev.extensions.filter((ext) => ext.table.tableId !== extensionTableId);
  const nextProperties: WizardMappingProperty[] = [];

  for (const prop of prev.properties) {
    if (prop.origin === 'extension-column' && prop.columnBinding?.tableId === extensionTableId) {
      if (prop.stableId) {
        nextProperties.push({
          ...prop,
          origin: 'unmapped-existing',
          sourceTableId: undefined,
          columnBinding: null,
          review: {
            status: 'removed',
            matchedColumn: null,
            message: '所依赖的扩展表已移除，请改选其他来源或改为行动填写。',
          },
        });
      }
      continue;
    }
    nextProperties.push(prop);
  }

  const validRowKeys = new Set(nextProperties.map((p) => p.rowKey));
  return {
    ...prev,
    extensions: nextExtensions,
    properties: nextProperties,
    primaryKeyRowKey:
      prev.primaryKeyRowKey && validRowKeys.has(prev.primaryKeyRowKey)
        ? prev.primaryKeyRowKey
        : null,
    titleRowKey:
      prev.titleRowKey && validRowKeys.has(prev.titleRowKey) ? prev.titleRowKey : null,
    plantRowKey:
      prev.plantRowKey && validRowKeys.has(prev.plantRowKey) ? prev.plantRowKey : null,
  };
}

/** 将某条属性绑定或改绑到主表或扩展表的指定列（保留原 stableId 与手填名称，被替代建议行的角色引用随之移交）。 */
export function bindWizardPropertyToColumn(
  prev: MappingWizardState,
  rowKey: string,
  tableId: string,
  column: SourceColumn,
): MappingWizardState {
  const targetProp = prev.properties.find((prop) => prop.rowKey === rowKey);
  if (!targetProp) {
    return prev;
  }

  const isMain = prev.mainTableBinding?.tableId === tableId;
  const colType: PropertyBaseType | '' = mapSourceColumnBaseType(column) ?? '';
  if (targetProp.isPublished && targetProp.baseType && colType !== targetProp.baseType) {
    return prev;
  }

  const binding = buildColumnBindingFromSource(tableId, column);
  const nextOrigin: WizardMappingProperty['origin'] = isMain ? 'main-column' : 'extension-column';
  const okReview: ColumnReviewResult = { status: 'ok', matchedColumn: column, message: null };
  const replacedRowKeys = new Set<string>();
  const existingRows = new Set(prev.existingBaseDraft?.properties.map((p) => p.rowKey));

  const nextProperties = prev.properties.map<WizardMappingProperty>((prop) => {
    if (prop.rowKey === rowKey) {
      return {
        ...prop,
        selected: true,
        userTouchedSelection: true,
        origin: nextOrigin,
        sourceTableId: tableId,
        columnBinding: binding,
        baseType: colType,
        name: prop.userEditedName ? prop.name : (column.comment?.trim() || column.name),
        apiName: prop.userEditedApiName ? prop.apiName : toAsciiApiName(column.name, false),
        review: okReview,
      };
    }
    if (
      !prop.stableId &&
      !existingRows.has(prop.rowKey) &&
      prop.columnBinding &&
      prop.columnBinding.tableId === tableId &&
      isSameColumnBindingTarget(prop.columnBinding, column)
    ) {
      replacedRowKeys.add(prop.rowKey);
      return { ...prop, selected: false, userTouchedSelection: true };
    }
    return prop;
  });

  const canTransferPk = !prev.existingBaseDraft?.isPublished;
  const nextPrimaryKeyRowKey =
    canTransferPk && prev.primaryKeyRowKey && replacedRowKeys.has(prev.primaryKeyRowKey)
      ? rowKey
      : prev.primaryKeyRowKey;
  const nextTitleRowKey =
    prev.titleRowKey && replacedRowKeys.has(prev.titleRowKey) ? rowKey : prev.titleRowKey;
  const nextPlantRowKey =
    prev.plantRowKey && replacedRowKeys.has(prev.plantRowKey) ? rowKey : prev.plantRowKey;

  return {
    ...prev,
    properties: nextProperties,
    primaryKeyRowKey: nextPrimaryKeyRowKey,
    titleRowKey: nextTitleRowKey,
    plantRowKey: nextPlantRowKey,
  };
}

/** 一键确认已改名列的新列名（仅在同 fieldId 且原生类型一致时可用）。 */
export function acceptRenamedColumnInWizard(
  prev: MappingWizardState,
  rowKey: string,
): MappingWizardState {
  return {
    ...prev,
    properties: prev.properties.map<WizardMappingProperty>((prop) => {
      if (
        prop.rowKey !== rowKey ||
        prop.review?.status !== 'renamed' ||
        !prop.review.matchedColumn ||
        !prop.columnBinding
      ) {
        return prop;
      }
      const nextBinding = buildColumnBindingFromSource(
        prop.columnBinding.tableId,
        prop.review.matchedColumn,
        prop.columnBinding.sourceTimezone,
      );
      return {
        ...prop,
        columnBinding: nextBinding,
        review: {
          status: 'ok',
          matchedColumn: prop.review.matchedColumn,
          message: null,
        },
      };
    }),
  };
}
