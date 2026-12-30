// 行动参数与提交时刻配置编辑器：供新建向导与详情编辑复用，从字段自动带出参数名与技术标识，低频项按需展开。
import { type ReactElement, useMemo, useState } from 'react';
import type {
  PropertyBaseType,
  ResolvedActionObjectBundle,
} from '../../../shared/api/actionTypes';
import {
  Button,
  cx,
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconPlus,
  Input,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import {
  type ActionTemplateKind,
  allocateUniqueParamApiName,
  BASE_TYPE_LABELS,
  type ClassifiedProperty,
  classifyObjectProperties,
  type EditableActionParameter,
  type EditableDefaultMode,
  formatNowWithLocalOffset,
  nextLocalParamUid,
  resolveEditableParameterBaseType,
} from '../model/actionModel';
import styles from '../ActionTypesPage.module.css';

export interface ActionParametersEditorProps {
  template: ActionTemplateKind;
  targetBundle: ResolvedActionObjectBundle;
  objectsById: ReadonlyMap<string, ResolvedActionObjectBundle>;
  parameters: readonly EditableActionParameter[];
  submitTime: readonly string[];
  onChange: (
    nextParameters: readonly EditableActionParameter[],
    nextSubmitTime: readonly string[],
  ) => void;
  /** 向导模式默认收起低频项（参数 API 名、说明、默认值），详情编辑对已有默认值/说明的项自动展开。 */
  mode?: 'wizard' | 'edit';
  /** 按字段名或 JSON Pointer 索引的错误信息。 */
  fieldErrors?: ReadonlyMap<string, string>;
}

const DEFAULT_MODE_OPTIONS_VALUE: readonly SelectOption<EditableDefaultMode>[] = [
  { value: 'none', label: '无默认值' },
  { value: 'constant', label: '常量' },
  { value: 'fromObject', label: '取其他对象属性' },
];

const DEFAULT_MODE_OPTIONS_FK: readonly SelectOption<EditableDefaultMode>[] = [
  { value: 'none', label: '无默认值' },
  { value: 'constant', label: '常量' },
];

const BOOLEAN_SELECT_OPTIONS: readonly SelectOption<string>[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
];

/** 渲染行动参数、外键对象参数、提交时刻与新建默认值的统一配置器。 */
export function ActionParametersEditor({
  template,
  targetBundle,
  objectsById,
  parameters,
  submitTime,
  onChange,
  mode = 'edit',
  fieldErrors,
}: ActionParametersEditorProps): ReactElement {
  const [expandedOverrides, setExpandedOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );

  const classified = useMemo(
    () => classifyObjectProperties(targetBundle.document, targetBundle.foreignKeyLinks, template),
    [targetBundle, template],
  );

  const classifiedById = useMemo(() => {
    const map = new Map<string, ClassifiedProperty>();
    for (const item of classified) {
      map.set(item.stableId, item);
    }
    return map;
  }, [classified]);

  const paramByPropId = useMemo(() => {
    const map = new Map<string, EditableActionParameter>();
    for (const param of parameters) {
      if (param.kind !== 'target' && param.propertyId) {
        map.set(param.propertyId, param);
      }
    }
    return map;
  }, [parameters]);

  const submitTimeSet = useMemo(() => new Set(submitTime), [submitTime]);

  const selectableProperties = useMemo(
    () => classified.filter((item) => item.writable || item.isOneToOneFk),
    [classified],
  );

  const pkProp = useMemo(() => classified.find((item) => item.isPrimaryKey) ?? null, [classified]);

  const uncoveredCreateRequired = useMemo(() => {
    if (template !== 'createObject') {
      return [];
    }
    return classified.filter((item) => {
      if (!item.mustCoverInCreate || !item.writable) {
        return false;
      }
      if (submitTimeSet.has(item.stableId)) {
        return false;
      }
      const existing = paramByPropId.get(item.stableId);
      return !existing || !existing.required;
    });
  }, [template, classified, submitTimeSet, paramByPropId]);

  const objectParameters = useMemo(
    () => parameters.filter((p) => p.kind === 'target' || p.kind === 'foreignKey'),
    [parameters],
  );

  function toggleAdvancedRow(uid: string, currentlyOpen: boolean): void {
    setExpandedOverrides((prev) => {
      const next = new Map(prev);
      next.set(uid, !currentlyOpen);
      return next;
    });
  }

  function addPropertyAsParameter(item: ClassifiedProperty): void {
    if (!item.writable) {
      return;
    }
    const usedNames = new Set(parameters.map((p) => p.apiName.trim()).filter(Boolean));
    const apiName = allocateUniqueParamApiName(item.apiName, usedNames, 'field');
    const isFk = Boolean(item.fkLink && !item.isOneToOneFk);
    const nextParam: EditableActionParameter = {
      uid: nextLocalParamUid(),
      apiName,
      name: item.name,
      description: '',
      required: item.forceRequired,
      kind: isFk ? 'foreignKey' : 'value',
      propertyId: item.stableId,
      objectTypeId: isFk && item.fkLink ? item.fkLink.fromObjectTypeId : undefined,
      defaultMode: 'none',
      defaultConstantText: '',
      defaultFromParamUid: '',
      defaultFromPropertyId: '',
    };
    const nextSubmitTime = submitTime.filter((id) => id !== item.stableId);
    onChange([...parameters, nextParam], nextSubmitTime);
  }

  function removeProperty(stableId: string): void {
    const nextParams = parameters.filter((p) => p.propertyId !== stableId);
    const nextSubmitTime = submitTime.filter((id) => id !== stableId);
    onChange(nextParams, nextSubmitTime);
  }

  function togglePropertySelection(item: ClassifiedProperty): void {
    if (!item.writable) {
      return;
    }
    if (paramByPropId.has(item.stableId) || submitTimeSet.has(item.stableId)) {
      removeProperty(item.stableId);
      return;
    }
    addPropertyAsParameter(item);
  }

  function switchPropertyToSubmitTime(stableId: string): void {
    const item = classifiedById.get(stableId);
    if (!item?.canUseSubmitTime) {
      return;
    }
    const nextParams = parameters.filter((p) => p.propertyId !== stableId);
    const nextSubmitTime = submitTimeSet.has(stableId) ? submitTime : [...submitTime, stableId];
    onChange(nextParams, nextSubmitTime);
  }

  function fillMissingRequired(): void {
    const nextParams = [...parameters];
    const usedNames = new Set(nextParams.map((p) => p.apiName.trim()).filter(Boolean));
    const nextSubmitTime = [...submitTime];

    for (const item of uncoveredCreateRequired) {
      const existingIdx = nextParams.findIndex((p) => p.propertyId === item.stableId);
      if (existingIdx >= 0) {
        const existing = nextParams[existingIdx];
        if (existing) {
          nextParams[existingIdx] = { ...existing, required: true };
        }
        continue;
      }
      const apiName = allocateUniqueParamApiName(item.apiName, usedNames, 'field');
      usedNames.add(apiName);
      const isFk = Boolean(item.fkLink && !item.isOneToOneFk);
      nextParams.push({
        uid: nextLocalParamUid(),
        apiName,
        name: item.name,
        description: '',
        required: true,
        kind: isFk ? 'foreignKey' : 'value',
        propertyId: item.stableId,
        objectTypeId: isFk && item.fkLink ? item.fkLink.fromObjectTypeId : undefined,
        defaultMode: 'none',
        defaultConstantText: '',
        defaultFromParamUid: '',
        defaultFromPropertyId: '',
      });
    }
    onChange(nextParams, nextSubmitTime);
  }

  function updateParameter(
    uid: string,
    updater: (prev: EditableActionParameter) => EditableActionParameter,
  ): void {
    onChange(
      parameters.map((p) => (p.uid === uid ? updater(p) : p)),
      submitTime,
    );
  }

  function renderConstantDefaultInput(
    param: EditableActionParameter,
    baseType: PropertyBaseType | null,
    propInfo: ClassifiedProperty | undefined,
    errorText: string | undefined,
  ): ReactElement {
    const fieldName = `param-${param.uid}-default`;
    const oneOf = propInfo?.property.constraints?.oneOf;
    if (oneOf && oneOf.length > 0) {
      const options: SelectOption<string>[] = oneOf.map((entry) => ({
        value: entry.value,
        label: entry.label ? `${entry.label} (${entry.value})` : entry.value,
      }));
      return (
        <Select
          size="sm"
          label="默认常量值"
          name={fieldName}
          options={options}
          value={param.defaultConstantText || null}
          placeholder="选择允许值"
          error={errorText}
          onValueChange={(next) =>
            updateParameter(param.uid, (prev) => ({
              ...prev,
              defaultConstantText: next ?? '',
            }))
          }
        />
      );
    }

    if (baseType === 'boolean') {
      return (
        <Select
          size="sm"
          label="默认常量值"
          name={fieldName}
          options={BOOLEAN_SELECT_OPTIONS}
          value={
            param.defaultConstantText === 'true' || param.defaultConstantText === 'false'
              ? param.defaultConstantText
              : null
          }
          placeholder="选择是/否"
          error={errorText}
          onValueChange={(next) =>
            updateParameter(param.uid, (prev) => ({
              ...prev,
              defaultConstantText: next ?? '',
            }))
          }
        />
      );
    }

    if (baseType === 'date') {
      return (
        <Input
          size="sm"
          type="date"
          label="默认常量值"
          name={fieldName}
          value={param.defaultConstantText}
          error={errorText}
          onChange={(event) =>
            updateParameter(param.uid, (prev) => ({
              ...prev,
              defaultConstantText: event.target.value,
            }))
          }
        />
      );
    }

    if (baseType === 'timestamp') {
      return (
        <div className={styles.inlineFieldRow}>
          <div className={styles.inlineFieldGrow}>
            <Input
              size="sm"
              label="默认常量值（带时区）"
              name={fieldName}
              monospace
              placeholder="2026-12-19T12:00:00+08:00"
              value={param.defaultConstantText}
              error={errorText}
              onChange={(event) =>
                updateParameter(param.uid, (prev) => ({
                  ...prev,
                  defaultConstantText: event.target.value,
                }))
              }
            />
          </div>
          <Button
            size="sm"
            kind="ghost"
            onClick={() =>
              updateParameter(param.uid, (prev) => ({
                ...prev,
                defaultConstantText: formatNowWithLocalOffset(),
              }))
            }
          >
            当前时刻
          </Button>
        </div>
      );
    }

    const placeholder =
      baseType === 'integer'
        ? '如 10'
        : baseType === 'decimal'
          ? '如 12.50'
          : '输入默认值';

    return (
      <Input
        size="sm"
        label="默认常量值"
        name={fieldName}
        monospace={baseType === 'integer' || baseType === 'decimal'}
        placeholder={placeholder}
        value={param.defaultConstantText}
        error={errorText}
        onChange={(event) =>
          updateParameter(param.uid, (prev) => ({
            ...prev,
            defaultConstantText: event.target.value,
          }))
        }
      />
    );
  }

  const parametersLevelError = fieldErrors?.get('/parameters') ?? fieldErrors?.get('parameters');
  const selectedWritableCount =
    parameters.filter((p) => p.kind !== 'target').length + submitTime.length;

  return (
    <div className={styles.section} data-testid="action-parameters-editor">
      <div className={styles.propPickerBox}>
        <div className={styles.sectionHeader}>
          <div className={styles.fieldLabelRow}>
            <span className={styles.fieldLabel}>
              {template === 'createObject' ? '新建时填写的属性' : '要修改的属性'}
            </span>
            {template === 'modifyObject' ? (
              <span className={styles.requiredBadge}>必填 · 至少 1 项</span>
            ) : uncoveredCreateRequired.length > 0 ? (
              <span className={styles.requiredBadge}>含未覆盖必填项</span>
            ) : null}
          </div>
          {template === 'createObject' && pkProp && (
            <span className={styles.fieldHint}>主键「{pkProp.name}」自动生成</span>
          )}
        </div>

        {selectableProperties.length === 0 ? (
          <span className={styles.fieldHint}>该对象暂无可由行动填写的属性。</span>
        ) : (
          <div className={styles.propChipGrid}>
            {selectableProperties.map((item) => {
              const isParam = paramByPropId.has(item.stableId);
              const isSubmit = submitTimeSet.has(item.stableId);
              const isSelected = isParam || isSubmit;
              const typeLabel = item.baseType ? BASE_TYPE_LABELS[item.baseType] : '';
              return (
                <button
                  key={item.stableId}
                  type="button"
                  disabled={!item.writable}
                  aria-pressed={isSelected}
                  title={item.blockedReason ?? undefined}
                  className={cx(
                    styles.propToggleBtn,
                    isParam && styles.propToggleActive,
                    isSubmit && styles.propToggleSubmitTime,
                  )}
                  onClick={() => togglePropertySelection(item)}
                >
                  {isSelected && <IconCheck size={12} />}
                  <span>{item.name}</span>
                  {typeLabel && <span className={styles.fieldHint}>{typeLabel}</span>}
                  {item.isPlant && template === 'createObject' && (
                    <span className={styles.tagWarn}>范围属性</span>
                  )}
                  {item.isSourceRequired && <span className={styles.requiredDot}>必填</span>}
                  {item.isOneToOneFk && <span className={styles.tagBad}>1:1 外键不可写</span>}
                  {isSubmit && <span>· 提交时刻</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {uncoveredCreateRequired.length > 0 && (
        <div className={styles.calloutWarn} role="status">
          <div className={styles.calloutMain}>
            <IconAlertTriangle size={15} className={styles.calloutIconWarn} />
            <span>
              尚缺必填来源：{uncoveredCreateRequired.map((item) => item.name).join('、')}
            </span>
          </div>
          <Button size="sm" kind="secondary" icon={IconPlus} onClick={fillMissingRequired}>
            补齐必填项
          </Button>
        </div>
      )}

      {parametersLevelError && (
        <span className={styles.fieldError} role="alert">
          {parametersLevelError}
        </span>
      )}

      {parameters.length > 0 && (
        <div className={styles.editorRows}>
          {mode === 'wizard' && selectedWritableCount > 0 && (
            <div className={styles.sectionHeader}>
              <span className={styles.fieldHint}>
                已带出 {parameters.length} 个参数
                {submitTime.length > 0 ? `，${submitTime.length} 项提交时刻` : ''}
              </span>
            </div>
          )}

          {parameters.map((param) => {
            const propInfo = param.propertyId ? classifiedById.get(param.propertyId) : undefined;
            const baseType = resolveEditableParameterBaseType(
              param,
              targetBundle.document,
              objectsById,
            );
            const fkLink = propInfo?.fkLink ?? null;
            const canToggleFk =
              param.kind !== 'target' && Boolean(fkLink && !fkLink.isOneToOne);
            const nameError =
              fieldErrors?.get(`param-${param.uid}-name`) ??
              fieldErrors?.get(`/parameters/${param.apiName.trim()}`);
            const apiError =
              fieldErrors?.get(`param-${param.uid}-apiName`) ??
              fieldErrors?.get(`param-api-${param.apiName.trim()}`);
            const defaultError =
              fieldErrors?.get(`param-${param.uid}-default`) ??
              fieldErrors?.get(`/parameters/${param.apiName.trim()}/default`);
            const propertyError =
              fieldErrors?.get(`/parameters/${param.apiName.trim()}/property`) ??
              fieldErrors?.get(`/parameters/${param.apiName.trim()}/object`);

            const hasAdvancedError = Boolean(
              apiError || defaultError || (param.kind === 'target' && nameError),
            );
            const isAdvancedOpen = hasAdvancedError || expandedOverrides.get(param.uid) || false;

            const sourceObjParams = objectParameters.filter((item) => item.uid !== param.uid);
            const sourceObjOptions: SelectOption<string>[] = sourceObjParams.map((item) => ({
              value: item.uid,
              label: `${item.name.trim() || item.apiName} (${item.apiName})`,
            }));

            const selectedSourceObjParam = sourceObjParams.find(
              (item) => item.uid === param.defaultFromParamUid,
            );
            const selectedSourceObjBundle = selectedSourceObjParam?.objectTypeId
              ? objectsById.get(selectedSourceObjParam.objectTypeId)
              : undefined;
            const compatibleSourceProps: SelectOption<string>[] = (
              selectedSourceObjBundle?.document.properties ?? []
            )
              .filter((p) => Boolean(p.stableId && baseType && p.baseType === baseType))
              .map((p) => ({
                value: p.stableId as string,
                label: p.name?.trim() || p.apiName?.trim() || '未命名属性',
                description: p.apiName,
              }));

            const isTargetCompact = param.kind === 'target' && mode === 'wizard';

            return (
              <div
                key={param.uid}
                className={cx(styles.editorRow, styles.paramCompactRow)}
                data-testid={`param-row-${param.apiName || param.uid}`}
              >
                <div className={styles.editorRowHeader}>
                  <div className={styles.editorRowTitle}>
                    {param.kind === 'target' ? (
                      <>
                        <span className={styles.tagAccent}>修改目标</span>
                        <span>{param.name || targetBundle.document.name || targetBundle.document.apiName}</span>
                        <span className={styles.requiredDot}>必填</span>
                      </>
                    ) : (
                      <>
                        <span>{propInfo?.name ?? '已选属性'}</span>
                        {param.kind === 'foreignKey' ? (
                          <span className={styles.tagAccent}>
                            对象 →{' '}
                            {fkLink?.fromName ||
                              objectsById.get(param.objectTypeId ?? '')?.document.name ||
                              '关联对象'}
                          </span>
                        ) : (
                          baseType && (
                            <span className={styles.tagNeutral}>{BASE_TYPE_LABELS[baseType]}</span>
                          )
                        )}
                      </>
                    )}
                    {!isAdvancedOpen && param.defaultMode !== 'none' && (
                      <span className={styles.tagOk}>有默认值</span>
                    )}
                    {propInfo?.isOneToOneFk && (
                      <span className={styles.tagBad}>一对一外键不可写</span>
                    )}
                  </div>

                  <div className={styles.editorRowActions}>
                    {canToggleFk && fkLink && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() =>
                          updateParameter(param.uid, (prev) => {
                            const toFk = prev.kind !== 'foreignKey';
                            return {
                              ...prev,
                              kind: toFk ? 'foreignKey' : 'value',
                              objectTypeId: toFk ? fkLink.fromObjectTypeId : undefined,
                              defaultMode:
                                toFk && prev.defaultMode === 'fromObject'
                                  ? 'none'
                                  : prev.defaultMode,
                              preservedCandidates: toFk ? prev.preservedCandidates : undefined,
                            };
                          })
                        }
                      >
                        {param.kind === 'foreignKey' ? '改为值参数' : `改为对象（${fkLink.fromName}）`}
                      </Button>
                    )}
                    {param.kind !== 'target' && propInfo?.canUseSubmitTime && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => switchPropertyToSubmitTime(propInfo.stableId)}
                      >
                        改为提交时刻
                      </Button>
                    )}
                    <Button
                      size="sm"
                      kind="ghost"
                      aria-expanded={isAdvancedOpen}
                      data-testid={`param-more-${param.apiName || param.uid}`}
                      onClick={() => toggleAdvancedRow(param.uid, isAdvancedOpen)}
                    >
                      {isAdvancedOpen ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                      <span>更多</span>
                    </Button>
                    {param.kind !== 'target' && param.propertyId && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => removeProperty(param.propertyId as string)}
                      >
                        移除
                      </Button>
                    )}
                  </div>
                </div>

                {propertyError && (
                  <span className={styles.fieldError} role="alert">
                    {propertyError}
                  </span>
                )}

                {!isTargetCompact && (
                  <div className={styles.paramPrimaryLine}>
                    <div className={styles.paramNameInput}>
                      <Input
                        size="sm"
                        label="参数名"
                        name={`param-${param.uid}-name`}
                        value={param.name}
                        error={nameError}
                        onChange={(event) =>
                          updateParameter(param.uid, (prev) => ({
                            ...prev,
                            name: event.target.value,
                          }))
                        }
                      />
                    </div>
                    <label
                      className={cx(
                        styles.checkboxLabel,
                        styles.paramRequiredToggle,
                        (param.kind === 'target' || propInfo?.forceRequired) &&
                          styles.checkboxLabelDisabled,
                      )}
                    >
                      <input
                        type="checkbox"
                        checked={param.kind === 'target' ? true : param.required}
                        disabled={param.kind === 'target' || Boolean(propInfo?.forceRequired)}
                        onChange={(event) =>
                          updateParameter(param.uid, (prev) => ({
                            ...prev,
                            required: event.target.checked,
                          }))
                        }
                      />
                      <span>必填</span>
                    </label>
                  </div>
                )}

                {isAdvancedOpen && (
                  <div className={styles.paramAdvancedBody}>
                    <div className={styles.editorRowGrid}>
                      {isTargetCompact && (
                        <Input
                          size="sm"
                          label="参数名"
                          name={`param-${param.uid}-name`}
                          value={param.name}
                          error={nameError}
                          onChange={(event) =>
                            updateParameter(param.uid, (prev) => ({
                              ...prev,
                              name: event.target.value,
                            }))
                          }
                        />
                      )}
                      <Input
                        size="sm"
                        label="参数 API 名"
                        name={`param-${param.uid}-apiName`}
                        monospace
                        placeholder="如 status"
                        value={param.apiName}
                        error={apiError}
                        onChange={(event) =>
                          updateParameter(param.uid, (prev) => ({
                            ...prev,
                            apiName: event.target.value,
                          }))
                        }
                      />
                      <Input
                        size="sm"
                        label="参数说明（可选）"
                        value={param.description}
                        onChange={(event) =>
                          updateParameter(param.uid, (prev) => ({
                            ...prev,
                            description: event.target.value,
                          }))
                        }
                      />
                    </div>

                    {template === 'createObject' && param.kind !== 'target' && (
                      <div className={styles.editorRowGrid}>
                        <Select
                          size="sm"
                          label="默认值（可选）"
                          options={
                            param.kind === 'value' && sourceObjParams.length > 0
                              ? DEFAULT_MODE_OPTIONS_VALUE
                              : DEFAULT_MODE_OPTIONS_FK
                          }
                          value={param.defaultMode}
                          onValueChange={(next) => {
                            const nextMode: EditableDefaultMode = next ?? 'none';
                            updateParameter(param.uid, (prev) => ({
                              ...prev,
                              defaultMode: nextMode,
                              defaultFromParamUid:
                                nextMode === 'fromObject'
                                  ? prev.defaultFromParamUid || sourceObjParams[0]?.uid || ''
                                  : prev.defaultFromParamUid,
                            }));
                          }}
                        />

                        {param.defaultMode === 'constant' &&
                          renderConstantDefaultInput(param, baseType, propInfo, defaultError)}

                        {param.defaultMode === 'fromObject' && (
                          <>
                            <Select
                              size="sm"
                              label="来源对象参数"
                              options={sourceObjOptions}
                              value={param.defaultFromParamUid || null}
                              placeholder="选择对象参数"
                              onValueChange={(next) =>
                                updateParameter(param.uid, (prev) => ({
                                  ...prev,
                                  defaultFromParamUid: next ?? '',
                                  defaultFromPropertyId: '',
                                }))
                              }
                            />
                            <Select
                              size="sm"
                              label="来源属性"
                              name={`param-${param.uid}-default`}
                              options={compatibleSourceProps}
                              value={param.defaultFromPropertyId || null}
                              placeholder={
                                compatibleSourceProps.length > 0
                                  ? '选择同类型属性'
                                  : '该对象无同类型属性'
                              }
                              error={defaultError}
                              disabled={compatibleSourceProps.length === 0}
                              onValueChange={(next) =>
                                updateParameter(param.uid, (prev) => ({
                                  ...prev,
                                  defaultFromPropertyId: next ?? '',
                                }))
                              }
                            />
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {submitTime.length > 0 && (
        <div className={styles.editorRows}>
          {submitTime.map((propId) => {
            const propInfo = classifiedById.get(propId);
            return (
              <div key={propId} className={cx(styles.editorRow, styles.paramCompactRow)}>
                <div className={styles.editorRowHeader}>
                  <div className={styles.editorRowTitle}>
                    <span>{propInfo?.name ?? '时间属性'}</span>
                    <span className={styles.tagOk}>提交时刻自动写入</span>
                    {propInfo?.apiName && (
                      <code className={styles.subMono}>{propInfo.apiName}</code>
                    )}
                  </div>
                  <div className={styles.editorRowActions}>
                    {propInfo?.writable && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => addPropertyAsParameter(propInfo)}
                      >
                        改作输入参数
                      </Button>
                    )}
                    <Button
                      size="sm"
                      kind="ghost"
                      onClick={() => removeProperty(propId)}
                    >
                      移除
                    </Button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
