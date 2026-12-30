// 登记查询（Doris 视图）纯业务逻辑：API 名建议、读法与列映射业务化解析、换版差异、载荷构造、指针定位、视图对照判定与试算结果格式化。
import type {
  AggregateMetric,
  CheckRun,
  DefinitionLabels,
  DefinitionStatus,
  FunctionReferenceMap,
  HealthFinding,
  HealthReport,
  MetricResult,
  ObjectFilter,
  QueryDraft,
  QueryPreview,
  QueryProposal,
  QueryTrialPage,
  ResolvedPropertyRef,
  SavedQueryDraft,
  ViewPath,
  ViewRequest,
} from '../../../shared/api/rules';
import {
  formatDigestShort,
  type FunctionDiffRow,
  parseAliasesText,
  resolveObjectDisplayName,
  RULE_AGGREGATE_OP_LABELS,
  RULE_IMPL_KIND_LABELS,
  type RuleApiNameCheckState,
  type RuleFieldIssue,
  type RuleFieldWarning,
  type RuleFormAutoSnapshot,
  type RuleFormState,
  TOP_API_NAME_PATTERN,
  validateRuleApiNameFormat,
} from './ruleModel';

export const QUERY_OPERATION_LABELS: Record<'objects' | 'aggregate', string> = {
  objects: '明细',
  aggregate: '统计',
};

export function queryCategoryLabel(operation?: 'objects' | 'aggregate'): string {
  return operation ? QUERY_OPERATION_LABELS[operation] + '查询' : '查询';
}

const QUERY_TIME_UNIT_LABELS: Record<'second' | 'minute' | 'hour' | 'day', string> = {
  second: '秒',
  minute: '分钟',
  hour: '小时',
  day: '天',
};

const QUERY_FILTER_OP_LABELS: Record<string, string> = {
  eq: '=',
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  startsWith: '开头为',
  contains: '包含',
  in: '属于',
};

const UUID_LIKE_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface QueryColumnMappingRow {
  readonly viewColumn: string;
  readonly targetKind: 'property' | 'metric';
  readonly targetLabel: string;
  readonly propertyApiName?: string;
  readonly propertyBaseType?: ResolvedPropertyRef['baseType'];
  readonly unit?: string;
  readonly metricIndex?: number;
}

export interface QueryPointerLocation {
  readonly anchor: 'view' | 'request' | 'columns' | 'meta';
  readonly columnName: string | null;
  readonly fieldName: string;
  readonly label: string;
  readonly stepId: 'select' | 'review' | 'metadata';
}

export interface QueryViewComparisonNumbers {
  readonly definitionId: string;
  readonly onlyInView: number;
  readonly onlyInRequest: number;
  readonly duplicateKeys: number;
}

export type QueryComparisonState =
  | 'consistent'
  | 'mismatch'
  | 'cannot_compare'
  | 'running'
  | 'stale'
  | 'failed'
  | 'unchecked';

export interface QueryComparisonEvaluation {
  readonly state: QueryComparisonState;
  readonly comparison: QueryViewComparisonNumbers | null;
  readonly log006Findings: readonly HealthFinding[];
  readonly blockingFindings: readonly HealthFinding[];
  readonly otherFindings: readonly HealthFinding[];
  readonly activeRun: CheckRun | null;
  readonly latestRun: CheckRun | null;
  readonly finishedAt: string | null;
}

export interface QueryComparisonActionTarget {
  readonly key: string;
  readonly pointer: string;
  readonly anchor: 'view' | 'request' | 'columns';
  readonly label: string;
}

export interface QueryMismatchDisplay {
  readonly detailFindings: readonly HealthFinding[];
  readonly locatorActions: readonly QueryComparisonActionTarget[];
}

/** 由仓库视图入口名建议顶层大驼峰 API 名（去除常见 v_/vw_ 前缀，仅含 ASCII 字母与数字）。 */
export function suggestQueryApiName(entry: string | undefined): string {
  const raw = entry?.trim() ?? '';
  if (!raw) {
    return '';
  }
  const stripped = raw.replace(/^(?:vw|v)[_-]+/i, '');
  const tokens = stripped
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return '';
  }
  const combined = tokens
    .map((tok) => tok.charAt(0).toUpperCase() + tok.slice(1))
    .join('')
    .slice(0, 64);
  return TOP_API_NAME_PATTERN.test(combined) ? combined : '';
}

/** 格式化 Doris 视图三段路径（目录.库.视图）。 */
export function formatViewPath(view: ViewPath | undefined): string {
  if (!view) {
    return '—';
  }
  return [view.catalog, view.database, view.name].filter(Boolean).join('.');
}

/** 在引用表中按稳定编号或属性 API 名解析查询属性元信息。 */
export function resolveQueryPropertyRef(
  objectTypeId: string | undefined,
  propRef: string | undefined,
  refMap: FunctionReferenceMap,
): ResolvedPropertyRef | null {
  const key = propRef?.trim();
  if (!key) {
    return null;
  }
  const obj = objectTypeId ? refMap.objects.get(objectTypeId.trim()) : undefined;
  if (obj) {
    const byId = obj.properties.get(key);
    if (byId) {
      return byId;
    }
    for (const prop of obj.properties.values()) {
      if (prop.apiName === key) {
        return prop;
      }
    }
  }
  for (const candidate of refMap.objects.values()) {
    const byId = candidate.properties.get(key);
    if (byId) {
      return byId;
    }
    for (const prop of candidate.properties.values()) {
      if (prop.apiName === key) {
        return prop;
      }
    }
  }
  return null;
}

/** 解析查询引用的属性显示名；无法解析时不暴露 UUID 内部标识。 */
export function resolveQueryPropertyName(
  objectTypeId: string | undefined,
  propRef: string | undefined,
  refMap: FunctionReferenceMap,
): string {
  const key = propRef?.trim();
  if (!key) {
    return '未指定属性';
  }
  const resolved = resolveQueryPropertyRef(objectTypeId, key, refMap);
  if (resolved) {
    return resolved.name;
  }
  if (UUID_LIKE_PATTERN.test(key)) {
    return '已引用属性';
  }
  return key;
}

function formatFilterScalar(value: string | number | boolean): string {
  if (typeof value === 'boolean') {
    return value ? '是' : '否';
  }
  return String(value);
}

/** 将 ViewRequest.objectSet.where 转为可读中文条件，使用业务属性名。 */
export function formatQueryFilter(
  filter: ObjectFilter | undefined,
  objectTypeId: string | undefined,
  refMap: FunctionReferenceMap,
): string {
  if (!filter) {
    return '';
  }
  if ('conditions' in filter) {
    const joiner = filter.op === 'and' ? ' 且 ' : ' 或 ';
    const parts = (filter.conditions ?? [])
      .map((cond) => formatQueryFilter(cond, objectTypeId, refMap))
      .filter(Boolean);
    if (parts.length === 0) {
      return '';
    }
    return parts.length > 1 ? `(${parts.join(joiner)})` : parts[0];
  }
  if ('condition' in filter) {
    const inner = formatQueryFilter(filter.condition, objectTypeId, refMap);
    return inner ? `非（${inner}）` : '';
  }
  if (filter.op === 'isNull') {
    const prop = resolveQueryPropertyName(objectTypeId, filter.property, refMap);
    return `${prop} 为空`;
  }
  if ('left' in filter) {
    const left = resolveQueryPropertyName(objectTypeId, filter.left, refMap);
    const right = resolveQueryPropertyName(objectTypeId, filter.right, refMap);
    const opLabel = QUERY_FILTER_OP_LABELS[filter.cmp] ?? filter.cmp;
    return `${left} ${opLabel} ${right}`;
  }
  if ('values' in filter) {
    const prop = resolveQueryPropertyName(objectTypeId, filter.property, refMap);
    const vals = (filter.values ?? []).map(formatFilterScalar).join('、');
    return `${prop} 属于 [${vals}]`;
  }
  const prop = resolveQueryPropertyName(objectTypeId, filter.property, refMap);
  const opLabel = QUERY_FILTER_OP_LABELS[filter.op] ?? filter.op;
  return `${prop} ${opLabel} ${formatFilterScalar(filter.value)}`;
}

/** 将 AggregateMetric（从 0 开始索引）格式化为业务统计项描述与单位。 */
export function formatQueryMetric(
  metric: AggregateMetric | undefined,
  index: number,
  objectTypeId: string | undefined,
  refMap: FunctionReferenceMap,
): { readonly label: string; readonly unit?: string } {
  if (!metric) {
    return { label: `统计项 #${index + 1}` };
  }
  if (metric.op === 'count') {
    return { label: '记录数' };
  }
  const opLabel = RULE_AGGREGATE_OP_LABELS[metric.op] ?? metric.op;
  if (typeof metric.value === 'string') {
    const propRef = resolveQueryPropertyRef(objectTypeId, metric.value, refMap);
    const propName = propRef?.name ?? resolveQueryPropertyName(objectTypeId, metric.value, refMap);
    const unit = metric.op === 'countDistinct' ? undefined : propRef?.unit;
    return {
      label: `${propName} · ${opLabel}`,
      unit,
    };
  }
  if (metric.value && typeof metric.value === 'object' && 'elapsed' in metric.value) {
    const { start, end, unit } = metric.value.elapsed;
    const startName = resolveQueryPropertyName(objectTypeId, start, refMap);
    const endName = resolveQueryPropertyName(objectTypeId, end, refMap);
    const unitLabel = QUERY_TIME_UNIT_LABELS[unit] ?? unit;
    return {
      label: `时长（${startName} → ${endName}）· ${opLabel}`,
      unit: unitLabel,
    };
  }
  return { label: opLabel };
}

/** 将 ViewColumns 映射为结构化列表（区分业务属性与 0 起始统计项）。 */
export function buildQueryColumnMappings(
  doc: Pick<QueryProposal, 'objectType' | 'request' | 'columns'>,
  refMap: FunctionReferenceMap,
): QueryColumnMappingRow[] {
  const rows: QueryColumnMappingRow[] = [];
  const metrics = doc.request?.metrics ?? [];

  for (const [viewColumn, target] of Object.entries(doc.columns ?? {})) {
    if (typeof target === 'string') {
      const propRef = resolveQueryPropertyRef(doc.objectType, target, refMap);
      rows.push({
        viewColumn,
        targetKind: 'property',
        targetLabel: propRef?.name ?? resolveQueryPropertyName(doc.objectType, target, refMap),
        propertyApiName: propRef?.apiName ?? (!UUID_LIKE_PATTERN.test(target) ? target : undefined),
        propertyBaseType: propRef?.baseType,
        unit: propRef?.unit,
      });
    } else if (target && typeof target === 'object' && typeof target.metric === 'number') {
      const formatted = formatQueryMetric(metrics[target.metric], target.metric, doc.objectType, refMap);
      rows.push({
        viewColumn,
        targetKind: 'metric',
        targetLabel: formatted.label,
        unit: formatted.unit,
        metricIndex: target.metric,
      });
    }
  }
  return rows;
}

function unescapePointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

function parsePointerSegments(pointer: string): string[] {
  return pointer
    .trim()
    .replace(/^\//, '')
    .split('/')
    .filter((s) => s.length > 0)
    .map(unescapePointerSegment);
}

function formatRequestSummary(
  request: ViewRequest | undefined,
  objectTypeId: string | undefined,
  operation: 'objects' | 'aggregate',
  refMap: FunctionReferenceMap,
): string {
  if (!request) {
    return '无';
  }
  const parts: string[] = [];
  const whereText = formatQueryFilter(request.objectSet?.where, objectTypeId, refMap);
  if (whereText) {
    parts.push(`筛选：${whereText}`);
  }
  if (operation === 'objects') {
    const cols = (request.select ?? []).map((p) => resolveQueryPropertyName(objectTypeId, p, refMap));
    parts.push(cols.length > 0 ? `读取列：${cols.join('、')}` : '读取全部可见属性');
  } else {
    const groups = (request.groupBy ?? []).map((p) => resolveQueryPropertyName(objectTypeId, p, refMap));
    if (groups.length > 0) {
      parts.push(`分组：${groups.join('、')}`);
    }
    const metricLabels = (request.metrics ?? []).map(
      (m, i) => formatQueryMetric(m, i, objectTypeId, refMap).label,
    );
    if (metricLabels.length > 0) {
      parts.push(`统计：${metricLabels.join('、')}`);
    }
  }
  return parts.join('；') || '无';
}

function formatSingleColumnTarget(
  target: string | { metric: number } | undefined,
  doc: Pick<QueryProposal, 'objectType' | 'request'>,
  refMap: FunctionReferenceMap,
): string {
  if (!target) {
    return '无';
  }
  if (typeof target === 'string') {
    const propRef = resolveQueryPropertyRef(doc.objectType, target, refMap);
    const label = propRef?.name ?? resolveQueryPropertyName(doc.objectType, target, refMap);
    return propRef?.unit ? `${label}（${propRef.unit}）` : label;
  }
  const formatted = formatQueryMetric(
    doc.request?.metrics?.[target.metric],
    target.metric,
    doc.objectType,
    refMap,
  );
  return formatted.unit ? `${formatted.label}（${formatted.unit}）` : formatted.label;
}

/** 将查询重新登记预检的 current、changed 与 document 转为业务差异列表（旧值 → 新值）。 */
export function buildQueryChangeDiffs(
  current: SavedQueryDraft | undefined,
  nextDoc: QueryProposal,
  changedPointers: readonly string[] | undefined,
  refMap: FunctionReferenceMap,
): FunctionDiffRow[] {
  if (!current || !changedPointers || changedPointers.length === 0) {
    return [];
  }

  const rows: FunctionDiffRow[] = [];
  const seenKeys = new Set<string>();
  const pushUnique = (row: FunctionDiffRow): void => {
    if (seenKeys.has(row.key) || row.before === row.after) {
      return;
    }
    seenKeys.add(row.key);
    rows.push(row);
  };

  for (const rawPointer of changedPointers) {
    const segments = parsePointerSegments(rawPointer);
    const root = segments[0];
    if (!root) {
      continue;
    }

    if (root === 'implementation') {
      const sub = segments[1];
      if (!sub) {
        pushUnique({
          key: 'impl:summary',
          label: '实现来源',
          before: `${RULE_IMPL_KIND_LABELS[current.implementation.kind]} · ${current.implementation.package}@${current.implementation.version} · ${current.implementation.entry}`,
          after: `${RULE_IMPL_KIND_LABELS[nextDoc.implementation.kind]} · ${nextDoc.implementation.package}@${nextDoc.implementation.version} · ${nextDoc.implementation.entry}`,
        });
      } else if (sub === 'package') {
        pushUnique({
          key: 'impl:package',
          label: '来源包',
          before: current.implementation.package,
          after: nextDoc.implementation.package,
        });
      } else if (sub === 'version') {
        pushUnique({
          key: 'impl:version',
          label: '包版本',
          before: current.implementation.version,
          after: nextDoc.implementation.version,
        });
      } else if (sub === 'entry') {
        pushUnique({
          key: 'impl:entry',
          label: '入口名',
          before: current.implementation.entry,
          after: nextDoc.implementation.entry,
        });
      } else if (sub === 'manifest') {
        pushUnique({
          key: 'impl:manifest',
          label: '清单摘要',
          before: formatDigestShort(current.implementation.manifest),
          after: formatDigestShort(nextDoc.implementation.manifest),
        });
      }
      continue;
    }

    if (root === 'view') {
      if (segments[1] === 'createSha256') {
        pushUnique({
          key: 'view:sha',
          label: '视图定义摘要',
          before: formatDigestShort(current.view.createSha256),
          after: formatDigestShort(nextDoc.view.createSha256),
        });
      } else {
        pushUnique({
          key: 'view:path',
          label: 'Doris 视图',
          before: formatViewPath(current.view),
          after: formatViewPath(nextDoc.view),
        });
      }
      continue;
    }

    if (root === 'operation') {
      pushUnique({
        key: 'operation',
        label: '查询方式',
        before: QUERY_OPERATION_LABELS[current.operation] ?? current.operation,
        after: QUERY_OPERATION_LABELS[nextDoc.operation] ?? nextDoc.operation,
      });
      continue;
    }

    if (root === 'objectType') {
      pushUnique({
        key: 'objectType',
        label: '主体对象',
        before: resolveObjectDisplayName(current.objectType, refMap),
        after: resolveObjectDisplayName(nextDoc.objectType, refMap),
      });
      continue;
    }

    if (root === 'request') {
      const sub = segments[1];
      if (sub === 'objectSet' && segments[2] === 'where') {
        pushUnique({
          key: 'request:where',
          label: '筛选条件',
          before: formatQueryFilter(current.request?.objectSet?.where, current.objectType, refMap) || '无',
          after: formatQueryFilter(nextDoc.request?.objectSet?.where, nextDoc.objectType, refMap) || '无',
        });
      } else if (sub === 'select') {
        const oldCols = (current.request?.select ?? []).map((p) =>
          resolveQueryPropertyName(current.objectType, p, refMap),
        );
        const newCols = (nextDoc.request?.select ?? []).map((p) =>
          resolveQueryPropertyName(nextDoc.objectType, p, refMap),
        );
        pushUnique({
          key: 'request:select',
          label: '读取列',
          before: oldCols.length > 0 ? oldCols.join('、') : '全部可见属性',
          after: newCols.length > 0 ? newCols.join('、') : '全部可见属性',
        });
      } else if (sub === 'groupBy') {
        const oldGroups = (current.request?.groupBy ?? []).map((p) =>
          resolveQueryPropertyName(current.objectType, p, refMap),
        );
        const newGroups = (nextDoc.request?.groupBy ?? []).map((p) =>
          resolveQueryPropertyName(nextDoc.objectType, p, refMap),
        );
        pushUnique({
          key: 'request:groupBy',
          label: '分组依据',
          before: oldGroups.length > 0 ? oldGroups.join('、') : '无',
          after: newGroups.length > 0 ? newGroups.join('、') : '无',
        });
      } else if (sub === 'metrics') {
        const oldMetrics = (current.request?.metrics ?? []).map(
          (m, idx) => formatQueryMetric(m, idx, current.objectType, refMap).label,
        );
        const newMetrics = (nextDoc.request?.metrics ?? []).map(
          (m, idx) => formatQueryMetric(m, idx, nextDoc.objectType, refMap).label,
        );
        pushUnique({
          key: 'request:metrics',
          label: '统计项',
          before: oldMetrics.length > 0 ? oldMetrics.join('、') : '无',
          after: newMetrics.length > 0 ? newMetrics.join('、') : '无',
        });
      } else {
        pushUnique({
          key: 'request:all',
          label: '等价读法',
          before: formatRequestSummary(current.request, current.objectType, current.operation, refMap),
          after: formatRequestSummary(nextDoc.request, nextDoc.objectType, nextDoc.operation, refMap),
        });
      }
      continue;
    }

    if (root === 'columns') {
      const colName = segments[1];
      if (!colName) {
        const allCols = new Set([
          ...Object.keys(current.columns ?? {}),
          ...Object.keys(nextDoc.columns ?? {}),
        ]);
        for (const col of allCols) {
          pushUnique({
            key: `col:${col}`,
            label: `列映射「${col}」`,
            before: current.columns?.[col]
              ? formatSingleColumnTarget(current.columns[col], current, refMap)
              : '无（新增）',
            after: nextDoc.columns?.[col]
              ? formatSingleColumnTarget(nextDoc.columns[col], nextDoc, refMap)
              : '已移除',
          });
        }
      } else {
        pushUnique({
          key: `col:${colName}`,
          label: `列映射「${colName}」`,
          before: current.columns?.[colName]
            ? formatSingleColumnTarget(current.columns[colName], current, refMap)
            : '无（新增）',
          after: nextDoc.columns?.[colName]
            ? formatSingleColumnTarget(nextDoc.columns[colName], nextDoc, refMap)
            : '已移除',
        });
      }
      continue;
    }

    pushUnique({
      key: `other:${segments.join('.')}`,
      label: '其他定义字段',
      before: '原版本设置',
      after: '新版本设置',
    });
  }

  return rows;
}

/** 从查询预检结果初始化登记/重新登记表单；新建时若预检未给 API 名，按入口自动建议。 */
export function buildQueryFormFromPreview(
  preview: QueryPreview,
  mode: 'create' | 'reregister',
  lockedApiName?: string,
): RuleFormState {
  const doc = preview.document;
  const current = mode === 'reregister' ? preview.current : undefined;
  const suggestedApiName =
    doc.apiName?.trim() || suggestQueryApiName(doc.implementation.entry);

  return {
    name: current?.name ?? doc.name ?? '',
    apiName:
      mode === 'reregister'
        ? (lockedApiName ?? current?.apiName ?? doc.apiName ?? '')
        : suggestedApiName,
    aliasesText: (current?.aliases ?? doc.aliases ?? []).join('、'),
    description: current?.description ?? doc.description ?? '',
    category: 'rule',
    outputMetrics: {},
    mandatory: null,
    preferences: [],
    defaultMetric: null,
  };
}

/** 切回步骤 1 换选其他视图入口后，保留手工已填业务信息，同步未手改的推导项与自动建议 API 名。 */
export function reconcileQueryFormWithPreview(
  prevForm: RuleFormState,
  preview: QueryPreview,
  mode: 'create' | 'reregister',
  lockedApiName?: string,
  autoSnapshot?: RuleFormAutoSnapshot,
): RuleFormState {
  const current = mode === 'reregister' ? preview.current : undefined;
  const nextAuto = buildQueryFormFromPreview(preview, mode, lockedApiName);
  const isCreate = mode === 'create';
  const shouldFollow = (prevVal: string, autoVal: string | undefined): boolean =>
    !prevVal.trim() || (autoVal !== undefined && prevVal === autoVal);

  const nextApiName =
    mode === 'reregister'
      ? (lockedApiName ?? current?.apiName ?? prevForm.apiName)
      : autoSnapshot && shouldFollow(prevForm.apiName, autoSnapshot.apiName)
        ? nextAuto.apiName
        : prevForm.apiName.trim()
          ? prevForm.apiName
          : nextAuto.apiName;

  return {
    ...prevForm,
    name:
      isCreate && autoSnapshot && shouldFollow(prevForm.name, autoSnapshot.name)
        ? nextAuto.name
        : prevForm.name,
    apiName: nextApiName,
    aliasesText:
      isCreate && autoSnapshot && shouldFollow(prevForm.aliasesText, autoSnapshot.aliasesText)
        ? nextAuto.aliasesText
        : prevForm.aliasesText,
    description:
      isCreate && autoSnapshot && shouldFollow(prevForm.description, autoSnapshot.description)
        ? nextAuto.description
        : prevForm.description,
    category: 'rule',
    outputMetrics: {},
    mandatory: null,
    preferences: [],
    defaultMetric: null,
  };
}

/** 校验登记查询表单：仅校验名称与（新建时的）API 名，不读取函数类别或口径字段。 */
export function validateQueryForm(
  form: RuleFormState,
  mode: 'create' | 'reregister',
  apiNameState: RuleApiNameCheckState,
): { issues: RuleFieldIssue[]; warnings: RuleFieldWarning[] } {
  const issues: RuleFieldIssue[] = [];
  const warnings: RuleFieldWarning[] = [];

  if (!form.name.trim()) {
    issues.push({
      pointer: '/name',
      fieldName: 'name',
      label: '名称',
      reason: '请填写名称。',
    });
  }

  if (mode === 'create') {
    const apiFormatErr = validateRuleApiNameFormat(form.apiName);
    if (apiFormatErr) {
      issues.push({
        pointer: '/apiName',
        fieldName: 'apiName',
        label: 'API 名',
        reason: apiFormatErr,
      });
    } else if (apiNameState === 'taken') {
      issues.push({
        pointer: '/apiName',
        fieldName: 'apiName',
        label: 'API 名',
        reason: '该 API 名已被其他定义占用，请更换。',
      });
    } else if (apiNameState === 'invalid') {
      issues.push({
        pointer: '/apiName',
        fieldName: 'apiName',
        label: 'API 名',
        reason: 'API 名格式不符合要求。',
      });
    } else if (apiNameState === 'otherDraft') {
      warnings.push({
        fieldName: 'apiName',
        label: 'API 名',
        reason: '另一张未发布改动单正在使用相同 API 名，发布时需协调避免冲突。',
      });
    }
  }

  return { issues, warnings };
}

/**
 * 装配查询草稿保存载荷：完整保留预检返回的视图、读法、列映射与实现字段，
 * 新建时严格过滤服务端只读字段（不传 stableId 与 status）。
 */
export function buildQueryDraftPayload(
  previewDoc: QueryProposal,
  form: RuleFormState,
  options: {
    domainId: string;
    stableId: string | null;
    lockedApiName?: string;
    preservedStatus?: DefinitionStatus;
    preservedLabels?: DefinitionLabels;
  },
): QueryDraft {
  const aliases = parseAliasesText(form.aliasesText);
  const name = form.name.trim();
  const isReregister = options.stableId !== null;
  const apiName = isReregister
    ? (options.lockedApiName?.trim() || previewDoc.apiName?.trim() || form.apiName.trim())
    : form.apiName.trim();
  const description = form.description.trim();
  const labels = options.preservedLabels ?? previewDoc.labels;
  const status = isReregister ? (options.preservedStatus ?? previewDoc.status) : undefined;

  return {
    kind: 'query',
    domainId: options.domainId,
    ...(isReregister && options.stableId ? { stableId: options.stableId } : {}),
    ...(status ? { status } : {}),
    name,
    apiName,
    ...(aliases ? { aliases } : {}),
    ...(description ? { description } : {}),
    ...(labels ? { labels } : {}),
    objectType: previewDoc.objectType,
    implementation: previewDoc.implementation,
    view: previewDoc.view,
    operation: previewDoc.operation,
    parameters: {},
    request: previewDoc.request,
    columns: previewDoc.columns,
  };
}

function normalizeStringList(items: readonly string[] | undefined): string[] {
  return Array.isArray(items) ? items.map((s) => s.trim()).filter(Boolean) : [];
}

/** 核对查询详情与预检返回的 current 文档是否指向同一状态，防御 412 重核期间的二次并发覆盖。 */
export function areSavedQueryDocsConsistent(
  a: SavedQueryDraft,
  b: SavedQueryDraft | undefined,
): boolean {
  if (!b) {
    return false;
  }
  if (
    a.stableId !== b.stableId ||
    a.domainId !== b.domainId ||
    (a.name ?? '') !== (b.name ?? '') ||
    (a.apiName ?? '') !== (b.apiName ?? '') ||
    (a.description ?? '') !== (b.description ?? '') ||
    a.status !== b.status ||
    a.objectType !== b.objectType ||
    a.operation !== b.operation
  ) {
    return false;
  }
  const aliasesA = normalizeStringList(a.aliases);
  const aliasesB = normalizeStringList(b.aliases);
  if (aliasesA.length !== aliasesB.length || aliasesA.some((v, idx) => v !== aliasesB[idx])) {
    return false;
  }
  if (
    a.implementation.package !== b.implementation.package ||
    a.implementation.version !== b.implementation.version ||
    a.implementation.entry !== b.implementation.entry ||
    a.implementation.manifest !== b.implementation.manifest
  ) {
    return false;
  }
  if (
    a.view.catalog !== b.view.catalog ||
    a.view.database !== b.view.database ||
    a.view.name !== b.view.name ||
    a.view.createSha256 !== b.view.createSha256
  ) {
    return false;
  }
  return (
    JSON.stringify(a.request) === JSON.stringify(b.request) &&
    JSON.stringify(a.columns) === JSON.stringify(b.columns)
  );
}

/** 对比当前改动单最新已保存查询草稿与用户待提交内容，生成冲突核对差异行。 */
export function buildQueryConflictComparisonRows(
  latestDoc: SavedQueryDraft,
  candidateDoc: QueryDraft,
  refMap: FunctionReferenceMap,
): FunctionDiffRow[] {
  const rows: FunctionDiffRow[] = [];
  const pushIfChanged = (key: string, label: string, before: string, after: string): void => {
    if (before !== after) {
      rows.push({ key, label, before, after });
    }
  };

  pushIfChanged(
    'name',
    '名称',
    latestDoc.name?.trim() || '未填写',
    candidateDoc.name?.trim() || '未填写',
  );
  pushIfChanged(
    'aliases',
    '别名',
    normalizeStringList(latestDoc.aliases).join('、') || '无',
    normalizeStringList(candidateDoc.aliases).join('、') || '无',
  );
  pushIfChanged(
    'description',
    '业务说明',
    latestDoc.description?.trim() || '无',
    candidateDoc.description?.trim() || '无',
  );
  pushIfChanged(
    'impl-pkg',
    '来源包与包版本',
    `${latestDoc.implementation.package} @ ${latestDoc.implementation.version}`,
    `${candidateDoc.implementation.package} @ ${candidateDoc.implementation.version}`,
  );
  pushIfChanged(
    'impl-entry',
    '入口',
    latestDoc.implementation.entry,
    candidateDoc.implementation.entry,
  );
  pushIfChanged(
    'view-path',
    'Doris 视图',
    formatViewPath(latestDoc.view),
    formatViewPath(candidateDoc.view),
  );
  pushIfChanged(
    'view-sha',
    '视图定义摘要',
    formatDigestShort(latestDoc.view.createSha256),
    formatDigestShort(candidateDoc.view.createSha256),
  );
  pushIfChanged(
    'operation',
    '查询方式',
    QUERY_OPERATION_LABELS[latestDoc.operation],
    QUERY_OPERATION_LABELS[candidateDoc.operation],
  );
  pushIfChanged(
    'request',
    '等价读法',
    formatRequestSummary(latestDoc.request, latestDoc.objectType, latestDoc.operation, refMap),
    formatRequestSummary(candidateDoc.request, candidateDoc.objectType, candidateDoc.operation, refMap),
  );
  return rows;
}

/** 将查询相关的 JSON Pointer 映射为页面区块锚点、列名与业务可读标签（支持 /view、/request、/columns）。 */
export function mapQueryPointerToSection(pointer: string): QueryPointerLocation {
  const segments = parsePointerSegments(pointer);
  const root = segments[0];

  if (root === 'columns') {
    const colName = segments[1]?.trim() || null;
    return {
      anchor: 'columns',
      columnName: colName,
      fieldName: '',
      label: colName ? `列映射 · ${colName}` : '列映射',
      stepId: 'review',
    };
  }
  if (root === 'view') {
    return {
      anchor: 'view',
      columnName: null,
      fieldName: '',
      label: segments[1] === 'createSha256' ? 'Doris 视图定义摘要' : 'Doris 视图',
      stepId: 'review',
    };
  }
  if (root === 'request') {
    const sub = segments[1];
    let label = '等价读法';
    if (sub === 'objectSet' && segments[2] === 'where') {
      label = '等价读法 · 筛选条件';
    } else if (sub === 'groupBy') {
      label = '等价读法 · 分组';
    } else if (sub === 'metrics') {
      label = '等价读法 · 统计项';
    } else if (sub === 'select') {
      label = '等价读法 · 读取列';
    }
    return {
      anchor: 'request',
      columnName: null,
      fieldName: '',
      label,
      stepId: 'review',
    };
  }
  if (root === 'name') {
    return { anchor: 'meta', columnName: null, fieldName: 'name', label: '名称', stepId: 'metadata' };
  }
  if (root === 'apiName') {
    return { anchor: 'meta', columnName: null, fieldName: 'apiName', label: 'API 名', stepId: 'metadata' };
  }
  if (root === 'aliases') {
    return { anchor: 'meta', columnName: null, fieldName: 'aliases', label: '别名', stepId: 'metadata' };
  }
  if (root === 'description') {
    return { anchor: 'meta', columnName: null, fieldName: 'description', label: '业务说明', stepId: 'metadata' };
  }
  if (root === 'implementation' || root === 'package' || root === 'version' || root === 'entry') {
    return { anchor: 'view', columnName: null, fieldName: '', label: '来源实现', stepId: 'select' };
  }
  if (root === 'objectType') {
    return { anchor: 'request', columnName: null, fieldName: '', label: '主体对象', stepId: 'review' };
  }
  return { anchor: 'meta', columnName: null, fieldName: '', label: '查询定义', stepId: 'metadata' };
}

/**
 * 严格判定查询视图全量对照状态：
 * 仅当存在完整且当前有效的运行（run.state === 'complete' && run.current === true）、
 * 返回匹配本定义的 viewComparisons 且三项差异均为 0、且无阻断性 LOG-006 问题时，才判定一致；
 * 未检查、已过时、进行中、失败或缺少对照项绝不报一致。
 */
export function evaluateQueryComparisonStatus(
  report: HealthReport | undefined,
  stableId: string,
): QueryComparisonEvaluation {
  const run = report?.run ?? null;
  const latest = report?.latest ?? null;
  const items = (report?.items ?? []).filter(
    (item) => item.definitionId === stableId || item.stableId === stableId,
  );
  const log006Findings = items.filter((item) => item.rule === 'LOG-006');
  const blockingFindings = items.filter(
    (item) => item.rule !== 'LOG-006' && item.rule !== 'LOG-002' && item.severity === 'blocking',
  );
  const otherFindings = items.filter((item) => item.rule !== 'LOG-006');
  const comparison =
    (report?.viewComparisons ?? []).find((entry) => entry.definitionId === stableId) ?? null;

  const isLatestCurrentRunning = Boolean(
    latest && latest.current === true && (latest.state === 'queued' || latest.state === 'running'),
  );
  const isRunCurrentRunning = Boolean(
    run && run.current === true && (run.state === 'queued' || run.state === 'running'),
  );
  if (isLatestCurrentRunning || isRunCurrentRunning) {
    return {
      state: 'running',
      comparison,
      log006Findings,
      blockingFindings,
      otherFindings,
      activeRun: isLatestCurrentRunning ? latest : run,
      latestRun: latest,
      finishedAt: run?.finishedAt ?? null,
    };
  }

  const isLatestCurrentFailed = Boolean(
    latest && latest.current === true && (latest.state === 'failed' || latest.state === 'timeout'),
  );
  const isRunCurrentFailed = Boolean(
    run && run.current === true && (run.state === 'failed' || run.state === 'timeout'),
  );
  if (isLatestCurrentFailed || isRunCurrentFailed) {
    return {
      state: 'failed',
      comparison,
      log006Findings,
      blockingFindings,
      otherFindings,
      activeRun: isLatestCurrentFailed ? latest : run,
      latestRun: latest,
      finishedAt: run?.finishedAt ?? null,
    };
  }

  const isCurrentComplete = Boolean(run && run.state === 'complete' && run.current === true);
  if (!isCurrentComplete) {
    const isStale = Boolean(
      (run && run.current === false) || (latest && latest.current === false),
    );
    return {
      state: isStale ? 'stale' : 'unchecked',
      comparison,
      log006Findings,
      blockingFindings,
      otherFindings,
      activeRun: run,
      latestRun: latest,
      finishedAt: run?.finishedAt ?? null,
    };
  }

  const hasDiffCounts = Boolean(
    comparison &&
      (comparison.onlyInView > 0 ||
        comparison.onlyInRequest > 0 ||
        comparison.duplicateKeys > 0),
  );

  if (hasDiffCounts) {
    return {
      state: 'mismatch',
      comparison,
      log006Findings,
      blockingFindings,
      otherFindings,
      activeRun: run,
      latestRun: latest,
      finishedAt: run?.finishedAt ?? null,
    };
  }

  if (log006Findings.length > 0) {
    return {
      state: 'cannot_compare',
      comparison,
      log006Findings,
      blockingFindings,
      otherFindings,
      activeRun: run,
      latestRun: latest,
      finishedAt: run?.finishedAt ?? null,
    };
  }

  if (
    comparison &&
    comparison.onlyInView === 0 &&
    comparison.onlyInRequest === 0 &&
    comparison.duplicateKeys === 0
  ) {
    return {
      state: 'consistent',
      comparison,
      log006Findings,
      blockingFindings,
      otherFindings,
      activeRun: run,
      latestRun: latest,
      finishedAt: run?.finishedAt ?? null,
    };
  }

  // 完整运行但未包含本定义的 viewComparisons：缺项不报一致
  return {
    state: 'unchecked',
    comparison: null,
    log006Findings,
    blockingFindings,
    otherFindings,
    activeRun: run,
    latestRun: latest,
    finishedAt: run?.finishedAt ?? null,
  };
}

const GENERIC_SNAPSHOT_RETRY_PATTERN = /等待所用快照验证完成后重试/;

function isMismatchCountSummaryFinding(finding: HealthFinding): boolean {
  const primary = (finding.detail?.trim() || finding.title).trim();
  if (!primary) {
    return true;
  }
  if (/(?:视图独有|只在视图|读法独有|只在读法|重复键)/.test(primary)) {
    return true;
  }
  return /^视图(?:结果)?与等价读法(?:存在差异|不一致)[。.]?$/.test(primary);
}

/**
 * 视图对照存在行级差异时，三项差异计数已在状态行展示一次；
 * 提取不重复计数的独立异常项以及去重后的直接定位按钮，避免同屏复述计数和泛泛重试提示。
 */
export function buildQueryMismatchDisplay(
  log006Findings: readonly HealthFinding[],
): QueryMismatchDisplay {
  const detailFindings: HealthFinding[] = [];
  const locatorActions: QueryComparisonActionTarget[] = [];
  const seenActionKeys = new Set<string>();

  for (const finding of log006Findings) {
    if (isMismatchCountSummaryFinding(finding)) {
      const loc = mapQueryPointerToSection(finding.pointer);
      if (loc.anchor !== 'meta') {
        const actionKey = `${loc.anchor}:${loc.columnName ?? ''}`;
        if (!seenActionKeys.has(actionKey)) {
          seenActionKeys.add(actionKey);
          locatorActions.push({
            key: actionKey,
            pointer: finding.pointer,
            anchor: loc.anchor,
            label: `定位${loc.label}`,
          });
        }
      }
    } else {
      detailFindings.push(finding);
    }
  }

  if (locatorActions.length === 0 && detailFindings.length === 0) {
    locatorActions.push({
      key: 'columns:',
      pointer: '/columns',
      anchor: 'columns',
      label: '定位列映射',
    });
  }

  return { detailFindings, locatorActions };
}

/** 差异态过滤泛泛“等快照重试”建议；无法对照等场景保留服务端真实解决动作。 */
export function formatComparisonFindingResolution(
  resolution: string | undefined,
  state: QueryComparisonState,
): string | null {
  const trimmed = resolution?.trim() ?? '';
  if (!trimmed) {
    return null;
  }
  if (state === 'mismatch' && GENERIC_SNAPSHOT_RETRY_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/** 格式化统计试算的单格指标结果，完整保留单位、多单位拆分与缺单位/近似标记。 */
export function formatMetricResultCell(metric: MetricResult | undefined): {
  readonly primary: string;
  readonly sub: string | null;
} {
  if (!metric) {
    return { primary: '—', sub: null };
  }
  const notes: string[] = [];
  if (metric.exact === false) {
    notes.push('近似值');
  }
  if (typeof metric.missingUnit === 'number' && metric.missingUnit > 0) {
    notes.push(`${metric.missingUnit} 行缺单位`);
  }
  if (metric.nulls > 0) {
    notes.push(`缺失 ${metric.nulls} 行`);
  }

  if (Array.isArray(metric.byUnit) && metric.byUnit.length > 0) {
    const primary = metric.byUnit
      .map((entry) => {
        const val = entry.value === null || String(entry.value) === '' ? '—' : String(entry.value);
        return entry.unit ? `${val} ${entry.unit}` : val;
      })
      .join(' / ');
    return { primary, sub: notes.length > 0 ? notes.join(' · ') : null };
  }

  if (metric.value === null || metric.value === undefined || metric.value === '') {
    const emptySub = [`共 ${metric.rows} 行`, ...notes].join(' · ');
    return { primary: '—', sub: emptySub };
  }

  const valueText =
    typeof metric.value === 'boolean' ? (metric.value ? '是' : '否') : String(metric.value);
  const primary = metric.unit?.trim() ? `${valueText} ${metric.unit.trim()}` : valueText;
  return { primary, sub: notes.length > 0 ? notes.join(' · ') : null };
}

/** 仅比较试算返回的第 1 页草稿与已发布结果是否一致（不代表全量视图等价）。 */
export function summarizeQueryTrialFirstPageDiff(
  draftPage: QueryTrialPage,
  publishedPage: QueryTrialPage | undefined,
): { readonly hasDiff: boolean; readonly summary: string } | null {
  if (!publishedPage) {
    return null;
  }
  if (draftPage.operation !== publishedPage.operation) {
    return {
      hasDiff: true,
      summary: `查询方式变化（${QUERY_OPERATION_LABELS[publishedPage.operation]} → ${QUERY_OPERATION_LABELS[draftPage.operation]}）`,
    };
  }
  if (draftPage.operation === 'objects') {
    const draftItems = draftPage.items ?? [];
    const pubItems = publishedPage.items ?? [];
    const same =
      draftPage.more === publishedPage.more &&
      draftItems.length === pubItems.length &&
      JSON.stringify(draftItems.map((item) => [item.key, item.properties])) ===
        JSON.stringify(pubItems.map((item) => [item.key, item.properties]));
    if (same) {
      return { hasDiff: false, summary: '第 1 页与已发布版一致' };
    }
    return {
      hasDiff: true,
      summary:
        draftItems.length !== pubItems.length
          ? `第 1 页有差异（已发布 ${pubItems.length} 行 → 草稿 ${draftItems.length} 行）`
          : '第 1 页内容与已发布版不同',
    };
  }

  const draftGroups = draftPage.groups ?? [];
  const pubGroups = publishedPage.groups ?? [];
  const same =
    draftPage.more === publishedPage.more &&
    draftGroups.length === pubGroups.length &&
    JSON.stringify(draftGroups) === JSON.stringify(pubGroups);
  if (same) {
    return { hasDiff: false, summary: '第 1 页与已发布版一致' };
  }
  return {
    hasDiff: true,
    summary:
      draftGroups.length !== pubGroups.length
        ? `第 1 页有差异（已发布 ${pubGroups.length} 组 → 草稿 ${draftGroups.length} 组）`
        : '第 1 页统计值与已发布版不同',
  };
}
