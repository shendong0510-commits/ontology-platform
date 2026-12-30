// 链接类型校验与指针定位模块：主键解析、外键与关联表键兼容性校验、命名格式与命名空间判重及服务端指针映射。
import type {
  DataTableDetail,
  DefinitionDetail,
  PropertyDraft,
  SourceColumn,
} from '../api/definitions';
import type {
  ColumnBinding,
  LinkCardinality,
  LinkSummary,
} from '../api/links';
import { mapSourceColumnBaseType } from '../data-assets';
import {
  LINK_PROPERTY_TYPE_LABELS,
  type LinkWizardState,
  type LinkWizardStepId,
} from './linkModel';

export interface ObjectPrimaryKeyInfo {
  readonly propertyId: string | null;
  readonly name: string;
  readonly apiName: string;
  readonly baseType: PropertyDraft['baseType'] | null;
  readonly hasSource: boolean;
}

export interface KeyCompatibilityIssue {
  readonly pointer: string;
  readonly fieldName: string;
  readonly message: string;
  readonly fixHint?: string;
}

export interface LinkBlockingIssue {
  readonly stepId: LinkWizardStepId;
  readonly fieldName: string;
  readonly message: string;
}

/** 校验顶层链接类型 API 名格式（ASCII 大驼峰，字母开头，最长 64）。 */
export function validateLinkApiNameFormat(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 64) {
    return 'API 名不能超过 64 个字符。';
  }
  if (!/^[A-Z][A-Za-z0-9]{0,63}$/.test(trimmed)) {
    return '需以大写英文字母开头，且仅包含英文字母和数字。';
  }
  return null;
}

/** 校验链接端 API 名格式（ASCII 小驼峰，与所在对象属性共用命名空间）。 */
export function validateLinkEndApiNameFormat(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 64) {
    return '端 API 名不能超过 64 个字符。';
  }
  if (!/^[a-z][A-Za-z0-9]{0,63}$/.test(trimmed)) {
    return '需以小写英文字母开头，且仅包含英文字母和数字。';
  }
  return null;
}

/** 从对象详情中解析主键属性信息。 */
export function resolveObjectPrimaryKeyInfo(
  detail: DefinitionDetail | null | undefined,
): ObjectPrimaryKeyInfo {
  if (!detail) {
    return { propertyId: null, name: '', apiName: '', baseType: null, hasSource: false };
  }
  const doc = detail.document;
  const hasSource = Boolean(doc.source);
  const pkId = doc.primaryKey ?? null;
  if (!pkId) {
    return { propertyId: null, name: '', apiName: '', baseType: null, hasSource };
  }
  const matched = doc.properties?.find((p) => p.stableId === pkId);
  return {
    propertyId: pkId,
    name: matched?.name?.trim() || matched?.apiName?.trim() || '未命名主键',
    apiName: matched?.apiName?.trim() || '',
    baseType: matched?.baseType ?? null,
    hasSource,
  };
}

/**
 * 校验外键属性与起点主键的兼容性（阻断项）：
 * - 允许无数据表来源的对象先建外键草稿；
 * - 规格仅限制主键、标题与厂属性不得敏感，普通外键允许标记敏感；
 * - 类型不符时给出双方类型与改法并阻止保存。
 */
export function evaluateForeignKeyIssue(params: {
  fromDetail: DefinitionDetail | null;
  toDetail: DefinitionDetail | null;
  fkPropertyId: string | null;
}): KeyCompatibilityIssue | null {
  const { fromDetail, toDetail, fkPropertyId } = params;
  if (!fromDetail || !toDetail) {
    return null;
  }
  const fromName = fromDetail.document.name?.trim() || '起点对象';
  const fromPk = resolveObjectPrimaryKeyInfo(fromDetail);
  if (!fromPk.propertyId) {
    return {
      pointer: '/from',
      fieldName: 'fromObjectId',
      message: `「${fromName}」尚未设置主键，外键无法指向目标主键。`,
      fixHint: '请先在该对象详情中设置文本或整数主键。',
    };
  }
  if (!fromPk.baseType) {
    return {
      pointer: '/from',
      fieldName: 'fromObjectId',
      message: `「${fromName}」的主键「${fromPk.name}」尚未设置数据类型。`,
      fixHint: '请先在该对象详情中将主键类型设为文本或整数。',
    };
  }
  if (!fkPropertyId) {
    return null;
  }
  const fkProp = toDetail.document.properties?.find((p) => p.stableId === fkPropertyId) ?? null;
  if (!fkProp) {
    return {
      pointer: '/source/property',
      fieldName: 'fkPropertyId',
      message: '原外键属性在当前改动单中已不存在，请重新选择外键属性。',
      fixHint: '请改选与主键类型一致的属性。',
    };
  }
  const fkLabel = fkProp.name?.trim() || fkProp.apiName?.trim() || '所选外键属性';
  const fromTypeZh = LINK_PROPERTY_TYPE_LABELS[fromPk.baseType] ?? fromPk.baseType;
  if (!fkProp.baseType) {
    return {
      pointer: '/source/property',
      fieldName: 'fkPropertyId',
      message: `所选属性「${fkLabel}」尚未设置数据类型，无法匹配「${fromName}」主键类型（${fromTypeZh}）。`,
      fixHint: `请改选${fromTypeZh}类型属性，或在对象详情中将该属性类型设为${fromTypeZh}。`,
    };
  }
  if (fkProp.baseType !== fromPk.baseType) {
    const fkTypeZh = LINK_PROPERTY_TYPE_LABELS[fkProp.baseType] ?? fkProp.baseType;
    return {
      pointer: '/source/property',
      fieldName: 'fkPropertyId',
      message: `所选外键「${fkLabel}」类型为${fkTypeZh}，与「${fromName}」主键「${fromPk.name}」的类型（${fromTypeZh}）不兼容，不能保存。`,
      fixHint: `请改选${fromTypeZh}类型的属性，或在终点对象中新建/调整一个${fromTypeZh}属性后再建立链接。`,
    };
  }
  return null;
}

/** 非阻断送审提醒：一对一外键由行动填写时，送审检查会按 ACT-004 阻断。 */
export function evaluateForeignKeyAdvisory(params: {
  toDetail: DefinitionDetail | null;
  fkPropertyId: string | null;
  cardinality: LinkCardinality;
}): string | null {
  const { toDetail, fkPropertyId, cardinality } = params;
  if (cardinality !== 'oneToOne' || !toDetail || !fkPropertyId) {
    return null;
  }
  const fkProp = toDetail.document.properties?.find((p) => p.stableId === fkPropertyId);
  if (fkProp?.source?.kind === 'action') {
    const fkLabel = fkProp.name?.trim() || fkProp.apiName?.trim() || '所选外键属性';
    return `「${fkLabel}」由行动填写，一对一外键在送审时会被拦截；可改为一对多或选用数据表映射的外键属性。`;
  }
  return null;
}

/** 校验独立关联表两列与两端主键的兼容性。 */
export function evaluateJoinTableIssues(params: {
  fromDetail: DefinitionDetail | null;
  toDetail: DefinitionDetail | null;
  joinTableDetail: DataTableDetail | null;
  fromColumn: ColumnBinding | null;
  toColumn: ColumnBinding | null;
}): readonly KeyCompatibilityIssue[] {
  const issues: KeyCompatibilityIssue[] = [];
  const { fromDetail, toDetail, joinTableDetail, fromColumn, toColumn } = params;
  const fromPk = resolveObjectPrimaryKeyInfo(fromDetail);
  const toPk = resolveObjectPrimaryKeyInfo(toDetail);
  const fromName = fromDetail?.document.name?.trim() || '起点对象';
  const toName = toDetail?.document.name?.trim() || '终点对象';

  if (fromDetail && (!fromPk.propertyId || !fromPk.baseType)) {
    issues.push({
      pointer: '/from',
      fieldName: 'fromObjectId',
      message: `「${fromName}」缺少有效主键或数据类型。`,
    });
  }
  if (toDetail && (!toPk.propertyId || !toPk.baseType)) {
    issues.push({
      pointer: '/to',
      fieldName: 'toObjectId',
      message: `「${toName}」缺少有效主键或数据类型。`,
    });
  }

  const findColumn = (binding: ColumnBinding | null): SourceColumn | null => {
    if (!binding || !joinTableDetail) {
      return null;
    }
    if (typeof binding.fieldId === 'number') {
      return joinTableDetail.columns.find((c) => c.fieldId === binding.fieldId) ?? null;
    }
    return joinTableDetail.columns.find((c) => c.name === binding.name) ?? null;
  };

  if (fromColumn && joinTableDetail) {
    const srcCol = findColumn(fromColumn);
    if (!srcCol) {
      issues.push({
        pointer: '/source/fromColumn',
        fieldName: 'joinFromColumn',
        message: `原左端关联列「${fromColumn.name}」在当前关联表中已不存在，请重新选择。`,
      });
    } else {
      const colType = mapSourceColumnBaseType(srcCol);
      if (fromPk.baseType && colType !== fromPk.baseType) {
        const colTypeZh = colType ? LINK_PROPERTY_TYPE_LABELS[colType] ?? colType : '不支持的类型';
        const pkTypeZh = LINK_PROPERTY_TYPE_LABELS[fromPk.baseType] ?? fromPk.baseType;
        issues.push({
          pointer: '/source/fromColumn',
          fieldName: 'joinFromColumn',
          message: `关联列「${srcCol.name}」（${colTypeZh}）与「${fromName}」主键类型（${pkTypeZh}）不兼容。`,
          fixHint: `请改选${pkTypeZh}类型的列。`,
        });
      }
    }
  }

  if (toColumn && joinTableDetail) {
    const srcCol = findColumn(toColumn);
    if (!srcCol) {
      issues.push({
        pointer: '/source/toColumn',
        fieldName: 'joinToColumn',
        message: `原右端关联列「${toColumn.name}」在当前关联表中已不存在，请重新选择。`,
      });
    } else {
      const colType = mapSourceColumnBaseType(srcCol);
      if (toPk.baseType && colType !== toPk.baseType) {
        const colTypeZh = colType ? LINK_PROPERTY_TYPE_LABELS[colType] ?? colType : '不支持的类型';
        const pkTypeZh = LINK_PROPERTY_TYPE_LABELS[toPk.baseType] ?? toPk.baseType;
        issues.push({
          pointer: '/source/toColumn',
          fieldName: 'joinToColumn',
          message: `关联列「${srcCol.name}」（${colTypeZh}）与「${toName}」主键类型（${pkTypeZh}）不兼容。`,
          fixHint: `请改选${pkTypeZh}类型的列。`,
        });
      }
    }
  }

  if (
    fromColumn &&
    toColumn &&
    ((typeof fromColumn.fieldId === 'number' &&
      typeof toColumn.fieldId === 'number' &&
      fromColumn.fieldId === toColumn.fieldId) ||
      (fromColumn.fieldId === undefined &&
        toColumn.fieldId === undefined &&
        fromColumn.name === toColumn.name))
  ) {
    issues.push({
      pointer: '/source/toColumn',
      fieldName: 'joinToColumn',
      message: '关联表两端不能选择同一列，请分别指定对应两端主键的两列。',
    });
  }

  return issues;
}

/** 缺键时返回需要完善的那一端。两端可以指向同一对象。 */
export function missingLinkKey(
  kind: LinkWizardState['sourceKind'],
  from: DefinitionDetail | null,
  to: DefinitionDetail | null,
) {
  if (kind === 'via') return null;
  const origin = resolveObjectPrimaryKeyInfo(from);
  const target = resolveObjectPrimaryKeyInfo(to);
  const valid = (pk: ObjectPrimaryKeyInfo) => pk.propertyId &&
    (pk.baseType === 'string' || pk.baseType === 'integer');
  const needsPrimaryKey = from && !valid(origin) ? from : kind === 'joinTable' && to && !valid(target) ? to : null;
  if (needsPrimaryKey) {
    const doc = needsPrimaryKey.document;
    return {
      doc,
      fieldName: needsPrimaryKey === from ? 'fromObjectId' : 'toObjectId',
      message: `「${doc.name || doc.apiName}」缺少文本或整数主键。`,
      action: '设置主键',
    };
  }
  if (kind === 'fk' && to && !to.document.properties?.some((property) =>
    property.stableId && (property.baseType === 'string' || property.baseType === 'integer') &&
    (!origin.baseType || property.baseType === origin.baseType))) {
    const expected = origin.baseType ? LINK_PROPERTY_TYPE_LABELS[origin.baseType] : '文本或整数';
    return {
      doc: to.document,
      fieldName: 'fkPropertyId',
      message: `「${to.document.name || to.document.apiName}」没有可作外键的${expected}属性。`,
      action: '添加外键属性',
    };
  }
  return null;
}

/** 校验链接向导全部阻断问题，按步骤归类供确认页定位与提交拦截。 */
export function validateLinkWizard(params: {
  state: LinkWizardState;
  fromDetail: DefinitionDetail | null;
  toDetail: DefinitionDetail | null;
  fromLinkCandidates: readonly LinkSummary[];
  toLinkCandidates: readonly LinkSummary[];
  topNameStatus?: 'available' | 'invalid' | 'taken' | 'otherDraft' | null;
  fromEndNameStatus?: 'available' | 'invalid' | 'taken' | 'otherDraft' | null;
  toEndNameStatus?: 'available' | 'invalid' | 'taken' | 'otherDraft' | null;
}): readonly LinkBlockingIssue[] {
  const {
    state,
    fromDetail,
    toDetail,
    fromLinkCandidates,
    toLinkCandidates,
    topNameStatus,
    fromEndNameStatus,
    toEndNameStatus,
  } = params;
  const issues: LinkBlockingIssue[] = [];

  if (!state.fromObjectId) {
    issues.push({ stepId: 'keys', fieldName: 'fromObjectId', message: '请选择起点对象类型。' });
  }
  if (!state.toObjectId) {
    issues.push({ stepId: 'keys', fieldName: 'toObjectId', message: '请选择终点对象类型。' });
  }

  const missing = missingLinkKey(state.sourceKind, fromDetail, toDetail);
  if (missing) {
    issues.push({ stepId: 'keys', fieldName: missing.fieldName, message: missing.message });
  } else if (state.sourceKind === 'fk') {
    if (!state.fkPropertyId) {
      issues.push({
        stepId: 'keys',
        fieldName: 'fkPropertyId',
        message: '请选择终点对象上的外键属性。',
      });
    } else {
      const fkIssue = evaluateForeignKeyIssue({
        fromDetail,
        toDetail,
        fkPropertyId: state.fkPropertyId,
      });
      if (fkIssue) {
        issues.push({
          stepId: 'keys',
          fieldName: fkIssue.fieldName,
          message: fkIssue.message,
        });
      }
    }
  } else if (state.sourceKind === 'joinTable') {
    if (!state.joinTable) {
      issues.push({
        stepId: 'keys',
        fieldName: 'joinTable',
        message: '请选择一张未占用的独立关联表。',
      });
    } else {
      if (!state.joinFromColumn) {
        issues.push({
          stepId: 'keys',
          fieldName: 'joinFromColumn',
          message: '请选择关联表中对应起点主键的列。',
        });
      }
      if (!state.joinToColumn) {
        issues.push({
          stepId: 'keys',
          fieldName: 'joinToColumn',
          message: '请选择关联表中对应终点主键的列。',
        });
      }
      const joinIssues = evaluateJoinTableIssues({
        fromDetail,
        toDetail,
        joinTableDetail: state.joinTableDetail,
        fromColumn: state.joinFromColumn,
        toColumn: state.joinToColumn,
      });
      for (const item of joinIssues) {
        issues.push({ stepId: 'keys', fieldName: item.fieldName, message: item.message });
      }
    }
  } else {
    if (!state.viaObjectId) {
      issues.push({
        stepId: 'keys',
        fieldName: 'viaObjectId',
        message: '请选择一个中间对象类型。',
      });
    }
    if (!state.viaFromLinkId) {
      issues.push({
        stepId: 'keys',
        fieldName: 'viaFromLinkId',
        message: '请选择从起点对象到中间对象的外键链接路径。',
      });
    } else if (
      fromLinkCandidates.length > 0 &&
      !fromLinkCandidates.some((l) => l.id === state.viaFromLinkId)
    ) {
      issues.push({
        stepId: 'keys',
        fieldName: 'viaFromLinkId',
        message: '所选起点路径不再匹配当前起点对象与中间对象，请重新选择。',
      });
    }
    if (!state.viaToLinkId) {
      issues.push({
        stepId: 'keys',
        fieldName: 'viaToLinkId',
        message: '请选择从终点对象到中间对象的外键链接路径。',
      });
    } else if (
      toLinkCandidates.length > 0 &&
      !toLinkCandidates.some((l) => l.id === state.viaToLinkId)
    ) {
      issues.push({
        stepId: 'keys',
        fieldName: 'viaToLinkId',
        message: '所选终点路径不再匹配当前终点对象与中间对象，请重新选择。',
      });
    }
    if (state.viaFromLinkId && state.viaToLinkId && state.viaFromLinkId === state.viaToLinkId) {
      issues.push({
        stepId: 'keys',
        fieldName: 'viaToLinkId',
        message: '经中间对象的两条路径不能选择同一条外键链接。',
      });
    }
  }

  const topFmtErr = validateLinkApiNameFormat(state.apiName);
  if (topFmtErr) {
    issues.push({ stepId: 'naming', fieldName: 'linkApiName', message: `链接 API 名：${topFmtErr}` });
  } else if (topNameStatus === 'taken') {
    issues.push({
      stepId: 'naming',
      fieldName: 'linkApiName',
      message: '链接 API 名已被其他顶层定义占用（不区分大小写）。',
    });
  }

  const fromApiErr = validateLinkEndApiNameFormat(state.fromEndApiName);
  if (fromApiErr) {
    issues.push({
      stepId: 'naming',
      fieldName: 'fromEndApiName',
      message: `正向端 API 名：${fromApiErr}`,
    });
  } else if (fromEndNameStatus === 'taken') {
    issues.push({
      stepId: 'naming',
      fieldName: 'fromEndApiName',
      message: '正向端 API 名与起点对象的属性或已有链接端重名。',
    });
  }

  const toApiErr = validateLinkEndApiNameFormat(state.toEndApiName);
  if (toApiErr) {
    issues.push({
      stepId: 'naming',
      fieldName: 'toEndApiName',
      message: `反向端 API 名：${toApiErr}`,
    });
  } else if (toEndNameStatus === 'taken') {
    issues.push({
      stepId: 'naming',
      fieldName: 'toEndApiName',
      message: '反向端 API 名与终点对象的属性或已有链接端重名。',
    });
  }

  if (state.fromObjectId && state.toObjectId && state.fromObjectId === state.toObjectId) {
    if (
      state.fromEndApiName.trim() &&
      state.toEndApiName.trim() &&
      state.fromEndApiName.trim().toLowerCase() === state.toEndApiName.trim().toLowerCase()
    ) {
      issues.push({
        stepId: 'naming',
        fieldName: 'toEndApiName',
        message: '自连关系两端的 API 名不能相同。',
      });
    }
    if (
      state.fromEndName.trim() &&
      state.toEndName.trim() &&
      state.fromEndName.trim() === state.toEndName.trim()
    ) {
      issues.push({
        stepId: 'naming',
        fieldName: 'toEndName',
        message: '自连关系两端的业务名称不能相同。',
      });
    }
  }

  const fromPropApiSet = new Set(
    (fromDetail?.document.properties ?? [])
      .map((p) => p.apiName?.trim().toLowerCase())
      .filter((v): v is string => Boolean(v)),
  );
  if (state.fromEndApiName.trim() && fromPropApiSet.has(state.fromEndApiName.trim().toLowerCase())) {
    if (!issues.some((i) => i.fieldName === 'fromEndApiName')) {
      issues.push({
        stepId: 'naming',
        fieldName: 'fromEndApiName',
        message: '该端 API 名与起点对象已有属性重名（链接端与属性共用命名空间）。',
      });
    }
  }

  const toPropApiSet = new Set(
    (toDetail?.document.properties ?? [])
      .map((p) => p.apiName?.trim().toLowerCase())
      .filter((v): v is string => Boolean(v)),
  );
  if (state.toEndApiName.trim() && toPropApiSet.has(state.toEndApiName.trim().toLowerCase())) {
    if (!issues.some((i) => i.fieldName === 'toEndApiName')) {
      issues.push({
        stepId: 'naming',
        fieldName: 'toEndApiName',
        message: '该端 API 名与终点对象已有属性重名（链接端与属性共用命名空间）。',
      });
    }
  }

  return issues;
}

/** 将服务端 JSON Pointer 映射至向导步骤与字段名，供错误或检查项一键定位。 */
export function mapLinkPointerToLocation(pointer: string): {
  stepId: LinkWizardStepId;
  fieldName: string;
  label: string;
} {
  const normalized = pointer.trim();
  switch (normalized) {
    case '/cardinality':
      return { stepId: 'type', fieldName: 'cardinality', label: '关系基数' };
    case '/from':
      return { stepId: 'keys', fieldName: 'fromObjectId', label: '起点对象' };
    case '/to':
      return { stepId: 'keys', fieldName: 'toObjectId', label: '终点对象' };
    case '/source/property':
      return { stepId: 'keys', fieldName: 'fkPropertyId', label: '外键属性' };
    case '/source/table':
      return { stepId: 'keys', fieldName: 'joinTable', label: '独立关联表' };
    case '/source/fromColumn':
      return { stepId: 'keys', fieldName: 'joinFromColumn', label: '起点关联列' };
    case '/source/toColumn':
      return { stepId: 'keys', fieldName: 'joinToColumn', label: '终点关联列' };
    case '/source/objectType':
      return { stepId: 'keys', fieldName: 'viaObjectId', label: '中间对象' };
    case '/source/fromLink':
      return { stepId: 'keys', fieldName: 'viaFromLinkId', label: '起点外键路径' };
    case '/source/toLink':
      return { stepId: 'keys', fieldName: 'viaToLinkId', label: '终点外键路径' };
    case '/name':
      return { stepId: 'naming', fieldName: 'linkName', label: '链接名称' };
    case '/apiName':
      return { stepId: 'naming', fieldName: 'linkApiName', label: '链接 API 名' };
    case '/description':
      return { stepId: 'naming', fieldName: 'linkDescription', label: '说明' };
    case '/attribution':
      return { stepId: 'naming', fieldName: 'attribution', label: '分摊规则' };
    case '/ends/from/name':
      return { stepId: 'naming', fieldName: 'fromEndName', label: '正向端名称' };
    case '/ends/from/apiName':
      return { stepId: 'naming', fieldName: 'fromEndApiName', label: '正向端 API 名' };
    case '/ends/from/sentence':
      return { stepId: 'naming', fieldName: 'fromEndSentence', label: '正向关系短句' };
    case '/ends/to/name':
      return { stepId: 'naming', fieldName: 'toEndName', label: '反向端名称' };
    case '/ends/to/apiName':
      return { stepId: 'naming', fieldName: 'toEndApiName', label: '反向端 API 名' };
    case '/ends/to/sentence':
      return { stepId: 'naming', fieldName: 'toEndSentence', label: '反向关系短句' };
    default:
      if (normalized.startsWith('/source')) {
        return { stepId: 'keys', fieldName: 'fkPropertyId', label: '连接依据' };
      }
      if (normalized.startsWith('/ends')) {
        return { stepId: 'naming', fieldName: 'fromEndName', label: '两端命名' };
      }
      return { stepId: 'confirm', fieldName: '', label: '链接定义' };
  }
}
