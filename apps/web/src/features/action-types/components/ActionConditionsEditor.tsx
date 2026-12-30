// 提交条件有序编辑器：维护稳定条件 ID 与顺序，支持九种比较、参数与对象属性引用、提交时刻、常量和失败提示语。
import { type ReactElement, useMemo } from 'react';
import type {
  ObjectDraft,
  PropertyBaseType,
  PropertyDraft,
  ResolvedActionObjectBundle,
} from '../../../shared/api/actionTypes';
import { Button, IconClose, IconPlus, Input, Select, type SelectOption } from '../../../shared/ui';
import {
  type ActionConditionOp,
  ALL_CONDITION_OPS,
  BASE_TYPE_LABELS,
  BOOLEAN_CONDITION_OPS,
  CONDITION_OP_LABELS,
  type EditableActionCondition,
  type EditableActionParameter,
  type EditableConditionRightMode,
  formatNowWithLocalOffset,
  MAX_IN_VALUES,
  resolveEditableFieldBaseType,
  resolveEditableFieldProperty,
  resolveEditableParameterBaseType,
} from '../model/actionModel';
import styles from '../ActionTypesPage.module.css';

export interface ActionConditionsEditorProps {
  parameters: readonly EditableActionParameter[];
  targetObj: ObjectDraft | null | undefined;
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>;
  conditions: readonly EditableActionCondition[];
  onAllocateId: () => string;
  onChange: (nextConditions: readonly EditableActionCondition[]) => void;
  fieldErrors?: ReadonlyMap<string, string>;
}

const SELF_PARAM_SENTINEL = '__self__';

interface FieldChoice {
  readonly encoded: string;
  readonly paramUid: string;
  readonly propertyId: string;
  readonly label: string;
  readonly baseType: PropertyBaseType;
}

const BOOLEAN_VALUE_OPTIONS: readonly SelectOption<string>[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
];

/** 渲染有序提交条件列表编辑器；调整顺序只移动条目位置，绝不改变条件稳定 ID。 */
export function ActionConditionsEditor({
  parameters,
  targetObj,
  objectsById,
  conditions,
  onAllocateId,
  onChange,
  fieldErrors,
}: ActionConditionsEditorProps): ReactElement {
  const paramOptions = useMemo<SelectOption<string>[]>(
    () =>
      parameters.map((p) => ({
        value: p.uid,
        label: p.name.trim() || p.apiName.trim() || '未命名参数',
        description: p.apiName.trim() || undefined,
      })),
    [parameters],
  );

  const allFieldChoices = useMemo<FieldChoice[]>(() => {
    const choices: FieldChoice[] = [];
    for (const p of parameters) {
      const pLabel = p.name.trim() || p.apiName.trim() || '未命名参数';
      const selfType = resolveEditableParameterBaseType(p, targetObj, objectsById);
      if (selfType) {
        choices.push({
          encoded: `${p.uid}::`,
          paramUid: p.uid,
          propertyId: '',
          label: p.kind === 'value' ? pLabel : `${pLabel}（主键）`,
          baseType: selfType,
        });
      }
      if ((p.kind === 'target' || p.kind === 'foreignKey') && p.objectTypeId) {
        const refObj = objectsById.get(p.objectTypeId)?.document;
        for (const prop of refObj?.properties ?? []) {
          if (!prop.stableId || !prop.baseType) {
            continue;
          }
          choices.push({
            encoded: `${p.uid}::${prop.stableId}`,
            paramUid: p.uid,
            propertyId: prop.stableId,
            label: `${pLabel}.${prop.name?.trim() || prop.apiName?.trim() || '属性'}`,
            baseType: prop.baseType,
          });
        }
      }
    }
    return choices;
  }, [parameters, targetObj, objectsById]);

  function addCondition(): void {
    const firstParam = parameters[0];
    const nextCond: EditableActionCondition = {
      id: onAllocateId(),
      leftParamUid: firstParam?.uid ?? '',
      leftPropertyId: '',
      op: 'eq',
      rightMode: 'constant',
      rightConstantText: '',
      rightValuesText: [''],
      rightParamUid: '',
      rightPropertyId: '',
      message: '',
    };
    onChange([...conditions, nextCond]);
  }

  function updateCondition(
    id: string,
    updater: (prev: EditableActionCondition) => EditableActionCondition,
  ): void {
    onChange(conditions.map((item) => (item.id === id ? updater(item) : item)));
  }

  function moveCondition(index: number, delta: -1 | 1): void {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= conditions.length) {
      return;
    }
    const next = [...conditions];
    const current = next[index];
    const swap = next[targetIdx];
    if (!current || !swap) {
      return;
    }
    next[index] = swap;
    next[targetIdx] = current;
    onChange(next);
  }

  function removeCondition(id: string): void {
    onChange(conditions.filter((item) => item.id !== id));
  }

  function renderTypedScalarInput(
    baseType: PropertyBaseType | null,
    leftProp: PropertyDraft | null,
    value: string,
    onValue: (next: string) => void,
    inputName?: string,
    label?: string,
    error?: string,
  ): ReactElement {
    const oneOf = leftProp?.constraints?.oneOf;
    if (oneOf && oneOf.length > 0) {
      const options: SelectOption<string>[] = oneOf.map((entry) => ({
        value: entry.value,
        label: entry.label ? `${entry.label} (${entry.value})` : entry.value,
      }));
      return (
        <Select
          size="sm"
          label={label}
          name={inputName}
          options={options}
          value={value || null}
          placeholder="选择值"
          error={error}
          onValueChange={(next) => onValue(next ?? '')}
        />
      );
    }

    if (baseType === 'boolean') {
      return (
        <Select
          size="sm"
          label={label}
          name={inputName}
          options={BOOLEAN_VALUE_OPTIONS}
          value={value === 'true' || value === 'false' ? value : null}
          placeholder="选择是/否"
          error={error}
          onValueChange={(next) => onValue(next ?? '')}
        />
      );
    }

    if (baseType === 'date') {
      return (
        <Input
          size="sm"
          type="date"
          label={label}
          name={inputName}
          value={value}
          error={error}
          onChange={(event) => onValue(event.target.value)}
        />
      );
    }

    if (baseType === 'timestamp') {
      return (
        <div className={styles.inlineFieldRow}>
          <div className={styles.inlineFieldGrow}>
            <Input
              size="sm"
              label={label}
              name={inputName}
              monospace
              placeholder="2026-12-19T12:00:00+08:00"
              value={value}
              error={error}
              onChange={(event) => onValue(event.target.value)}
            />
          </div>
          <Button size="sm" kind="ghost" onClick={() => onValue(formatNowWithLocalOffset())}>
            当前时刻
          </Button>
        </div>
      );
    }

    const placeholder =
      baseType === 'integer'
        ? '输入整数'
        : baseType === 'decimal'
          ? '输入小数，例如 10.50'
          : '输入对比常量';

    return (
      <Input
        size="sm"
        label={label}
        name={inputName}
        monospace={baseType === 'integer' || baseType === 'decimal'}
        placeholder={placeholder}
        value={value}
        error={error}
        onChange={(event) => onValue(event.target.value)}
      />
    );
  }

  return (
    <div className={styles.section} data-testid="action-conditions-editor">
      <div className={styles.sectionHeader}>
        <div className={styles.sectionTitleGroup}>
          <span className={styles.sectionTitle}>{conditions.length > 1 ? '须满足全部条件' : '提交条件'}</span>
          <span className={styles.sectionCount}>{conditions.length} 条</span>
        </div>
        <Button
          size="sm"
          kind="secondary"
          icon={IconPlus}
          disabled={parameters.length === 0}
          data-testid="add-condition-btn"
          onClick={addCondition}
        >
          添加条件
        </Button>
      </div>

      {conditions.length === 0 ? (
        <span className={styles.fieldHint}>
          {parameters.length === 0
            ? '请先选择至少一个参数，再配置提交条件。'
            : '尚未配置提交条件。'}
        </span>
      ) : (
        <div className={styles.editorRows}>
          {conditions.map((cond, index) => {
            const leftParam = parameters.find((p) => p.uid === cond.leftParamUid) ?? null;
            const leftIsObjectParam = Boolean(
              leftParam && (leftParam.kind === 'target' || leftParam.kind === 'foreignKey'),
            );
            const leftRefObj = leftParam?.objectTypeId
              ? objectsById.get(leftParam.objectTypeId)?.document
              : null;

            const leftPropOptions: SelectOption<string>[] = leftIsObjectParam
              ? [
                  { value: SELF_PARAM_SENTINEL, label: '对象主键（参数本身）' },
                  ...(leftRefObj?.properties ?? [])
                    .filter((p) => Boolean(p.stableId && p.baseType))
                    .map((p) => ({
                      value: p.stableId as string,
                      label: p.name?.trim() || p.apiName?.trim() || '未命名属性',
                      description: p.baseType ? BASE_TYPE_LABELS[p.baseType] : undefined,
                    })),
                ]
              : [];

            const leftType = resolveEditableFieldBaseType(
              cond.leftParamUid,
              cond.leftPropertyId,
              parameters,
              targetObj,
              objectsById,
            );
            const leftProp = resolveEditableFieldProperty(
              cond.leftParamUid,
              cond.leftPropertyId,
              parameters,
              targetObj,
              objectsById,
            );

            const allowedOps =
              leftType === 'boolean' ? BOOLEAN_CONDITION_OPS : ALL_CONDITION_OPS;
            const opOptions: SelectOption<ActionConditionOp>[] = allowedOps.map((op) => ({
              value: op,
              label: CONDITION_OP_LABELS[op],
            }));

            const compatibleRightChoices = leftType
              ? allFieldChoices.filter((c) => c.baseType === leftType)
              : [];
            const rightFieldOptions: SelectOption<string>[] = compatibleRightChoices.map((c) => ({
              value: c.encoded,
              label: c.label,
            }));

            const rightModeOptions: SelectOption<EditableConditionRightMode>[] = [
              { value: 'constant', label: '常量' },
              {
                value: 'field',
                label: '参数或对象属性',
                disabled: compatibleRightChoices.length === 0,
              },
              ...(leftType === 'timestamp'
                ? [{ value: 'submitTime' as const, label: '提交时刻' }]
                : []),
            ];

            const condError = fieldErrors?.get(`/conditions/${index}`);
            const msgError = fieldErrors?.get(`cond-${index}-message`);
            const rightError = fieldErrors?.get(`cond-${index}-right`);
            const leftError = fieldErrors?.get(`cond-${index}-left`);

            return (
              <div
                key={cond.id}
                className={styles.editorRow}
                data-testid={`condition-row-${cond.id}`}
              >
                <div className={styles.editorRowHeader}>
                  <div className={styles.editorRowTitle}>
                    <span className={styles.conditionIndex}>条件 {index + 1}</span>
                    {leftType && (
                      <span className={styles.tagNeutral}>{BASE_TYPE_LABELS[leftType]}</span>
                    )}
                  </div>
                  <div className={styles.editorRowActions}>
                    <Button
                      size="sm"
                      kind="ghost"
                      disabled={index === 0}
                      aria-label={`上移条件 ${index + 1}`}
                      onClick={() => moveCondition(index, -1)}
                    >
                      上移
                    </Button>
                    <Button
                      size="sm"
                      kind="ghost"
                      disabled={index === conditions.length - 1}
                      aria-label={`下移条件 ${index + 1}`}
                      onClick={() => moveCondition(index, 1)}
                    >
                      下移
                    </Button>
                    <Button
                      size="sm"
                      kind="ghost"
                      aria-label={`删除条件 ${index + 1}`}
                      onClick={() => removeCondition(cond.id)}
                    >
                      移除
                    </Button>
                  </div>
                </div>

                {condError && (
                  <span className={styles.fieldError} role="alert">
                    {condError}
                  </span>
                )}

                <div className={styles.conditionFields}>
                  <div className={styles.editorRowGrid}>
                    <Select
                      size="sm"
                      label="参数"
                      name={`cond-${index}-left`}
                      options={paramOptions}
                      value={cond.leftParamUid || null}
                      placeholder="选择参数"
                      error={leftError}
                      onValueChange={(next) => {
                        const nextUid = next ?? '';
                        updateCondition(cond.id, (prev) => ({
                          ...prev,
                          leftParamUid: nextUid,
                          leftPropertyId: '',
                          rightMode: prev.op === 'in' ? 'values' : 'constant',
                          rightParamUid: '',
                          rightPropertyId: '',
                        }));
                      }}
                    />

                    {leftIsObjectParam && (
                      <Select
                        size="sm"
                        label="对象属性"
                        options={leftPropOptions}
                        value={cond.leftPropertyId || SELF_PARAM_SENTINEL}
                        onValueChange={(next) => {
                          const nextPropId = !next || next === SELF_PARAM_SENTINEL ? '' : next;
                          const nextType = resolveEditableFieldBaseType(
                            cond.leftParamUid,
                            nextPropId,
                            parameters,
                            targetObj,
                            objectsById,
                          );
                          updateCondition(cond.id, (prev) => {
                            const nextOp =
                              nextType === 'boolean' && !BOOLEAN_CONDITION_OPS.includes(prev.op)
                                ? 'eq'
                                : prev.op;
                            const nextRightMode =
                              prev.rightMode === 'submitTime' && nextType !== 'timestamp'
                                ? 'constant'
                                : prev.rightMode;
                            return {
                              ...prev,
                              leftPropertyId: nextPropId,
                              op: nextOp,
                              rightMode: nextOp === 'in' ? 'values' : nextRightMode,
                            };
                          });
                        }}
                      />
                    )}

                    <Select
                      size="sm"
                      label="比较方式"
                      name={`cond-${index}-op`}
                      options={opOptions}
                      value={cond.op}
                      onValueChange={(next) => {
                        const nextOp: ActionConditionOp = next ?? 'eq';
                        updateCondition(cond.id, (prev) => ({
                          ...prev,
                          op: nextOp,
                          rightMode:
                            nextOp === 'in'
                              ? 'values'
                              : prev.rightMode === 'values'
                                ? 'constant'
                                : prev.rightMode,
                          rightValuesText:
                            nextOp === 'in' && prev.rightValuesText.length === 0
                              ? ['']
                              : prev.rightValuesText,
                        }));
                      }}
                    />
                  </div>

                  {cond.op !== 'isNull' && cond.op !== 'notNull' && (
                    <>
                      {cond.op === 'in' ? (
                        <div className={styles.inValuesList}>
                          <div className={styles.sectionHeader}>
                            <span className={styles.fieldLabel}>
                              允许值（{cond.rightValuesText.length} / {MAX_IN_VALUES}）
                            </span>
                            <Button
                              size="sm"
                              kind="ghost"
                              icon={IconPlus}
                              disabled={cond.rightValuesText.length >= MAX_IN_VALUES}
                              onClick={() =>
                                updateCondition(cond.id, (prev) => ({
                                  ...prev,
                                  rightValuesText: [...prev.rightValuesText, ''],
                                }))
                              }
                            >
                              加一项
                            </Button>
                          </div>
                          {cond.rightValuesText.map((val, valIdx) => (
                            <div key={valIdx} className={styles.inValueRow}>
                              <div className={styles.inValueInput}>
                                {renderTypedScalarInput(
                                  leftType,
                                  leftProp,
                                  val,
                                  (nextVal) =>
                                    updateCondition(cond.id, (prev) => {
                                      const copy = [...prev.rightValuesText];
                                      copy[valIdx] = nextVal;
                                      return { ...prev, rightValuesText: copy };
                                    }),
                                  valIdx === 0 ? `cond-${index}-right` : undefined,
                                )}
                              </div>
                              <Button
                                size="sm"
                                kind="ghost"
                                icon={IconClose}
                                aria-label="移除该值"
                                disabled={cond.rightValuesText.length <= 1}
                                onClick={() =>
                                  updateCondition(cond.id, (prev) => ({
                                    ...prev,
                                    rightValuesText: prev.rightValuesText.filter(
                                      (_, i) => i !== valIdx,
                                    ),
                                  }))
                                }
                              />
                            </div>
                          ))}
                          {rightError && (
                            <span className={styles.fieldError} role="alert">
                              {rightError}
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className={styles.editorRowGrid}>
                          <Select
                            size="sm"
                            label="比较值来源"
                            options={rightModeOptions}
                            value={cond.rightMode}
                            onValueChange={(next) => {
                              const mode: EditableConditionRightMode = next ?? 'constant';
                              updateCondition(cond.id, (prev) => ({
                                ...prev,
                                rightMode: mode,
                              }));
                            }}
                          />

                          {cond.rightMode === 'constant' &&
                            renderTypedScalarInput(
                              leftType,
                              leftProp,
                              cond.rightConstantText,
                              (nextVal) =>
                                updateCondition(cond.id, (prev) => ({
                                  ...prev,
                                  rightConstantText: nextVal,
                                })),
                              `cond-${index}-right`,
                              '比较值',
                              rightError,
                            )}

                          {cond.rightMode === 'field' && (
                            <Select
                              size="sm"
                              label="比较字段"
                              name={`cond-${index}-right`}
                              options={rightFieldOptions}
                              value={
                                cond.rightParamUid
                                  ? `${cond.rightParamUid}::${cond.rightPropertyId}`
                                  : null
                              }
                              placeholder={
                                rightFieldOptions.length > 0 ? '选择同类型字段' : '暂无同类型字段'
                              }
                              error={rightError}
                              onValueChange={(encoded) => {
                                if (!encoded) {
                                  return;
                                }
                                const sep = encoded.indexOf('::');
                                const nextUid = sep >= 0 ? encoded.slice(0, sep) : encoded;
                                const nextProp = sep >= 0 ? encoded.slice(sep + 2) : '';
                                updateCondition(cond.id, (prev) => ({
                                  ...prev,
                                  rightParamUid: nextUid,
                                  rightPropertyId: nextProp,
                                }));
                              }}
                            />
                          )}

                        </div>
                      )}
                    </>
                  )}

                </div>
                <Input
                  size="sm"
                  label="未满足时提示"
                  name={`cond-${index}-message`}
                  value={cond.message}
                  error={msgError}
                  onChange={(event) =>
                    updateCondition(cond.id, (prev) => ({
                      ...prev,
                      message: event.target.value,
                    }))
                  }
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
