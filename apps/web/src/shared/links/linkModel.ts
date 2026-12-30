// 链接类型纯逻辑模型：声明类型、基数方向推算、双向名称建议、草稿组装与状态转换。
import type {
  DataTableDetail,
  DefinitionDetail,
  PropertyDraft,
  SourceColumn,
} from '../api/definitions';
import type {
  ColumnBinding,
  DefinitionLabels,
  DefinitionStatus,
  DefinitionVisibility,
  LinkCardinality,
  LinkDetail,
  LinkDraft,
  LinkSource,
  LinkSummary,
  TableBinding,
} from '../api/links';
import type { ParsedProblem, SessionDomain } from '../api/requests';
import { normalizeDefinitionLabels, suggestApiName } from '../reusable';

export type LinkSourceKind = 'fk' | 'joinTable' | 'via';
export type LinkWizardMode = 'create' | 'edit';
export type LinkWizardStepId = 'type' | 'keys' | 'naming' | 'confirm';

export const LINK_CARDINALITY_LABELS: Record<LinkCardinality, string> = {
  oneToMany: '一对多',
  oneToOne: '一对一',
  manyToMany: '多对多',
};

export const LINK_SOURCE_KIND_LABELS: Record<LinkSourceKind, string> = {
  fk: '外键',
  joinTable: '关联表',
  via: '中间对象',
};

export const LINK_STATUS_LABELS: Record<DefinitionStatus, string> = {
  trial: '试用',
  active: '正式',
  deprecated: '已停用',
};

export const LINK_VISIBILITY_LABELS: Record<DefinitionVisibility, string> = {
  prominent: '重点',
  normal: '普通',
  hidden: '隐藏',
};

export const LINK_PROPERTY_TYPE_LABELS: Record<string, string> = {
  string: '文本',
  integer: '整数',
  decimal: '小数',
  boolean: '布尔',
  date: '日期',
  timestamp: '时间戳',
};

export interface LinkCommitPlan {
  readonly kind: 'create' | 'save';
  readonly changeId: string;
  readonly stableId: string | null;
  readonly precondition:
    | { readonly kind: 'first-draft' }
    | { readonly kind: 'existing-draft'; readonly etag: string }
    | null;
  readonly idempotencyKey: string;
  readonly payload: LinkDraft;
}

export interface LinkWizardState {
  readonly mode: LinkWizardMode;
  readonly domainId: string;
  readonly step: LinkWizardStepId;
  readonly stableId: string | null;
  readonly status: DefinitionStatus;
  readonly isPublished: boolean;
  /** 打开编辑时真实捕获的基线版本与强 ETag，重开恢复绝不悄悄替换基线。 */
  readonly baselineRevision: number | null;
  readonly baselineEtag: string | null;
  readonly itemRevision: number | null;
  readonly itemEtag: string | null;
  readonly sourceKind: LinkSourceKind;
  readonly cardinality: LinkCardinality;
  readonly fromObjectId: string | null;
  readonly toObjectId: string | null;
  /** 外键模式：to 端对象上所选的外键属性 stableId。 */
  readonly fkPropertyId: string | null;
  /** 独立关联表模式：表绑定、对应 from/to 主键的两列绑定，以及表修订信息。 */
  readonly joinTable: TableBinding | null;
  readonly joinTableDetail: DataTableDetail | null;
  readonly joinFromColumn: ColumnBinding | null;
  readonly joinToColumn: ColumnBinding | null;
  /** 经中间对象模式：中间对象 ID 与两条具体外键链接 ID。 */
  readonly viaObjectId: string | null;
  readonly viaFromLinkId: string | null;
  readonly viaToLinkId: string | null;
  /** 命名与说明字段。 */
  readonly name: string;
  readonly userEditedName: boolean;
  readonly apiName: string;
  readonly userEditedApiName: boolean;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly visibility: DefinitionVisibility | '';
  readonly labels?: DefinitionLabels;
  /** 多对多链接绑定的分摊规则稳定标识；未绑定或非多对多时为 null。 */
  readonly attribution: string | null;
  readonly fromEndName: string;
  readonly userEditedFromEndName: boolean;
  readonly fromEndApiName: string;
  readonly userEditedFromEndApiName: boolean;
  readonly fromEndSentence: string;
  readonly userEditedFromEndSentence: boolean;
  readonly toEndName: string;
  readonly userEditedToEndName: boolean;
  readonly toEndApiName: string;
  readonly userEditedToEndApiName: boolean;
  readonly toEndSentence: string;
  readonly userEditedToEndSentence: boolean;
  /** 网络结果未明时保留原幂等键与原正文，避免重试重复创建。 */
  readonly pendingCommitPlan: LinkCommitPlan | null;
  readonly pendingCommitError: ParsedProblem | null;
}

export interface DirectionalLinkView {
  readonly direction: 'from' | 'to';
  readonly counterpartId: string;
  readonly counterpartName: string;
  readonly counterpartApiName?: string;
  readonly endName: string;
  readonly endApiName?: string;
  readonly sentence: string;
  readonly limit: 'one' | 'many';
  readonly limitLabel: string;
}

export interface InferredForeignKeyMatch {
  /** keep 表示当前方向（from=主键端，to=外键端）成立；swap 表示对调方向后成立。 */
  readonly action: 'keep' | 'swap';
  readonly pkObjectId: string;
  readonly pkObjectName: string;
  readonly fkObjectId: string;
  readonly fkObjectName: string;
  readonly fkPropertyId: string;
  readonly fkPropertyName: string;
}

function normalizeKeyIdentifier(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || /[^\x20-\x7E]/.test(trimmed)) {
    return null;
  }
  const normalized = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '');
  // 排除过短或纯通用名 id，避免低置信度误猜
  if (normalized.length < 3 || normalized === 'id') {
    return null;
  }
  return normalized;
}

function collectPropertyKeyTokens(prop: PropertyDraft): Set<string> {
  const tokens = new Set<string>();
  const apiToken = normalizeKeyIdentifier(prop.apiName);
  if (apiToken) {
    tokens.add(apiToken);
  }
  if (prop.source?.kind === 'column') {
    const colToken = normalizeKeyIdentifier(prop.source.name);
    if (colToken) {
      tokens.add(colToken);
    }
  }
  return tokens;
}

function findUniqueNonPkForeignKeyCandidates(
  pkOwner: DefinitionDetail,
  fkOwner: DefinitionDetail,
): Array<{ readonly stableId: string; readonly displayName: string }> {
  const pkId = pkOwner.document.primaryKey?.trim();
  if (!pkId) {
    return [];
  }
  const pkProp = (pkOwner.document.properties ?? []).find((prop) => prop.stableId === pkId);
  if (!pkProp || !pkProp.baseType) {
    return [];
  }
  const pkTokens = collectPropertyKeyTokens(pkProp);
  if (pkTokens.size === 0) {
    return [];
  }

  const fkOwnerPkId = fkOwner.document.primaryKey?.trim() ?? null;
  const matches: Array<{ readonly stableId: string; readonly displayName: string }> = [];

  for (const candidate of fkOwner.document.properties ?? []) {
    if (!candidate.stableId) {
      continue;
    }
    // 仅匹配对端非主键且同基础类型的属性
    if (fkOwnerPkId && candidate.stableId === fkOwnerPkId) {
      continue;
    }
    if (candidate.baseType !== pkProp.baseType) {
      continue;
    }
    const candTokens = collectPropertyKeyTokens(candidate);
    let matched = false;
    for (const token of candTokens) {
      if (pkTokens.has(token)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      matches.push({
        stableId: candidate.stableId,
        displayName: candidate.name?.trim() || candidate.apiName?.trim() || candidate.stableId,
      });
    }
  }

  return matches;
}

/**
 * 外键方向与候选外键高置信度推荐：
 * 仅当一端主键名与对端唯一同名同型非主键（如 provider_id）精确匹配，且反方向无匹配时才推荐方向与外键；
 * 出现重复候选、双向歧义、类型不符或自环时返回 null，绝不猜测。
 */
export function inferForeignKeyDirectionAndProperty(
  fromDetail: DefinitionDetail | null,
  toDetail: DefinitionDetail | null,
): InferredForeignKeyMatch | null {
  if (!fromDetail || !toDetail) {
    return null;
  }
  const fromId = fromDetail.document.stableId;
  const toId = toDetail.document.stableId;
  if (!fromId || !toId || fromId === toId) {
    return null;
  }

  const forwardMatches = findUniqueNonPkForeignKeyCandidates(fromDetail, toDetail);
  const reverseMatches = findUniqueNonPkForeignKeyCandidates(toDetail, fromDetail);

  if (forwardMatches.length === 1 && reverseMatches.length === 0) {
    const picked = forwardMatches[0]!;
    return {
      action: 'keep',
      pkObjectId: fromId,
      pkObjectName: fromDetail.document.name?.trim() || '起点对象',
      fkObjectId: toId,
      fkObjectName: toDetail.document.name?.trim() || '终点对象',
      fkPropertyId: picked.stableId,
      fkPropertyName: picked.displayName,
    };
  }

  if (reverseMatches.length === 1 && forwardMatches.length === 0) {
    const picked = reverseMatches[0]!;
    return {
      action: 'swap',
      pkObjectId: toId,
      pkObjectName: toDetail.document.name?.trim() || '终点对象',
      fkObjectId: fromId,
      fkObjectName: fromDetail.document.name?.trim() || '起点对象',
      fkPropertyId: picked.stableId,
      fkPropertyName: picked.displayName,
    };
  }

  return null;
}

export interface LinkApprovalScopeDomain {
  readonly id: string;
  readonly name: string;
  readonly isPublic: boolean;
}

export interface LinkApprovalScopePreview {
  readonly isCrossDomain: boolean;
  readonly includesPublicEndpoint: boolean;
  readonly involvedDomains: readonly LinkApprovalScopeDomain[];
  readonly summaryText: string | null;
}

/** 根据链接归属分组与两端对象所属分组，预告发布时的实际跨组审批范围（含公共分组端说明）。 */
export function computeLinkApprovalScope(params: {
  readonly linkDomainId: string;
  readonly fromDomainId: string | null | undefined;
  readonly toDomainId: string | null | undefined;
  readonly domains: readonly SessionDomain[];
}): LinkApprovalScopePreview {
  const { linkDomainId, fromDomainId, toDomainId, domains } = params;
  const domainById = new Map(domains.map((domain) => [domain.id, domain]));
  const orderedIds: string[] = [];
  for (const raw of [linkDomainId, fromDomainId, toDomainId]) {
    const id = raw?.trim();
    if (id && !orderedIds.includes(id)) {
      orderedIds.push(id);
    }
  }

  const involvedDomains: LinkApprovalScopeDomain[] = orderedIds.map((id) => {
    const found = domainById.get(id);
    return {
      id,
      name: found?.name ?? '其他分组',
      isPublic: Boolean(found?.isPublic),
    };
  });

  const isCrossDomain = involvedDomains.length > 1;
  const includesPublicEndpoint = [fromDomainId, toDomainId].some((id) => {
    const normalized = id?.trim();
    return Boolean(normalized && domainById.get(normalized)?.isPublic);
  });

  if (!isCrossDomain) {
    return {
      isCrossDomain: false,
      includesPublicEndpoint,
      involvedDomains,
      summaryText: null,
    };
  }

  const namesText = involvedDomains.map((d) => d.name).join('、');
  const summaryText = `预计审批分组　${namesText}`;

  return {
    isCrossDomain: true,
    includesPublicEndpoint,
    involvedDomains,
    summaryText,
  };
}

/** 按基数推算两端数量上限：from 为起点（外键主键端），to 为终点（外键所在端）。 */
export function computeCardinalityLimits(cardinality: LinkCardinality): {
  fromLimit: 'one' | 'many';
  toLimit: 'one' | 'many';
} {
  if (cardinality === 'oneToOne') {
    return { fromLimit: 'one', toLimit: 'one' };
  }
  if (cardinality === 'manyToMany') {
    return { fromLimit: 'many', toLimit: 'many' };
  }
  return { fromLimit: 'many', toLimit: 'one' };
}

/** 按实际两端对象名与基数动态生成相对数量预览，不硬编码示例对象。 */
export function buildRelativeQuantityPreview(
  fromName: string,
  toName: string,
  cardinality: LinkCardinality,
): {
  fromSentence: string;
  toSentence: string;
  fromLimit: 'one' | 'many';
  toLimit: 'one' | 'many';
} {
  const fromLabel = fromName.trim() || '起点对象';
  const toLabel = toName.trim() || '终点对象';
  const { fromLimit, toLimit } = computeCardinalityLimits(cardinality);

  if (cardinality === 'oneToOne') {
    return {
      fromSentence: `一个${fromLabel}最多对应一个${toLabel}`,
      toSentence: `一个${toLabel}最多对应一个${fromLabel}`,
      fromLimit,
      toLimit,
    };
  }
  if (cardinality === 'manyToMany') {
    return {
      fromSentence: `一个${fromLabel}可以对应多个${toLabel}`,
      toSentence: `一个${toLabel}可以对应多个${fromLabel}`,
      fromLimit,
      toLimit,
    };
  }
  return {
    fromSentence: `一个${fromLabel}可以有多个${toLabel}`,
    toSentence: `一个${toLabel}最多属于一个${fromLabel}`,
    fromLimit,
    toLimit,
  };
}

/** 判断某链接来源种类允许选择的基数列表。 */
export function getAllowedCardinalities(sourceKind: LinkSourceKind): readonly LinkCardinality[] {
  return sourceKind === 'fk' ? ['oneToMany', 'oneToOne'] : ['manyToMany'];
}

export function getDefaultCardinalityForSource(sourceKind: LinkSourceKind): LinkCardinality {
  return sourceKind === 'fk' ? 'oneToMany' : 'manyToMany';
}

function toCamelCaseAscii(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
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
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return '';
  }
  const joined = parts
    .map((p, idx) => {
      const lower = p.toLowerCase();
      return idx === 0 ? lower : `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join('');
  return /^[a-z][A-Za-z0-9]{0,60}$/.test(joined) ? joined : '';
}

function toPascalCaseAscii(raw: string | undefined): string {
  const camel = toCamelCaseAscii(raw);
  return camel ? `${camel.charAt(0).toUpperCase()}${camel.slice(1)}` : '';
}

function pluralizeAsciiCamel(base: string): string {
  if (!base) {
    return '';
  }
  if (base.endsWith('s') || base.endsWith('x') || base.endsWith('ch') || base.endsWith('sh')) {
    return `${base}es`;
  }
  if (base.length > 2 && base.endsWith('y') && !/[aeiou]y$/i.test(base)) {
    return `${base.slice(0, -1)}ies`;
  }
  return `${base}s`;
}

/** 按当前两端对象名称、API 名与基数生成建议命名；不会覆盖任何用户已手动编辑的字段。 */
export function applySuggestedLinkNames(
  prev: LinkWizardState,
  fromInfo: { readonly id: string; readonly name: string; readonly apiName?: string } | null,
  toInfo: { readonly id: string; readonly name: string; readonly apiName?: string } | null,
): LinkWizardState {
  if (!fromInfo || !toInfo) {
    return prev;
  }
  const fromName = fromInfo.name.trim() || '起点对象';
  const toName = toInfo.name.trim() || '终点对象';
  const preview = buildRelativeQuantityPreview(fromName, toName, prev.cardinality);
  const isSelf = fromInfo.id === toInfo.id;

  const fromPascal =
    toPascalCaseAscii(fromInfo.apiName) ||
    suggestApiName(fromName, { style: 'pascal', fallbackPrefix: 'Object' });
  const toPascal =
    toPascalCaseAscii(toInfo.apiName) ||
    suggestApiName(toName, { style: 'pascal', fallbackPrefix: 'Object' });
  const suggestedTopApi =
    fromPascal && toPascal && fromPascal.length + toPascal.length + 2 <= 64
      ? `${fromPascal}To${toPascal}`
      : '';

  const rawFromEndApi =
    toCamelCaseAscii(toInfo.apiName) ||
    suggestApiName(toName, { style: 'camel', fallbackPrefix: 'item' });
  const rawToEndApi =
    toCamelCaseAscii(fromInfo.apiName) ||
    suggestApiName(fromName, { style: 'camel', fallbackPrefix: 'item' });

  let suggestedFromEndApi =
    preview.fromLimit === 'many' ? pluralizeAsciiCamel(rawFromEndApi) : rawFromEndApi;
  let suggestedToEndApi =
    preview.toLimit === 'many' ? pluralizeAsciiCamel(rawToEndApi) : rawToEndApi;

  if (isSelf && suggestedFromEndApi && suggestedFromEndApi === suggestedToEndApi) {
    const pascal =
      toPascalCaseAscii(toInfo.apiName) ||
      suggestApiName(toName, { style: 'pascal', fallbackPrefix: 'Object' });
    if (pascal && pascal.length <= 54) {
      suggestedFromEndApi =
        preview.fromLimit === 'many' ? pluralizeAsciiCamel(`child${pascal}`) : `next${pascal}`;
      suggestedToEndApi =
        preview.toLimit === 'many' ? pluralizeAsciiCamel(`parent${pascal}`) : `parent${pascal}`;
    }
  }

  const suggestedFromEndName = isSelf ? `关联${toName}` : toName;
  const suggestedToEndName = isSelf ? `所属${fromName}` : fromName;
  const suggestedTopName = `${fromName}关联${toName}`;

  const nextName = prev.userEditedName ? prev.name : suggestedTopName;
  const nextApiName = prev.userEditedApiName ? prev.apiName : suggestedTopApi;
  const nextFromEndName = prev.userEditedFromEndName ? prev.fromEndName : suggestedFromEndName;
  const nextFromEndApi = prev.userEditedFromEndApiName ? prev.fromEndApiName : suggestedFromEndApi;
  const nextFromSentence = prev.userEditedFromEndSentence
    ? prev.fromEndSentence
    : preview.fromSentence;
  const nextToEndName = prev.userEditedToEndName ? prev.toEndName : suggestedToEndName;
  const nextToEndApi = prev.userEditedToEndApiName ? prev.toEndApiName : suggestedToEndApi;
  const nextToSentence = prev.userEditedToEndSentence ? prev.toEndSentence : preview.toSentence;

  if (
    nextName === prev.name &&
    nextApiName === prev.apiName &&
    nextFromEndName === prev.fromEndName &&
    nextFromEndApi === prev.fromEndApiName &&
    nextFromSentence === prev.fromEndSentence &&
    nextToEndName === prev.toEndName &&
    nextToEndApi === prev.toEndApiName &&
    nextToSentence === prev.toEndSentence
  ) {
    return prev;
  }

  return {
    ...prev,
    name: nextName,
    apiName: nextApiName,
    fromEndName: nextFromEndName,
    fromEndApiName: nextFromEndApi,
    fromEndSentence: nextFromSentence,
    toEndName: nextToEndName,
    toEndApiName: nextToEndApi,
    toEndSentence: nextToSentence,
  };
}

/** 初始化新建或编辑链接的向导状态；支持预选起点与可选终点对象（含自环）。 */
export function createInitialLinkWizardState(params: {
  mode: LinkWizardMode;
  domainId: string;
  initialFromObjectId?: string | null;
  initialToObjectId?: string | null;
  initialEditStep?: 'naming' | 'keys';
  existingDetail?: LinkDetail | null;
  existingEtag?: string | null;
}): LinkWizardState {
  const {
    mode,
    domainId,
    initialFromObjectId,
    initialToObjectId,
    existingDetail,
    existingEtag,
  } = params;

  if (mode === 'edit' && existingDetail) {
    const doc = existingDetail.document;
    const src = doc.source;
    const sourceKind: LinkSourceKind = src?.kind ?? existingDetail.summary.sourceKind ?? 'fk';
    const fromPublishedRelease = Boolean(
      (doc.stableId ?? existingDetail.summary.id) && existingDetail.revision === undefined,
    );
    const isPublished = Boolean(
      fromPublishedRelease || doc.status === 'active' || doc.status === 'deprecated',
    );
    const itemRevision = typeof existingDetail.revision === 'number' ? existingDetail.revision : null;
    const itemEtag = existingEtag ?? null;
    const name = doc.name ?? existingDetail.summary.name ?? '';
    const apiName = doc.apiName ?? existingDetail.summary.apiName ?? '';
    const fromEnd = { ...existingDetail.summary.ends?.from, ...doc.ends?.from };
    const toEnd = { ...existingDetail.summary.ends?.to, ...doc.ends?.to };
    return {
      mode: 'edit',
      domainId: doc.domainId || domainId,
      step: params.initialEditStep ?? 'keys',
      stableId: doc.stableId ?? existingDetail.summary.id,
      status: doc.status ?? existingDetail.summary.status ?? 'trial',
      isPublished,
      baselineRevision: itemRevision,
      baselineEtag: itemEtag,
      itemRevision,
      itemEtag,
      sourceKind,
      cardinality: doc.cardinality,
      fromObjectId: doc.from,
      toObjectId: doc.to,
      fkPropertyId: src?.kind === 'fk' ? src.property : null,
      joinTable: src?.kind === 'joinTable' ? src.table : null,
      joinTableDetail: null,
      joinFromColumn: src?.kind === 'joinTable' ? src.fromColumn : null,
      joinToColumn: src?.kind === 'joinTable' ? src.toColumn : null,
      viaObjectId: src?.kind === 'via' ? src.objectType : null,
      viaFromLinkId: src?.kind === 'via' ? src.fromLink : null,
      viaToLinkId: src?.kind === 'via' ? src.toLink : null,
      name,
      userEditedName: Boolean(name.trim()),
      apiName,
      userEditedApiName: Boolean(apiName.trim()),
      description: doc.description ?? '',
      aliases: doc.aliases ? [...doc.aliases] : [],
      visibility: doc.visibility ?? '',
      labels: normalizeDefinitionLabels(doc.labels),
      attribution: doc.cardinality === 'manyToMany' ? doc.attribution?.trim() || null : null,
      fromEndName: fromEnd?.name ?? '',
      userEditedFromEndName: Boolean(fromEnd?.name?.trim()),
      fromEndApiName: fromEnd?.apiName ?? '',
      userEditedFromEndApiName: Boolean(fromEnd?.apiName?.trim()),
      fromEndSentence: fromEnd?.sentence ?? '',
      userEditedFromEndSentence: Boolean(fromEnd?.sentence?.trim()),
      toEndName: toEnd?.name ?? '',
      userEditedToEndName: Boolean(toEnd?.name?.trim()),
      toEndApiName: toEnd?.apiName ?? '',
      userEditedToEndApiName: Boolean(toEnd?.apiName?.trim()),
      toEndSentence: toEnd?.sentence ?? '',
      userEditedToEndSentence: Boolean(toEnd?.sentence?.trim()),
      pendingCommitPlan: null,
      pendingCommitError: null,
    };
  }

  return {
    mode: 'create',
    domainId,
    step: 'type',
    stableId: null,
    status: 'trial',
    isPublished: false,
    baselineRevision: null,
    baselineEtag: null,
    itemRevision: null,
    itemEtag: null,
    sourceKind: 'fk',
    cardinality: 'oneToMany',
    fromObjectId: initialFromObjectId ?? null,
    toObjectId: initialToObjectId ?? null,
    fkPropertyId: null,
    joinTable: null,
    joinTableDetail: null,
    joinFromColumn: null,
    joinToColumn: null,
    viaObjectId: null,
    viaFromLinkId: null,
    viaToLinkId: null,
    name: '',
    userEditedName: false,
    apiName: '',
    userEditedApiName: false,
    description: '',
    aliases: [],
    visibility: '',
    labels: undefined,
    attribution: null,
    fromEndName: '',
    userEditedFromEndName: false,
    fromEndApiName: '',
    userEditedFromEndApiName: false,
    fromEndSentence: '',
    userEditedFromEndSentence: false,
    toEndName: '',
    userEditedToEndName: false,
    toEndApiName: '',
    userEditedToEndApiName: false,
    toEndSentence: '',
    userEditedToEndSentence: false,
    pendingCommitPlan: null,
    pendingCommitError: null,
  };
}

/** 交换两端方向并保留已手填的名称、API 名、短句与映射路径（已发布链接禁止交换）。 */
export function swapLinkWizardDirection(prev: LinkWizardState): LinkWizardState {
  if (prev.isPublished) {
    return prev;
  }
  return {
    ...prev,
    fromObjectId: prev.toObjectId,
    toObjectId: prev.fromObjectId,
    fkPropertyId: prev.sourceKind === 'fk' ? null : prev.fkPropertyId,
    joinFromColumn: prev.joinToColumn,
    joinToColumn: prev.joinFromColumn,
    viaFromLinkId: prev.viaToLinkId,
    viaToLinkId: prev.viaFromLinkId,
    fromEndName: prev.toEndName,
    userEditedFromEndName: prev.userEditedToEndName,
    fromEndApiName: prev.toEndApiName,
    userEditedFromEndApiName: prev.userEditedToEndApiName,
    fromEndSentence: prev.toEndSentence,
    userEditedFromEndSentence: prev.userEditedToEndSentence,
    toEndName: prev.fromEndName,
    userEditedToEndName: prev.userEditedFromEndName,
    toEndApiName: prev.fromEndApiName,
    userEditedToEndApiName: prev.userEditedFromEndApiName,
    toEndSentence: prev.fromEndSentence,
    userEditedToEndSentence: prev.userEditedFromEndSentence,
  };
}

/** 按契约构造 TableBinding（表 UUID 存在且非空才携带）。 */
export function buildJoinTableBinding(detail: DataTableDetail): TableBinding {
  const { table } = detail;
  const binding: TableBinding = {
    tableId: table.id,
    schemaId: table.schemaId,
    namespace: table.namespace,
    name: table.name,
  };
  if (table.tableUuid?.trim()) {
    binding.tableUuid = table.tableUuid.trim();
  }
  return binding;
}

/** 按契约构造 ColumnBinding（fieldId 存在才携带，完整保留原生类型含精度标度）。 */
export function buildJoinColumnBinding(tableId: string, col: SourceColumn): ColumnBinding {
  const binding: ColumnBinding = {
    kind: 'column',
    tableId,
    name: col.name,
    nativeType: col.nativeType,
  };
  if (typeof col.fieldId === 'number' && Number.isFinite(col.fieldId)) {
    binding.fieldId = col.fieldId;
  }
  return binding;
}

export function isSameColumnSelection(
  binding: ColumnBinding | null,
  col: SourceColumn,
): boolean {
  if (!binding) {
    return false;
  }
  if (typeof binding.fieldId === 'number' && typeof col.fieldId === 'number') {
    return binding.fieldId === col.fieldId;
  }
  return binding.name === col.name;
}

/** 按向导当前连接选择字段构造 LinkSource；选择不完整时返回 null。 */
export function buildLinkSourceFromParts(parts: {
  readonly sourceKind: LinkSourceKind;
  readonly fkPropertyId: string | null;
  readonly joinTable: TableBinding | null;
  readonly joinFromColumn: ColumnBinding | null;
  readonly joinToColumn: ColumnBinding | null;
  readonly viaObjectId: string | null;
  readonly viaFromLinkId: string | null;
  readonly viaToLinkId: string | null;
}): LinkSource | null {
  if (parts.sourceKind === 'fk') {
    return parts.fkPropertyId ? { kind: 'fk', property: parts.fkPropertyId } : null;
  }
  if (parts.sourceKind === 'joinTable') {
    if (!parts.joinTable || !parts.joinFromColumn || !parts.joinToColumn) {
      return null;
    }
    return {
      kind: 'joinTable',
      table: parts.joinTable,
      fromColumn: parts.joinFromColumn,
      toColumn: parts.joinToColumn,
    };
  }
  if (!parts.viaObjectId || !parts.viaFromLinkId || !parts.viaToLinkId) {
    return null;
  }
  return {
    kind: 'via',
    objectType: parts.viaObjectId,
    fromLink: parts.viaFromLinkId,
    toLink: parts.viaToLinkId,
  };
}

/** 构造可供提交或抽样的 LinkSource；选择不完整时返回 null。 */
export function buildLinkSourceFromWizard(state: LinkWizardState): LinkSource | null {
  return buildLinkSourceFromParts(state);
}

/** 将向导状态组装为符合契约的整份 LinkDraft 正文（新建省略 stableId）。 */
export function buildLinkDraftFromWizard(state: LinkWizardState): LinkDraft | null {
  if (!state.fromObjectId || !state.toObjectId) {
    return null;
  }
  const source = buildLinkSourceFromParts(state);
  if (!source) {
    return null;
  }

  const fromEnd: LinkDraft['ends']['from'] = {};
  if (state.fromEndName.trim()) {
    fromEnd.name = state.fromEndName.trim();
  }
  if (state.fromEndApiName.trim()) {
    fromEnd.apiName = state.fromEndApiName.trim();
  }
  if (state.fromEndSentence.trim()) {
    fromEnd.sentence = state.fromEndSentence.trim();
  }

  const toEnd: LinkDraft['ends']['to'] = {};
  if (state.toEndName.trim()) {
    toEnd.name = state.toEndName.trim();
  }
  if (state.toEndApiName.trim()) {
    toEnd.apiName = state.toEndApiName.trim();
  }
  if (state.toEndSentence.trim()) {
    toEnd.sentence = state.toEndSentence.trim();
  }

  const draft: LinkDraft = {
    kind: 'linkType',
    domainId: state.domainId,
    from: state.fromObjectId,
    to: state.toObjectId,
    cardinality: state.cardinality,
    ends: {
      from: fromEnd,
      to: toEnd,
    },
    source,
  };

  if (state.stableId) {
    draft.stableId = state.stableId;
    draft.status = state.status;
  }
  if (state.name.trim()) {
    draft.name = state.name.trim();
  }
  if (state.apiName.trim()) {
    draft.apiName = state.apiName.trim();
  }
  if (state.description.trim()) {
    draft.description = state.description;
  }
  const cleanAliases = state.aliases.map((a) => a.trim()).filter(Boolean);
  if (cleanAliases.length > 0) {
    draft.aliases = cleanAliases;
  }
  if (state.visibility) {
    draft.visibility = state.visibility;
  }
  const cleanLabels = normalizeDefinitionLabels(state.labels);
  if (cleanLabels) {
    draft.labels = cleanLabels;
  }
  const cleanAttribution = state.attribution?.trim();
  if (state.cardinality === 'manyToMany' && cleanAttribution) {
    draft.attribution = cleanAttribution;
  }
  return draft;
}

/** 序列化用于比对提交前后草稿内容差异（剥离 stableId 与 status 以便与新建提交正文直接对齐）。 */
export function serializeLinkDraftContent(draft: LinkDraft | null): string {
  if (!draft) {
    return '';
  }
  const normalized = {
    kind: draft.kind,
    domainId: draft.domainId,
    from: draft.from,
    to: draft.to,
    cardinality: draft.cardinality,
    name: draft.name ?? '',
    apiName: draft.apiName ?? '',
    description: draft.description ?? '',
    aliases: draft.aliases ?? [],
    visibility: draft.visibility ?? '',
    labels: normalizeDefinitionLabels(draft.labels) ?? null,
    ends: {
      from: {
        name: draft.ends.from.name ?? '',
        apiName: draft.ends.from.apiName ?? '',
        sentence: draft.ends.from.sentence ?? '',
      },
      to: {
        name: draft.ends.to.name ?? '',
        apiName: draft.ends.to.apiName ?? '',
        sentence: draft.ends.to.sentence ?? '',
      },
    },
    source: draft.source,
    attribution: draft.attribution ?? '',
  };
  return JSON.stringify(normalized);
}

/** 从指定对象视角生成该条链接的展示项（自连关系返回两个视角）。 */
export function buildDirectionalViewsForObject(
  link: LinkSummary,
  objectId: string,
): readonly DirectionalLinkView[] {
  const views: DirectionalLinkView[] = [];
  const fallback = buildRelativeQuantityPreview(link.fromName, link.toName, link.cardinality);

  if (link.from === objectId) {
    views.push({
      direction: 'from',
      counterpartId: link.to,
      counterpartName: link.toName,
      counterpartApiName: link.toApiName,
      endName: link.ends.from.name?.trim() || link.toName,
      endApiName: link.ends.from.apiName?.trim() || undefined,
      sentence: link.ends.from.sentence?.trim() || fallback.fromSentence,
      limit: link.fromLimit,
      limitLabel: link.fromLimit === 'one' ? '最多 1 个' : '多个',
    });
  }
  if (link.to === objectId) {
    views.push({
      direction: 'to',
      counterpartId: link.from,
      counterpartName: link.fromName,
      counterpartApiName: link.fromApiName,
      endName: link.ends.to.name?.trim() || link.fromName,
      endApiName: link.ends.to.apiName?.trim() || undefined,
      sentence: link.ends.to.sentence?.trim() || fallback.toSentence,
      limit: link.toLimit,
      limitLabel: link.toLimit === 'one' ? '最多 1 个' : '多个',
    });
  }
  return views;
}

/** 构造用于两行短句展示的标准双向摘要（缺手填短句时按对象名与基数补全）。 */
export function resolveLinkSentences(link: LinkSummary): {
  fromSentence: string;
  toSentence: string;
} {
  const fallback = buildRelativeQuantityPreview(link.fromName, link.toName, link.cardinality);
  return {
    fromSentence: link.ends.from.sentence?.trim() || fallback.fromSentence,
    toSentence: link.ends.to.sentence?.trim() || fallback.toSentence,
  };
}
