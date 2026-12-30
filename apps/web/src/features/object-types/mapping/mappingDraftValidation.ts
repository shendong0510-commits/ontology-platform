// 从表映射向导提交草稿生成与确认前阻断/提醒校验纯函数。
import type { ExtensionBinding, TableSource } from '../../../shared/api/definitions';
import {
  canChangeObjectPrimaryKey,
  createEmptyObjectDraft,
  type EditableObjectDraft,
  type EditableProperty,
  getPlantPropertyEligibility,
  getPrimaryKeyEligibility,
  resolvePropertyRef,
  sanitizeColumnBinding,
  sanitizeTableBinding,
  validateObjectApiNameFormat,
  validatePropertyApiName,
} from '../model/draftModel';
import {
  cloneScopedIdentifier,
  validateScopedIdentifierCandidate,
} from '../model/scopedIdentifier';
import {
  type MappingWizardState,
  resolveEffectiveGrain,
  type WizardBlockingItem,
  type WizardCommitValidation,
} from './mappingBinding';

function resolveWizardPropName(state: MappingWizardState, stableId: string): string | null {
  const fromWizard = state.properties.find((prop) => prop.stableId?.trim() === stableId);
  const wizardName = fromWizard?.name.trim();
  if (wizardName) {
    return wizardName;
  }
  const fromBase = state.existingBaseDraft?.properties.find(
    (prop) => prop.stableId?.trim() === stableId,
  );
  const baseName = fromBase?.name.trim();
  return baseName || null;
}

function appendPeriod(text: string): string {
  return text.endsWith('。') ? text : `${text}。`;
}

/** 将确认后的向导状态转换为完整 EditableObjectDraft，供一次 POST/PUT 写入当前改动单。 */
export function buildDraftFromWizardState(state: MappingWizardState): EditableObjectDraft {
  const base = state.existingBaseDraft ?? createEmptyObjectDraft(state.domainId);
  const extensions: ExtensionBinding[] = state.extensions.map((ext) => ({
    table: sanitizeTableBinding(ext.table),
    key: sanitizeColumnBinding(ext.keyBinding),
    baseType: ext.baseType,
  }));
  const tableSource: TableSource | null = state.mainTableBinding
    ? {
        kind: 'table',
        main: sanitizeTableBinding(state.mainTableBinding),
        extensions,
      }
    : null;

  const baseByRowKey = new Map<string, EditableProperty>();
  const baseByStableId = new Map<string, EditableProperty>();
  for (const bp of base.properties) {
    baseByRowKey.set(bp.rowKey, bp);
    if (bp.stableId) {
      baseByStableId.set(bp.stableId, bp);
    }
  }

  const includedProps: EditableProperty[] = state.properties
    .filter((prop) => prop.selected)
    .map((prop) => {
      const existing =
        baseByRowKey.get(prop.rowKey) ??
        (prop.stableId ? baseByStableId.get(prop.stableId) : undefined);
      return {
        rowKey: prop.rowKey,
        stableId: prop.stableId,
        status: prop.status,
        deprecation: existing?.deprecation,
        isPublished: prop.isPublished,
        name: prop.name,
        apiName: prop.apiName,
        description: prop.description,
        baseType: prop.baseType,
        sharedProperty: existing?.sharedProperty,
        valueType: existing?.valueType,
        constraints: existing?.constraints,
        sourceKind:
          prop.origin === 'action' ? 'action' : prop.columnBinding ? 'column' : '',
        sourceRequired: prop.origin === 'action' ? prop.sourceRequired : undefined,
        columnBinding:
          prop.origin !== 'action' && prop.columnBinding
            ? sanitizeColumnBinding(prop.columnBinding)
            : null,
        role: prop.role,
        plannedTimeOf: existing?.plannedTimeOf,
        unitFixed: prop.unitFixed,
        unitFromProperty: existing?.unitFromProperty,
        displayFormat: prop.displayFormat,
        visibility: prop.visibility,
        searchable: prop.searchable,
        filterable: prop.filterable,
        aggregatable: prop.aggregatable,
        sensitive: prop.sensitive,
      };
    });

  const includedRowKeys = new Set(includedProps.map((p) => p.rowKey));

  return {
    ...base,
    domainId: state.domainId,
    name: state.name,
    apiName: state.apiName,
    icon: state.icon,
    colorHue: state.colorHue,
    aliases: [...state.aliases],
    description: state.description,
    visibility: state.visibility,
    grain: resolveEffectiveGrain(state),
    systemOfRecord: state.systemOfRecord,
    sourceKind: tableSource ? 'table' : base.sourceKind,
    tableSource,
    primaryKey:
      state.primaryKeyRowKey && includedRowKeys.has(state.primaryKeyRowKey)
        ? { rowKey: state.primaryKeyRowKey, fallbackStableId: null }
        : null,
    title:
      state.titleRowKey && includedRowKeys.has(state.titleRowKey)
        ? { rowKey: state.titleRowKey, fallbackStableId: null }
        : null,
    dataScope: state.dataScope,
    plantProperty:
      state.dataScope === 'plant' && state.plantRowKey && includedRowKeys.has(state.plantRowKey)
        ? { rowKey: state.plantRowKey, fallbackStableId: null }
        : null,
    lookupRequires: base.lookupRequires
      ? base.lookupRequires.map((entry) => ({ ...entry }))
      : undefined,
    scopedIdentifier: cloneScopedIdentifier(base.scopedIdentifier),
    properties: includedProps,
  };
}

/** 校验向导确认前的阻断问题（附可跳转步骤）与可存提醒：未选数据范围仅提醒不阻断，绝不默认组内共享。 */
export function validateWizardBeforeCommit(state: MappingWizardState): WizardCommitValidation {
  const blockingItems: WizardBlockingItem[] = [];
  const reminders: string[] = [];

  const pushBlocking = (message: string, step: WizardBlockingItem['step']): void => {
    blockingItems.push({ message, step });
  };

  if (!state.mainTableBinding) {
    pushBlocking('请先选择一张主数据表。', 'table');
    return {
      blocking: blockingItems.map((item) => item.message),
      blockingItems,
      reminders,
    };
  }

  const candidateDraft = buildDraftFromWizardState(state);
  const selectedProps = state.properties.filter((prop) => prop.selected);

  if (selectedProps.length === 0) {
    pushBlocking('至少保留一个属性后再加入改动单。', 'properties');
  }

  const apiFormatErr = validateObjectApiNameFormat(state.apiName);
  if (apiFormatErr) {
    pushBlocking(`对象 API 名：${apiFormatErr}`, 'naming');
  } else if (!state.apiName.trim()) {
    reminders.push('未填写对象 API 名');
  }

  if (!state.name.trim()) {
    reminders.push('未填写对象名称');
  }

  if (!state.systemOfRecord.trim()) {
    reminders.push('未填写权威来源（送审前需补填）');
  }

  if (!state.primaryKeyRowKey) {
    pushBlocking('请先指定一个主表文本或整数列作为主键。', 'properties');
  } else {
    const pkProp = candidateDraft.properties.find((p) => p.rowKey === state.primaryKeyRowKey);
    if (!pkProp) {
      pushBlocking('已选主键属性未包含在保留属性中，请勾选该列或改选主键。', 'properties');
    } else {
      const pkCheck = getPrimaryKeyEligibility(candidateDraft, pkProp);
      if (!pkCheck.eligible) {
        pushBlocking(`主键无效：${pkCheck.reason ?? '不满足主键约束'}`, 'properties');
      }
      if (state.existingBaseDraft) {
        const origPk = resolvePropertyRef(
          state.existingBaseDraft,
          state.existingBaseDraft.primaryKey,
        );
        const canChangePk = canChangeObjectPrimaryKey(state.existingBaseDraft);
        if (!canChangePk.eligible && origPk && origPk.rowKey !== pkProp.rowKey) {
          pushBlocking(canChangePk.reason ?? '已发布对象不可更换主键。', 'properties');
        }
        if (
          !canChangePk.eligible &&
          origPk?.baseType &&
          pkProp.baseType &&
          origPk.baseType !== pkProp.baseType
        ) {
          pushBlocking('已发布对象换表时，新主键类型必须与原主键类型一致。', 'properties');
        }
      }
    }
  }

  if (!state.titleRowKey) {
    reminders.push('未指定标题属性');
  }

  let basePlantInvalid = false;
  if (!state.dataScope) {
    reminders.push('未选择数据范围（送审前需补选）');
  } else if (state.dataScope === 'plant') {
    if (!state.plantRowKey) {
      reminders.push('请选择范围属性');
    } else {
      const plantProp = candidateDraft.properties.find((p) => p.rowKey === state.plantRowKey);
      if (plantProp) {
        const plantCheck = getPlantPropertyEligibility(candidateDraft, plantProp);
        if (!plantCheck.eligible) {
          basePlantInvalid = true;
          pushBlocking(`范围属性无效：${plantCheck.reason ?? '不满足范围属性约束'}`, 'scope');
        }
      }
    }
  }

  if (candidateDraft.scopedIdentifier) {
    const scoped = candidateDraft.scopedIdentifier;
    const scopedValidation = validateScopedIdentifierCandidate(candidateDraft, scoped);
    const resolvedPlantProp =
      candidateDraft.dataScope === 'plant'
        ? resolvePropertyRef(candidateDraft, candidateDraft.plantProperty)
        : null;
    const resolvedPlantStableId = resolvedPlantProp?.stableId?.trim() ?? null;

    if (scopedValidation.dataScopeError) {
      pushBlocking(
        candidateDraft.dataScope === 'domain'
          ? '编号末段需按授权范围。要组内共享，请先在对象的「更多设置」移除声明。'
          : '编号末段需按授权范围。请先选择按授权范围，或在对象的「更多设置」移除声明。',
        'scope',
      );
    } else if (scopedValidation.plantPropertyError && !basePlantInvalid) {
      const plantMessage = !resolvedPlantProp
        ? '编号末段需指定范围属性。请选择文本且可筛选的范围属性，或在对象的「更多设置」移除声明。'
        : resolvedPlantProp.baseType !== 'string'
          ? '编号末段要求范围属性为文本类型。请改选文本范围属性，或在对象的「更多设置」移除声明。'
          : resolvedPlantProp.filterable !== true
            ? '编号末段要求范围属性可筛选。请改选可筛选的范围属性，或在对象的「更多设置」调整。'
            : `编号末段：${appendPeriod(scopedValidation.plantPropertyError)}请在对象的「更多设置」调整或移除。`;
      pushBlocking(plantMessage, 'scope');
    }

    const refChecks = [
      {
        id: scoped.code,
        error: scopedValidation.codeError,
        roleLabel: '编号属性',
        expectedType: 'string' as const,
        typeLabel: '文本类型',
      },
      {
        id: scoped.businessDate,
        error: scopedValidation.businessDateError,
        roleLabel: '业务日属性',
        expectedType: 'date' as const,
        typeLabel: '日期类型',
      },
    ];

    for (const ref of refChecks) {
      if (!ref.error) {
        continue;
      }
      const name = resolveWizardPropName(state, ref.id);
      const propRef = name ? `「${name}」` : '';
      const selectedProp = candidateDraft.properties.find(
        (prop) => prop.stableId?.trim() === ref.id,
      );
      if (resolvedPlantStableId && ref.id === resolvedPlantStableId) {
        pushBlocking(
          `范围属性不能与${ref.roleLabel}${propRef}相同。请改选范围属性，或在对象的「更多设置」调整编号末段。`,
          'scope',
        );
      } else if (!selectedProp) {
        const unchecked = state.properties.some(
          (prop) => prop.stableId?.trim() === ref.id && !prop.selected,
        );
        pushBlocking(
          unchecked
            ? `请勾回${ref.roleLabel}${propRef}，或在对象的「更多设置」调整编号末段。`
            : `${ref.roleLabel}${propRef}已不在当前对象中，请在对象的「更多设置」调整或移除编号末段。`,
          'properties',
        );
      } else if (selectedProp.baseType !== ref.expectedType) {
        pushBlocking(
          `${ref.roleLabel}${propRef}须为${ref.typeLabel}。请改回映射，或在对象的「更多设置」调整编号末段。`,
          'properties',
        );
      } else {
        pushBlocking(
          `编号末段：${appendPeriod(ref.error)}请在对象的「更多设置」调整或移除。`,
          'properties',
        );
      }
    }

    if (scopedValidation.separatorError) {
      pushBlocking(
        `编号末段分隔符无效：${appendPeriod(scopedValidation.separatorError)}请在对象的「更多设置」调整或移除。`,
        'confirm',
      );
    }
  }

  for (const prop of selectedProps) {
    if (
      prop.review &&
      (prop.review.status === 'typeChanged' ||
        prop.review.status === 'recreated' ||
        prop.review.status === 'unsupported')
    ) {
      pushBlocking(
        `属性「${prop.name || prop.columnBinding?.name || '未命名'}」：${prop.review.message}`,
        'properties',
      );
    }
    const propApiErr = validatePropertyApiName(candidateDraft.properties, prop.rowKey);
    if (propApiErr) {
      pushBlocking(
        `属性「${prop.name || prop.columnBinding?.name || '未命名'}」API 名：${propApiErr}`,
        'properties',
      );
    }
    if (prop.isPublished && state.existingBaseDraft) {
      const orig = state.existingBaseDraft.properties.find((p) => p.rowKey === prop.rowKey);
      if (orig?.baseType && prop.baseType && orig.baseType !== prop.baseType) {
        pushBlocking(`已发布属性「${prop.name || orig.name}」不可更改数据类型。`, 'properties');
      }
    }
  }

  for (const ext of state.extensions) {
    if (
      ext.keyReview &&
      ext.keyReview.status !== 'ok' &&
      ext.keyReview.status !== 'renamed'
    ) {
      pushBlocking(
        `扩展表「${ext.table.name}」键列：${ext.keyReview.message ?? '需要复核'}`,
        'properties',
      );
    }
  }

  return {
    blocking: blockingItems.map((item) => item.message),
    blockingItems,
    reminders,
  };
}
