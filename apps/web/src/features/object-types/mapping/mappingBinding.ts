// 表列映射基础类型、绑定构造、驼峰命名、列结构复核与样本展示纯函数。
import type {
  ColumnBinding,
  DataProfile,
  DataTableDetail,
  DefinitionStatus,
  DefinitionVisibility,
  ExtensionMatch,
  SourceColumn,
  TableBinding,
} from '../../../shared/api/definitions';
import type { ParsedProblem } from '../../../shared/api/requests';
import {
  mapSourceColumnBaseType,
  matchColumnProfile,
} from '../../../shared/data-assets';
import { suggestApiName } from '../../../shared/reusable';
import {
  createLocalStableKey,
  type EditableObjectDraft,
  type EditableProperty,
  type ObjectDataScope,
  type PropertyBaseType,
  type PropertyRole,
  sanitizeColumnBinding,
  sanitizeTableBinding,
} from '../model/draftModel';
import type { ObjectSavePlan } from '../model/saveEngine';

export type MappingWizardMode = 'create' | 'attach' | 'edit';
export type MappingWizardStepId = 'table' | 'properties' | 'naming' | 'scope' | 'confirm';

export type ColumnReviewStatus =
  | 'ok'
  | 'renamed'
  | 'typeChanged'
  | 'recreated'
  | 'removed'
  | 'unsupported';

export interface ColumnReviewResult {
  readonly status: ColumnReviewStatus;
  readonly matchedColumn: SourceColumn | null;
  readonly message: string | null;
}

export interface WizardExtensionEntry {
  readonly table: TableBinding;
  readonly detail: DataTableDetail | null;
  readonly keyBinding: ColumnBinding;
  readonly baseType: 'string' | 'integer';
  readonly keyReview?: ColumnReviewResult | null;
}

export interface WizardMappingProperty {
  readonly rowKey: string;
  readonly stableId?: string;
  readonly status?: DefinitionStatus;
  readonly isPublished?: boolean;
  readonly selected: boolean;
  /** 记录用户是否主动切换过该行勾选态，避免迟到建议把已取消的列重新勾回。 */
  readonly userTouchedSelection?: boolean;
  readonly origin: 'main-column' | 'extension-column' | 'action' | 'unmapped-existing';
  readonly sourceTableId?: string;
  readonly columnBinding: ColumnBinding | null;
  readonly sourceRequired: boolean | undefined;
  readonly name: string;
  readonly apiName: string;
  readonly baseType: PropertyBaseType | '';
  readonly description: string;
  readonly role: PropertyRole | '';
  readonly unitFixed: string;
  readonly displayFormat: string;
  readonly visibility: DefinitionVisibility | '';
  readonly searchable: boolean | undefined;
  readonly filterable: boolean | undefined;
  readonly aggregatable: boolean | undefined;
  readonly sensitive: boolean | undefined;
  readonly userEditedName: boolean;
  readonly userEditedApiName: boolean;
  readonly userEditedDescription: boolean;
  readonly review?: ColumnReviewResult | null;
}

export interface MappingWizardState {
  readonly mode: MappingWizardMode;
  readonly icon?: EditableObjectDraft['icon'];
  readonly colorHue?: number;
  readonly domainId: string;
  readonly step: MappingWizardStepId;
  readonly localVersion: number;
  readonly mainTableDetail: DataTableDetail | null;
  readonly mainTableEtag: string | null;
  readonly mainTableBinding: TableBinding | null;
  readonly extensions: readonly WizardExtensionEntry[];
  readonly properties: readonly WizardMappingProperty[];
  readonly primaryKeyRowKey: string | null;
  readonly userEditedPrimaryKey: boolean;
  readonly titleRowKey: string | null;
  readonly userEditedTitle: boolean;
  readonly plantRowKey: string | null;
  readonly name: string;
  readonly userEditedName: boolean;
  readonly apiName: string;
  readonly userEditedApiName: boolean;
  readonly description: string;
  readonly userEditedDescription: boolean;
  readonly grain: string;
  readonly userEditedGrain: boolean;
  readonly systemOfRecord: string;
  readonly userEditedSystemOfRecord: boolean;
  readonly dataScope: ObjectDataScope | '';
  readonly userEditedDataScope: boolean;
  readonly aliases: readonly string[];
  readonly visibility: DefinitionVisibility | '';
  readonly appliedProposalSignature: string | null;
  readonly existingBaseDraft: EditableObjectDraft | null;
  /** 网络结果未明时保留原幂等键、原正文、提交行键与版本号，编辑字段不得清空，直至得到确定结果。 */
  readonly pendingCommitPlan: ObjectSavePlan | null;
  readonly pendingCommitError: ParsedProblem | null;
}

export interface MainKeySampleDisplay {
  readonly tone: 'ok' | 'warn' | 'idle';
  readonly summary: string;
  readonly detail: string;
}

export interface ExtensionMatchDisplay {
  readonly tone: 'ok' | 'warn' | 'idle';
  readonly summary: string;
  readonly detail: string;
  readonly lowMatchWarning: boolean;
}

export interface WizardBlockingItem {
  readonly message: string;
  readonly step: MappingWizardStepId;
}

export interface WizardCommitValidation {
  readonly blocking: readonly string[];
  readonly blockingItems: readonly WizardBlockingItem[];
  readonly reminders: readonly string[];
}

export function normalizeNativeType(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

/** 按契约构造表绑定：表 UUID 存在且非空时才携带。 */
export function buildTableBindingFromDetail(detail: DataTableDetail): TableBinding {
  const { table } = detail;
  return sanitizeTableBinding({
    tableId: table.id,
    tableUuid: table.tableUuid?.trim() || undefined,
    schemaId: table.schemaId,
    namespace: table.namespace,
    name: table.name,
  });
}

/** 按契约构造列绑定：fieldId 存在才携带，完整保留原生类型（含精度标度）与可选源端时区。 */
export function buildColumnBindingFromSource(
  tableId: string,
  column: SourceColumn,
  sourceTimezone?: string,
): ColumnBinding {
  return sanitizeColumnBinding({
    kind: 'column',
    tableId,
    fieldId: typeof column.fieldId === 'number' ? column.fieldId : undefined,
    name: column.name,
    nativeType: column.nativeType,
    sourceTimezone,
  });
}

/**
 * 将蛇形、全大写或自然驼峰 ASCII 标识转为大/小驼峰 API 名：
 * - ASSET_CODE → assetCode；
 * - recordId → recordId（保留自然驼峰边界）；
 * - 含非 ASCII 或不符合首字母规则时留空由用户手动填写。
 */
export function toAsciiApiName(raw: string, pascalCase: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed || /[^\x20-\x7E]/.test(trimmed)) {
    return '';
  }
  const parts = trimmed
    .split(/[^A-Za-z0-9]+/)
    .flatMap((chunk) =>
      chunk
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(' '),
    )
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    return '';
  }
  const joined = parts
    .map((part, idx) => {
      const lower = part.toLowerCase();
      if (idx === 0 && !pascalCase) {
        return lower;
      }
      return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join('');

  if (joined.length > 64) {
    return '';
  }
  const pattern = pascalCase ? /^[A-Z][A-Za-z0-9]{0,63}$/ : /^[a-z][A-Za-z0-9]{0,63}$/;
  return pattern.test(joined) ? joined : '';
}

/** 判断列绑定与源列是否指向同一物理列（优先比对 fieldId，无 fieldId 时比对列名）。 */
export function isSameColumnBindingTarget(binding: ColumnBinding, column: SourceColumn): boolean {
  if (typeof binding.fieldId === 'number' && typeof column.fieldId === 'number') {
    return binding.fieldId === column.fieldId;
  }
  return (
    (binding.fieldId === undefined || binding.fieldId === null) &&
    (column.fieldId === undefined || column.fieldId === null) &&
    binding.name === column.name
  );
}

/**
 * 对已有列绑定按字段 ID、原生类型（含精度标度）与最近结构变更进行复核：
 * - 同 fieldId 改名且原生类型不变：可辨认，提示确认改名；
 * - 同名重建（fieldId 变化或 changes 标为 recreated）或原生类型变化：不可自动错接，明确标出待复核。
 */
export function reviewColumnBindingAgainstDetail(
  binding: ColumnBinding,
  detail: DataTableDetail,
): ColumnReviewResult {
  const hasFieldId = typeof binding.fieldId === 'number' && Number.isFinite(binding.fieldId);

  if (hasFieldId) {
    const byId = detail.columns.find((col) => col.fieldId === binding.fieldId);
    if (byId) {
      if (!byId.supported) {
        return {
          status: 'unsupported',
          matchedColumn: byId,
          message: `列「${byId.name}」当前不再受支持：${byId.reason?.trim() || '类型不支持'}`,
        };
      }
      if (normalizeNativeType(byId.nativeType) !== normalizeNativeType(binding.nativeType)) {
        return {
          status: 'typeChanged',
          matchedColumn: byId,
          message: `列「${byId.name}」原生类型已从 ${binding.nativeType} 变为 ${byId.nativeType}，不能自动沿用，请人工复核。`,
        };
      }
      if (byId.name !== binding.name) {
        return {
          status: 'renamed',
          matchedColumn: byId,
          message: `原列「${binding.name}」已改名为「${byId.name}」（字段 #${binding.fieldId}），可一键更新映射列名。`,
        };
      }
      return { status: 'ok', matchedColumn: byId, message: null };
    }

    const sameNameCol = detail.columns.find((col) => col.name === binding.name);
    if (sameNameCol) {
      return {
        status: 'recreated',
        matchedColumn: null,
        message: `原列「${binding.name}」（字段 #${binding.fieldId}）已被同名重建，不能自动接回，请人工复核后重新选择。`,
      };
    }

    return {
      status: 'removed',
      matchedColumn: null,
      message: `原映射列「${binding.name}」（字段 #${binding.fieldId}）已不在当前表结构中，请改选其他列或改为行动填写。`,
    };
  }

  const recreatedChange = detail.changes.find(
    (change) => change.kind === 'recreated' && change.name === binding.name,
  );
  if (recreatedChange) {
    return {
      status: 'recreated',
      matchedColumn: null,
      message: `列「${binding.name}」发生过同名重建，不能自动接回，请人工复核后重新选择。`,
    };
  }

  const byName = detail.columns.find((col) => col.name === binding.name);
  if (!byName) {
    return {
      status: 'removed',
      matchedColumn: null,
      message: `原映射列「${binding.name}」已不在当前表结构中，请改选其他列或改为行动填写。`,
    };
  }
  if (!byName.supported) {
    return {
      status: 'unsupported',
      matchedColumn: byName,
      message: `列「${byName.name}」当前不再受支持：${byName.reason?.trim() || '类型不支持'}`,
    };
  }
  if (normalizeNativeType(byName.nativeType) !== normalizeNativeType(binding.nativeType)) {
    return {
      status: 'typeChanged',
      matchedColumn: byName,
      message: `列「${byName.name}」原生类型已从 ${binding.nativeType} 变为 ${byName.nativeType}，不能自动沿用，请人工复核。`,
    };
  }
  return { status: 'ok', matchedColumn: byName, message: null };
}

/** 由支持列构造向导属性行，类型直接跟随源列。 */
export function buildWizardPropertyFromColumn(
  tableId: string,
  column: SourceColumn,
  origin: 'main-column' | 'extension-column',
  selected: boolean,
): WizardMappingProperty {
  const baseType: PropertyBaseType | '' = mapSourceColumnBaseType(column) ?? '';
  const displayName = column.comment?.trim() || column.name;
  const apiName =
    toAsciiApiName(column.name, false) ||
    suggestApiName(column.name, { style: 'camel', fallbackPrefix: 'prop' });
  return {
    rowKey: createLocalStableKey('prop'),
    stableId: undefined,
    status: undefined,
    isPublished: false,
    selected,
    userTouchedSelection: false,
    origin,
    sourceTableId: tableId,
    columnBinding: buildColumnBindingFromSource(tableId, column),
    sourceRequired: undefined,
    name: displayName,
    apiName,
    baseType,
    description: column.comment?.trim() ?? '',
    role: '',
    unitFixed: '',
    displayFormat: '',
    visibility: '',
    searchable: undefined,
    filterable: undefined,
    aggregatable: undefined,
    sensitive: undefined,
    userEditedName: false,
    userEditedApiName: false,
    userEditedDescription: false,
    review: { status: 'ok', matchedColumn: column, message: null },
  };
}

/** 将既有草稿属性转为向导属性行，保留原行键、稳定 ID 与用户手填标记。 */
export function wizardPropertyFromExisting(
  prop: EditableProperty,
  mainTableId: string | undefined,
): WizardMappingProperty {
  const isColumn = prop.sourceKind === 'column' && Boolean(prop.columnBinding);
  const isAction = prop.sourceKind === 'action';
  const origin: WizardMappingProperty['origin'] = isColumn
    ? prop.columnBinding?.tableId === mainTableId
      ? 'main-column'
      : 'extension-column'
    : isAction
      ? 'action'
      : 'unmapped-existing';

  return {
    rowKey: prop.rowKey,
    stableId: prop.stableId,
    status: prop.status,
    isPublished: prop.isPublished,
    selected: true,
    userTouchedSelection: false,
    origin,
    sourceTableId: prop.columnBinding?.tableId,
    columnBinding: prop.columnBinding ? sanitizeColumnBinding(prop.columnBinding) : null,
    sourceRequired: prop.sourceRequired,
    name: prop.name,
    apiName: prop.apiName,
    baseType: prop.baseType,
    description: prop.description,
    role: prop.role,
    unitFixed: prop.unitFixed,
    displayFormat: prop.displayFormat,
    visibility: prop.visibility,
    searchable: prop.searchable,
    filterable: prop.filterable,
    aggregatable: prop.aggregatable,
    sensitive: prop.sensitive,
    userEditedName: prop.name.trim().length > 0,
    userEditedApiName: prop.apiName.trim().length > 0,
    userEditedDescription: prop.description.trim().length > 0,
    review: null,
  };
}

/** 根据业务名称与主键名生成默认业务粒度；未起业务名称时采用自然句式，不拼接技术表名。 */
export function formatDefaultGrain(
  businessName: string | null | undefined,
  pkLabel: string,
): string {
  const cleanPk = pkLabel.trim();
  if (!cleanPk) {
    return '';
  }
  const cleanName = businessName?.trim() ?? '';
  if (!cleanName) {
    return `每行代表一条记录，用「${cleanPk}」区分。`;
  }
  return `每一行是一条${cleanName}，用「${cleanPk}」区分。`;
}

/** 计算生效的业务粒度：用户手填或已有草稿优先，否则跟随业务名称与当前主键实时派生。 */
export function resolveEffectiveGrain(state: MappingWizardState): string {
  if (state.userEditedGrain) {
    return state.grain;
  }
  if (!state.primaryKeyRowKey) {
    return state.grain;
  }
  const pkProp =
    state.properties.find((prop) => prop.rowKey === state.primaryKeyRowKey) ?? null;
  const pkLabel =
    pkProp?.name.trim() || pkProp?.columnBinding?.name || pkProp?.apiName.trim() || '';
  if (!pkLabel) {
    return state.grain;
  }
  const trimmedName = state.name.trim();
  const rawTableName = state.mainTableBinding?.name.trim() ?? '';
  const hasBusinessName = Boolean(
    trimmedName && (state.userEditedName || !rawTableName || trimmedName !== rawTableName),
  );
  return formatDefaultGrain(hasBusinessName ? trimmedName : null, pkLabel);
}

/** 格式化主表候选主键样本统计，区分未核验、空样本与实际统计值，缺失时绝不填 0。 */
export function formatMainKeySampleStatus(
  column: SourceColumn | null | undefined,
  profile: DataProfile | null | undefined,
): MainKeySampleDisplay {
  if (!column) {
    return {
      tone: 'idle',
      summary: '待选择主键列',
      detail: '',
    };
  }
  if (!profile) {
    return {
      tone: 'idle',
      summary: '样本待核验',
      detail: '',
    };
  }
  const stats = matchColumnProfile(column, profile);
  if (!stats) {
    return {
      tone: 'idle',
      summary: '样本待核验',
      detail: `样本 ${profile.rows} 行未返回该列统计`,
    };
  }
  if (profile.rows === 0) {
    return {
      tone: 'idle',
      summary: '样本 0 行',
      detail: '',
    };
  }
  const duplicateRows = Math.max(0, profile.rows - stats.nulls - stats.blanks - stats.distinct);
  const hasIssue = stats.nulls > 0 || stats.blanks > 0 || duplicateRows > 0;
  if (!hasIssue) {
    return {
      tone: 'ok',
      summary: `样本 ${profile.rows} 行 · 缺失 0 · 空白 0 · 不同值 ${stats.distinct}`,
      detail: '',
    };
  }
  return {
    tone: 'warn',
    summary: `样本 ${profile.rows} 行 · 缺失 ${stats.nulls} · 空白 ${stats.blanks} · 不同值 ${stats.distinct}`,
    detail: '存在缺失、空白或重复的值，请核对是否适合作为主键。',
  };
}

/** 格式化扩展表样本匹配预览：展示实际分母 valid、重复涉及行数、缺失/空白，valid=0 标无样本，<95% 提醒但不阻止。 */
export function formatExtensionMatchDisplay(
  match: ExtensionMatch | null | undefined,
): ExtensionMatchDisplay {
  if (!match) {
    return {
      tone: 'idle',
      summary: '样本待核验',
      detail: '样本范围：各表前 1,000 行（排序可能不同）',
      lowMatchWarning: false,
    };
  }
  if (match.valid === 0) {
    return {
      tone: 'idle',
      summary: '样本匹配：无样本（有效分母 0 行）',
      detail: `抽样 ${match.rows} 行 · 缺失 ${match.nulls} · 空白 ${match.blanks} · 样本范围：各表前 1,000 行（排序可能不同）`,
      lowMatchWarning: false,
    };
  }
  const ratio = match.matched / match.valid;
  const pct = (ratio * 100).toFixed(1);
  const lowMatch = ratio < 0.95;
  const hasDup = match.duplicate > 0;
  const parts: string[] = [
    `抽样 ${match.rows} 行`,
    `缺失 ${match.nulls}`,
    `空白 ${match.blanks}`,
    `重复涉及 ${match.duplicate} 行`,
    '样本范围：各表前 1,000 行（排序可能不同）',
  ];
  if (lowMatch) {
    parts.push('匹配率低于 95%，请核对关联列');
  }
  if (hasDup) {
    parts.push('存在重复键（扩展表每个键最多一行）');
  }

  return {
    tone: lowMatch || hasDup ? 'warn' : 'ok',
    summary: `样本匹配 ${match.matched}/${match.valid}（${pct}%）`,
    detail: parts.join(' · '),
    lowMatchWarning: lowMatch,
  };
}
