// 可复用定义显式确认表单面板：分别呈现值类型、共享属性与接口配置，并支持编辑时实时查看影响范围与 412/422 恢复。
import {
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession } from '../../app/session/SessionContext';
import { resolveDomainName } from '../../shared/api/changes';
import { extractHealthPointerFieldName } from '../../shared/api/healthChecks';
import type {
  DefinitionStatus,
  DefinitionVisibility,
  PropertyBaseType,
  PropertyRole,
} from '../../shared/api/reusable';
import { GroupMark } from '../../shared/visuals';
import { useActiveChange } from '../../app/WorkspaceContext';
import { ReusableMark } from './ReusableMark';
import {
  ConstraintsEditor,
  DefinitionUsesSection,
  formatConstraintsSummary,
  LabelsEditor,
  REUSABLE_BASE_TYPE_LABELS,
  REUSABLE_KIND_LABELS,
  REUSABLE_ROLE_LABELS,
  REUSABLE_STATUS_LABELS,
  REUSABLE_VISIBILITY_LABELS,
  suggestApiName,
  suggestLocalPropertyApiNameFromShared,
  useModelingReusableCatalog,
  useSelectedReusableEntries,
} from '../../shared/reusable';
import {
  StepDialog,
  type StepDialogFocusTarget,
  Button,
  ErrorNotice,
  IconClose,
  IconPlus,
  Input,
  Select,
  type SelectOption,
  Switch,
  Textarea,
} from '../../shared/ui';
import type {
  EditableInterfacePropertyRow,
  UseReusableEditorResult,
} from './useReusableEditor';
import styles from './ReusablePage.module.css';

export interface ReusableFormsProps {
  editor: UseReusableEditorResult;
  changeId: string;
  initialFocusTarget?: {
    readonly requestKey: number;
    readonly stableId: string;
    readonly pointer: string;
  } | null;
  onCancel: () => void;
}

const NONE_OPTION_VALUE = '__none__';

const MORE_REUSABLE_FIELDS = new Set<string>([
  'apiName',
  'namespace',
  'labels',
  'aliases',
  'visibility',
  'status',
]);

function stepForField(fieldName: string, kind: string): string {
  return MORE_REUSABLE_FIELDS.has(fieldName) || fieldName === 'name' ||
    fieldName === 'description' || (fieldName === 'baseType' && kind === 'valueType')
    ? 'metadata'
    : 'config';
}

const BASE_TYPE_OPTIONS: SelectOption<PropertyBaseType>[] = (
  Object.entries(REUSABLE_BASE_TYPE_LABELS) as [PropertyBaseType, string][]
).map(([value, label]) => ({ value, label }));

const ROLE_OPTIONS: SelectOption<string>[] = [
  { value: NONE_OPTION_VALUE, label: '不指定角色' },
  ...(Object.entries(REUSABLE_ROLE_LABELS) as [PropertyRole, string][]).map(([value, label]) => ({
    value,
    label,
  })),
];

const VISIBILITY_OPTIONS: SelectOption<DefinitionVisibility>[] = (
  Object.entries(REUSABLE_VISIBILITY_LABELS) as [DefinitionVisibility, string][]
).map(([value, label]) => ({ value, label }));

const STATUS_OPTIONS: SelectOption<DefinitionStatus>[] = (
  Object.entries(REUSABLE_STATUS_LABELS) as [DefinitionStatus, string][]
).map(([value, label]) => ({ value, label }));

const INTERFACE_PROP_MODE_OPTIONS: SelectOption<'shared' | 'custom'>[] = [
  { value: 'shared', label: '复用共享属性' },
  { value: 'custom', label: '自定义属性' },
];

/** 渲染值类型、共享属性或接口的新建/编辑表单；仅在点击确认按钮时写入改动单。 */
export function ReusableForms({
  editor,
  changeId,
  initialFocusTarget = null,
  onCancel,
}: ReusableFormsProps): ReactElement {
  const session = useAuthenticatedSession();
  const nameInputId = useId();
  const valueTypeBaseTypeId = useId();
  const sharedPropBaseTypeId = useId();
  const activeChange = useActiveChange();
  const [step, setStep] = useState('metadata');
  const [focusTarget, setFocusTarget] = useState<StepDialogFocusTarget | null>(null);
  const sharedOptionsRef = useRef<HTMLDetailsElement | null>(null);
  const moreDetailsRef = useRef<HTMLDetailsElement | null>(null);
  const lastHandledFocusRef = useRef(0);
  const [attemptedSubmit, setAttemptedSubmit] = useState(false);

  const {
    form,
    updateForm,
    addInterfaceProperty,
    updateInterfaceProperty,
    removeInterfaceProperty,
    apiNameState,
    localIssues,
    serverFieldIssues,
    savePhase,
    saveError,
    conflict,
    hasPendingUncertainPlan,
    submit,
    acceptLatestConflict,
    rebaseAndResaveConflict,
    discardPendingPlan,
  } = editor;

  const needsValueTypes = form.kind === 'sharedProperty' || form.kind === 'interface';
  const needsSharedProps = form.kind === 'interface';

  const valueTypeCatalog = useModelingReusableCatalog({
    kind: 'valueType',
    changeId,
    enabled: needsValueTypes,
  });

  const sharedPropCatalog = useModelingReusableCatalog({
    kind: 'sharedProperty',
    changeId,
    enabled: needsSharedProps,
  });

  const selectedValueTypeIds = useMemo(
    () =>
      form.kind === 'sharedProperty'
        ? [form.valueType]
        : form.kind === 'interface'
          ? form.properties.map((row) => row.valueType)
          : [],
    [form.kind, form.valueType, form.properties],
  );
  const selectedSharedPropIds = useMemo(
    () =>
      form.kind === 'interface'
        ? form.properties.map((row) => row.sharedProperty)
        : [],
    [form.kind, form.properties],
  );

  const offPageValueTypes = useSelectedReusableEntries({
    ids: selectedValueTypeIds,
    catalogItems: valueTypeCatalog.items,
    changeId,
    enabled: needsValueTypes,
  });
  const offPageSharedProps = useSelectedReusableEntries({
    ids: selectedSharedPropIds,
    catalogItems: sharedPropCatalog.items,
    changeId,
    enabled: needsSharedProps,
  });

  const domain = session.domains.find((d) => d.id === form.domainId);
  const domainName = resolveDomainName(session.domains, form.domainId);
  const kindLabel = REUSABLE_KIND_LABELS[form.kind];
  const isSaving = savePhase === 'saving';
  const isEditingExisting = Boolean(form.stableId);
  const apiNameTouchedRef = useRef(Boolean(form.apiName.trim() || form.stableId));
  const fallbackApiPrefix =
    form.kind === 'interface'
      ? 'Interface'
      : form.kind === 'sharedProperty'
        ? 'SharedProp'
        : 'ValueType';

  const sharedPropApiNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of sharedPropCatalog.items) {
      if (item.apiName) {
        map.set(item.id, item.apiName);
      }
    }
    for (const entry of offPageSharedProps.entries.values()) {
      if (entry.apiName && !map.has(entry.id)) {
        map.set(entry.id, entry.apiName);
      }
    }
    return map;
  }, [sharedPropCatalog.items, offPageSharedProps.entries]);

  const sharedPropertyOptions = useMemo<SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = sharedPropCatalog.items.map((item) => {
      const itemDomain = resolveDomainName(session.domains, item.domainId);
      const typeLabel = item.baseType ? REUSABLE_BASE_TYPE_LABELS[item.baseType] : '';
      return {
        value: item.id,
        label: item.name,
        description: [typeLabel, itemDomain, item.apiName].filter(Boolean).join(' · '),
      };
    });
    const seen = new Set(options.map((opt) => opt.value));
    for (const rawId of selectedSharedPropIds) {
      if (!rawId || seen.has(rawId)) {
        continue;
      }
      seen.add(rawId);
      const resolved = offPageSharedProps.entries.get(rawId);
      if (resolved) {
        const typeLabel = resolved.baseType ? REUSABLE_BASE_TYPE_LABELS[resolved.baseType] : '';
        options.unshift({
          value: rawId,
          label: resolved.name || '已选共享属性',
          description: [
            typeLabel,
            resolveDomainName(session.domains, resolved.domainId),
            resolved.apiName,
          ]
            .filter(Boolean)
            .join(' · '),
        });
      } else {
        options.unshift({
          value: rawId,
          label: offPageSharedProps.isLoadingAny ? '已选共享属性（加载中…）' : '已选共享属性',
        });
      }
    }
    return options;
  }, [
    sharedPropCatalog.items,
    selectedSharedPropIds,
    offPageSharedProps.entries,
    offPageSharedProps.isLoadingAny,
    session.domains,
  ]);

  const buildValueTypeOptions = useCallback(
    (baseType: PropertyBaseType, selectedId: string | null): SelectOption<string>[] => {
      const matched = valueTypeCatalog.items.filter(
        (item) => !item.baseType || item.baseType === baseType,
      );
      const options: SelectOption<string>[] = [
        { value: NONE_OPTION_VALUE, label: '不指定值类型' },
        ...matched.map((item) => ({
          value: item.id,
          label: item.name,
          description: [resolveDomainName(session.domains, item.domainId), item.apiName]
            .filter(Boolean)
            .join(' · '),
        })),
      ];
      if (selectedId && !options.some((opt) => opt.value === selectedId)) {
        const resolved = offPageValueTypes.entries.get(selectedId);
        options.splice(1, 0, {
          value: selectedId,
          label:
            resolved?.name ||
            (offPageValueTypes.isLoadingAny ? '已选值类型（加载中…）' : '已选值类型'),
          description: resolved
            ? [resolveDomainName(session.domains, resolved.domainId), resolved.apiName]
                .filter(Boolean)
                .join(' · ')
            : undefined,
        });
      }
      return options;
    },
    [
      valueTypeCatalog.items,
      offPageValueTypes.entries,
      offPageValueTypes.isLoadingAny,
      session.domains,
    ],
  );

  const sharedPropValueTypeOptions = useMemo(
    () => buildValueTypeOptions(form.baseType, form.valueType),
    [buildValueTypeOptions, form.baseType, form.valueType],
  );

  const visibleIssues = useMemo(() => {
    if (serverFieldIssues.length > 0) {
      return serverFieldIssues;
    }
    return attemptedSubmit
      ? localIssues.filter((issue) => stepForField(issue.fieldName, form.kind) === step)
      : [];
  }, [serverFieldIssues, attemptedSubmit, localIssues, step, form.kind]);

  const focusField = useCallback((fieldName: string): void => {
    if (!fieldName) {
      return;
    }
    if (MORE_REUSABLE_FIELDS.has(fieldName) && moreDetailsRef.current) {
      moreDetailsRef.current.open = true;
    }
    if (['role', 'unitFixed', 'displayFormat'].includes(fieldName) && sharedOptionsRef.current) {
      sharedOptionsRef.current.open = true;
    }
    const stepId = stepForField(fieldName, form.kind);
    setStep(stepId);
    setFocusTarget((previous) => ({
      stepId,
      fieldName,
      requestKey: (previous?.requestKey ?? 0) + 1,
    }));
  }, [form.kind]);

  function changeStep(next: string): void {
    if (isSaving) return;
    if (next === 'confirm' || (step === 'metadata' && next === 'config')) {
      const issue = localIssues.find(({ fieldName }) =>
        next === 'confirm' || stepForField(fieldName, form.kind) === 'metadata'
      );
      if (!hasPendingUncertainPlan && issue) {
        setAttemptedSubmit(true);
        focusField(issue.fieldName);
        return;
      }
    }
    setAttemptedSubmit(false);
    setStep(next);
  }

  useEffect(() => {
    const hasFoldedIssue = visibleIssues.some((issue) => MORE_REUSABLE_FIELDS.has(issue.fieldName));
    const hasApiConflict =
      apiNameState === 'taken' || apiNameState === 'invalid' || apiNameState === 'otherDraft';
    if ((hasFoldedIssue || hasApiConflict) && moreDetailsRef.current) {
      moreDetailsRef.current.open = true;
    }
  }, [apiNameState, visibleIssues]);

  // 从健康检查进入时，按稳定标识定位对应步骤和属性行。
  const focusRequestKey = initialFocusTarget?.requestKey ?? 0;
  const focusStableId = initialFocusTarget?.stableId ?? '';
  const focusPointer = initialFocusTarget?.pointer ?? '';
  const matchedInterfacePropIndex = useMemo(() => {
    if (
      form.kind !== 'interface' ||
      !focusStableId ||
      focusStableId === form.stableId
    ) {
      return -1;
    }
    return form.properties.findIndex((row) => row.stableId === focusStableId);
  }, [form.kind, form.stableId, form.properties, focusStableId]);

  useEffect(() => {
    if (focusRequestKey <= 0 || focusRequestKey === lastHandledFocusRef.current) {
      return;
    }

    const rawField = extractHealthPointerFieldName(focusPointer);
    let targetField = '';

    if (
      form.kind === 'interface' &&
      focusStableId &&
      focusStableId !== form.stableId
    ) {
      if (matchedInterfacePropIndex < 0) {
        lastHandledFocusRef.current = focusRequestKey;
        return;
      }
      const propField = rawField || 'name';
      targetField = `ifaceProp-${matchedInterfacePropIndex}-${propField}`;
    } else if (rawField) {
      const mapped: Record<string, string> = {
        unit: 'unitFixed',
        range: 'rangeMin',
        oneOf: 'oneOf',
      };
      targetField = mapped[rawField] ?? rawField;
      if (MORE_REUSABLE_FIELDS.has(rawField)) {
        if (moreDetailsRef.current) {
          moreDetailsRef.current.open = true;
        }
      }
    }

    if (!targetField) {
      lastHandledFocusRef.current = focusRequestKey;
      return;
    }

    lastHandledFocusRef.current = focusRequestKey;
    focusField(targetField);
  }, [
    focusField,
    focusRequestKey,
    focusStableId,
    focusPointer,
    form.kind,
    form.stableId,
    matchedInterfacePropIndex,
  ]);

  function handleCancelClick(): void {
    // 关闭时只保留结果待确认的计划与输入，重开可继续核对。
    if (!hasPendingUncertainPlan) {
      discardPendingPlan();
    }
    onCancel();
  }

  function handleConfirmClick(): void {
    setAttemptedSubmit(true);
    const firstIssue = localIssues[0];
    if (!hasPendingUncertainPlan && firstIssue) {
      focusField(firstIssue.fieldName);
      return;
    }
    void submit();
  }

  let apiNameHelper: string | undefined;
  let apiNameError: string | undefined;
  if (apiNameState === 'checking') {
    apiNameHelper = '正在检查 API 名…';
  } else if (apiNameState === 'otherDraft') {
    apiNameHelper = '其他改动单也使用了该 API 名。';
  } else if (apiNameState === 'taken') {
    apiNameError = '该 API 名已被其他定义占用。';
  } else if (apiNameState === 'invalid') {
    apiNameError = '须以大写英文字母开头，仅含英文字母和数字（最长 64 字符）。';
  }

  const nameError =
    visibleIssues.find((issue) => issue.fieldName === 'name')?.reason ?? undefined;

  const listIssues = visibleIssues.filter((issue) =>
    step !== 'metadata' || (issue.fieldName !== 'name' && !(issue.fieldName === 'apiName' && apiNameError))
  );
  const alerts = (
    <>
      {savePhase === 'conflict' && conflict && (
        <div className={styles.conflictBox} role="alert" data-testid="reusable-conflict-panel">
          <p className={styles.conflictTitle}>检测到版本冲突</p>
          <p className={styles.conflictText}>{conflict.message}</p>
          <div className={styles.conflictActions}>
            <Button
              size="sm"
              kind="secondary"
              disabled={isSaving}
              onClick={acceptLatestConflict}
            >
              采用最新版本（放弃本次修改）
            </Button>
            <Button
              size="sm"
              kind="primary"
              disabled={isSaving || !conflict.latestRecord}
              onClick={() => {
                void rebaseAndResaveConflict();
              }}
            >
              基于最新修订重新保存
            </Button>
          </div>
        </div>
      )}

      {savePhase === 'uncertain' && (
        <div className={styles.uncertainBox} role="status" data-testid="reusable-uncertain-notice">
          <p className={styles.uncertainText}>
            {isEditingExisting
              ? '保存结果待确认，重试不会重复写入；期间修改会在确认后补存。'
              : '保存结果待确认，重试不会重复创建；期间修改会在确认后补存。'}
          </p>
        </div>
      )}

      {savePhase === 'error' && saveError && (
        <ErrorNotice
          message={saveError.detail || saveError.title}
          requestId={saveError.requestId ?? undefined}
        />
      )}

      {listIssues.length > 0 && (
        <div className={styles.issuesBox} role="alert" data-testid="reusable-field-issues">
          <p className={styles.issuesHeading}>请先修正以下内容</p>
          <ul className={styles.issuesList}>
            {listIssues.map((issue, idx) => (
              <li key={`${issue.pointer}-${idx}`}>
                <button
                  type="button"
                  className={styles.issueLink}
                  onClick={() => focusField(issue.fieldName)}
                >
                  {issue.label}：{issue.reason}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
  const metadata = (
    <div className={styles.editorWrap} data-testid="reusable-editor-form">
      {step === 'metadata' && alerts}
      <section className={styles.formSection}>
        <div className={styles.fieldStack}>
          <label htmlFor={nameInputId} className={styles.fieldLabel}>
            {kindLabel}名称
            <span className={styles.requiredMark} aria-hidden="true">
              *
            </span>
          </label>
          <div className={styles.titleInput}>
            <ReusableMark kind={form.kind} size={32} />
            <Input
              id={nameInputId}
              name="name"
              data-field="name"
              required
              aria-required="true"
              value={form.name}
              error={nameError}
              onChange={(event) => {
                const value = event.target.value;
                updateForm((prev) => {
                  if (apiNameTouchedRef.current || prev.stableId) {
                    return { ...prev, name: value };
                  }
                  const nextApiName = value.trim()
                    ? suggestApiName(value, { style: 'pascal', fallbackPrefix: fallbackApiPrefix })
                    : '';
                  return { ...prev, name: value, apiName: nextApiName };
                });
              }}
            />
          </div>
        </div>

        <Textarea
          name="description"
          data-field="description"
          label="说明（选填）"
          rows={2}
          value={form.description}
          onChange={(event) => {
            const value = event.target.value;
            updateForm((prev) => ({ ...prev, description: value }));
          }}
        />
      </section>
      {form.kind === 'valueType' && (
        <div data-field="baseType" className={styles.fieldStack}>
          <label htmlFor={valueTypeBaseTypeId} className={styles.fieldLabel}>
            基础类型
            <span className={styles.requiredMark} aria-hidden="true">
              *
            </span>
          </label>
          <Select
            id={valueTypeBaseTypeId}
            required
            disabled={form.isPublished}
            options={BASE_TYPE_OPTIONS}
            value={form.baseType}
            onValueChange={(next) => {
              if (!next) {
                return;
              }
              updateForm((prev) => ({
                ...prev,
                baseType: next,
                scaleText: next === 'decimal' ? prev.scaleText : '',
                pattern: next === 'string' ? prev.pattern : '',
                range: next === 'boolean' ? undefined : prev.range,
              }));
            }}
          />
          {form.isPublished && (
            <p className={styles.fieldHint}>已发布值类型的基础类型不可更改。</p>
          )}
        </div>
      )}
      <details ref={moreDetailsRef} className={styles.moreDetails}>
        <summary className={styles.moreSummary}>更多设置</summary>
        <div className={styles.moreBody}>
          <div className={styles.twoCol}>
            <Input
              name="apiName"
              data-field="apiName"
              label="API 名"
              monospace
              placeholder="自动生成，可修改"
              value={form.apiName}
              error={apiNameError}
              hint={!apiNameError ? apiNameHelper : undefined}
              onChange={(event) => {
                const value = event.target.value;
                apiNameTouchedRef.current = value.trim().length > 0;
                updateForm((prev) => ({ ...prev, apiName: value }));
              }}
            />
            <Input
              name="aliases"
              data-field="aliases"
              label="别名"
              placeholder="多个别名用逗号或顿号分隔"
              value={form.aliasesText}
              onChange={(event) => {
                const value = event.target.value;
                updateForm((prev) => ({ ...prev, aliasesText: value }));
              }}
            />
          </div>
          {form.kind === 'valueType' && (
            <Input
              name="namespace"
              data-field="namespace"
              label="取值命名空间"
              value={form.namespace}
              onChange={(event) => {
                const value = event.target.value;
                updateForm((prev) => ({ ...prev, namespace: value }));
              }}
            />
          )}
          <div data-field="labels">
            <LabelsEditor
              value={form.labels}
              onChange={(next) => updateForm((prev) => ({ ...prev, labels: next }))}
            />
          </div>
          <div className={styles.twoCol}>
            <div data-field="visibility">
              <Select
                label="可见性"
                options={VISIBILITY_OPTIONS}
                value={form.visibility}
                onValueChange={(next) => {
                  if (next) {
                    updateForm((prev) => ({ ...prev, visibility: next }));
                  }
                }}
              />
            </div>
            <div data-field="status">
              <Select
                label="状态"
                options={STATUS_OPTIONS}
                value={form.status}
                onValueChange={(next) => {
                  if (next) {
                    updateForm((prev) => ({ ...prev, status: next }));
                  }
                }}
              />
            </div>
          </div>
        </div>
      </details>
    </div>
  );
  const config = (
    <div className={styles.editorWrap}>
      {step === 'config' && alerts}
      {form.kind === 'valueType' && (
        <ConstraintsEditor
          baseType={form.baseType}
          oneOf={form.oneOf}
          range={form.range}
          pattern={form.pattern}
          showScale={form.baseType === 'decimal'}
          scale={form.scaleText}
          onScaleChange={(next) => updateForm((prev) => ({ ...prev, scaleText: next }))}
          onOneOfChange={(next) => updateForm((prev) => ({ ...prev, oneOf: next }))}
          onRangeChange={(next) => updateForm((prev) => ({ ...prev, range: next }))}
          onPatternChange={(next) => updateForm((prev) => ({ ...prev, pattern: next }))}
        />
      )}
      {form.kind === 'sharedProperty' && (
        <section className={styles.formSection}>
          <div className={styles.twoCol}>
            <div data-field="baseType" className={styles.fieldStack}>
              <label htmlFor={sharedPropBaseTypeId} className={styles.fieldLabel}>
                基础类型
                <span className={styles.requiredMark} aria-hidden="true">
                  *
                </span>
              </label>
              <Select
                id={sharedPropBaseTypeId}
                required
                disabled={form.isPublished}
                options={BASE_TYPE_OPTIONS}
                value={form.baseType}
                onValueChange={(next) => {
                  if (!next) {
                    return;
                  }
                  updateForm((prev) => ({
                    ...prev,
                    baseType: next,
                    valueType: null,
                  }));
                }}
              />
              {form.isPublished && (
                <p className={styles.fieldHint}>已发布共享属性的基础类型不可更改。</p>
              )}
            </div>
            <div data-field="valueType">
              <Select
                label="关联值类型（选填）"
                options={sharedPropValueTypeOptions}
                value={form.valueType ?? NONE_OPTION_VALUE}
                placeholder="不指定值类型"
                onValueChange={(next) => {
                  updateForm((prev) => ({
                    ...prev,
                    valueType: !next || next === NONE_OPTION_VALUE ? null : next,
                  }));
                }}
              />
              {valueTypeCatalog.hasMore && (
                <Button
                  size="sm"
                  kind="ghost"
                  disabled={valueTypeCatalog.loadingMore}
                  onClick={() => {
                    void valueTypeCatalog.loadMore();
                  }}
                >
                  {valueTypeCatalog.loadingMore ? '正在加载更多值类型…' : '加载更多值类型'}
                </Button>
              )}
            </div>
          </div>

          <details
            ref={sharedOptionsRef}
            className={styles.moreDetails}
            open={Boolean(form.unitFixed || form.role || form.displayFormat) || undefined}
          >
            <summary className={styles.moreSummary}>单位、语义角色与显示格式</summary>
            <div className={styles.moreBody}>
              <div className={styles.threeCol}>
                <Input
                  name="unitFixed"
                  data-field="unitFixed"
                  label="固定单位"
                  placeholder="输入固定单位"
                  value={form.unitFixed}
                  onChange={(event) => {
                    const value = event.target.value;
                    updateForm((prev) => ({ ...prev, unitFixed: value }));
                  }}
                />
                <div data-field="role">
                  <Select
                    label="语义角色"
                    options={ROLE_OPTIONS}
                    value={form.role || NONE_OPTION_VALUE}
                    onValueChange={(next) => {
                      updateForm((prev) => ({
                        ...prev,
                        role: !next || next === NONE_OPTION_VALUE ? '' : (next as PropertyRole),
                      }));
                    }}
                  />
                </div>
                <Input
                  name="displayFormat"
                  data-field="displayFormat"
                  label="显示格式"
                  placeholder="输入显示格式"
                  value={form.displayFormat}
                  onChange={(event) => {
                    const value = event.target.value;
                    updateForm((prev) => ({ ...prev, displayFormat: value }));
                  }}
                />
              </div>
            </div>
          </details>
        </section>
      )}
      {form.kind === 'interface' && (['custom', 'shared'] as const).map((mode) => (
        <section className={styles.propertyGroup} key={mode}>
          <div className={styles.sectionHeaderRow}>
            <h3 className={styles.sectionHeading}>
              {mode === 'custom' ? '接口属性' : '共享属性'}
            </h3>
            <Button
              size="sm"
              kind="secondary"
              icon={IconPlus}
              disabled={isSaving}
              data-testid={`interface-add-${mode}-prop`}
              onClick={() => addInterfaceProperty(mode)}
            >
              {mode === 'custom' ? '添加属性' : '引用共享属性'}
            </Button>
          </div>
          {form.properties.map((row, index) => row.mode === mode && (
            <InterfacePropertyRowEditor
              key={row.rowKey}
              row={row}
              index={index}
              siblingApiNames={form.properties
                .filter((other) => other.rowKey !== row.rowKey)
                .map((other) => other.apiName)}
              disabled={isSaving}
              focusTarget={focusTarget}
              sharedPropertyOptions={sharedPropertyOptions}
              sharedPropHasMore={sharedPropCatalog.hasMore}
              sharedPropLoadingMore={sharedPropCatalog.loadingMore}
              onLoadMoreSharedProps={() => {
                void sharedPropCatalog.loadMore();
              }}
              valueTypeOptions={buildValueTypeOptions(row.baseType, row.valueType)}
              valueTypeHasMore={valueTypeCatalog.hasMore}
              valueTypeLoadingMore={valueTypeCatalog.loadingMore}
              onLoadMoreValueTypes={() => {
                void valueTypeCatalog.loadMore();
              }}
              onSelectSharedProperty={(sharedId) => {
                const sharedApiName = sharedId ? sharedPropApiNameById.get(sharedId) : undefined;
                updateForm((prev) => ({
                  ...prev,
                  properties: prev.properties.map((item) => {
                    if (item.rowKey !== row.rowKey) {
                      return item;
                    }
                    // 仅在接口属性 API 名仍为空时按共享定义生成不冲突小驼峰默认值，不覆盖手填或已有值
                    const nextApiName =
                      !item.apiName.trim() && sharedApiName
                        ? suggestLocalPropertyApiNameFromShared(
                            sharedApiName,
                            prev.properties
                              .filter((other) => other.rowKey !== row.rowKey)
                              .map((other) => other.apiName),
                          )
                        : item.apiName;
                    return {
                      ...item,
                      sharedProperty: sharedId,
                      apiName: nextApiName,
                    };
                  }),
                }));
              }}
              onChange={(updater) => updateInterfaceProperty(row.rowKey, updater)}
              onRemove={() => removeInterfaceProperty(row.rowKey)}
            />
          ))}
        </section>
      ))}
    </div>
  );
  const review = (
    <div className={styles.editorWrap}>
      {step === 'confirm' && alerts}
      <div className={styles.detailTitleRow}>
        <ReusableMark kind={form.kind} size={28} />
        <strong>{form.name}</strong>
        {form.apiName && <code className={styles.apiCode}>{form.apiName}</code>}
      </div>
      <dl className={styles.kvGrid}>
        <dt>所属分组</dt>
        <dd className={styles.domainInline}>
          <GroupMark domain={domain ?? null} size={16} />
          {domainName}
        </dd>
        <dt>改动单</dt>
        <dd>{activeChange.change?.title ?? changeId}</dd>
        {form.description.trim() && <><dt>说明</dt><dd>{form.description}</dd></>}
        {form.kind !== 'interface' && (
          <><dt>基础类型</dt><dd>{REUSABLE_BASE_TYPE_LABELS[form.baseType]}</dd></>
        )}
        {form.kind === 'sharedProperty' && form.unitFixed && (
          <><dt>固定单位</dt><dd>{form.unitFixed}</dd></>
        )}
        {form.kind === 'sharedProperty' && form.role && (
          <><dt>语义角色</dt><dd>{REUSABLE_ROLE_LABELS[form.role]}</dd></>
        )}
        {form.kind === 'sharedProperty' && form.displayFormat && (
          <><dt>显示格式</dt><dd>{form.displayFormat}</dd></>
        )}
        {form.kind === 'sharedProperty' && form.valueType && (
          <>
            <dt>关联值类型</dt>
            <dd>{sharedPropValueTypeOptions.find((item) => item.value === form.valueType)?.label}</dd>
          </>
        )}
        {form.kind === 'valueType' && (
          <>
            <dt>值约束</dt>
            <dd>{formatConstraintsSummary(form, form.scaleText ? Number(form.scaleText) : undefined) || '无'}</dd>
            {form.pattern.trim() && (
              <><dt>正则表达式</dt><dd><code>{form.pattern}</code></dd></>
            )}
            {form.oneOf.length > 0 && (
              <>
                <dt>可选值</dt>
                <dd>
                  {form.oneOf.map(({ value, label }) =>
                    label ? `${label}（${value}）` : value
                  ).join('、')}
                </dd>
              </>
            )}
          </>
        )}
      </dl>
      {form.kind === 'interface' && form.properties.length > 0 && (
        <ul className={styles.ifaceDetailList}>
          {form.properties.map((row) => (
            <li key={row.rowKey} className={styles.ifaceDetailRow}>
              {row.mode === 'shared'
                ? sharedPropertyOptions.find((item) => item.value === row.sharedProperty)?.label
                : row.name}
              <span className={styles.ifaceDetailMeta}>
                {row.mode === 'shared' ? '共享属性' : REUSABLE_BASE_TYPE_LABELS[row.baseType]}
                {row.required ? ' · 必填' : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {step === 'confirm' && isEditingExisting && form.stableId && (
        <details className={styles.moreDetails} open>
          <summary className={styles.moreSummary}>改动影响范围</summary>
          <div className={styles.moreBody}>
            <DefinitionUsesSection
              definitionId={form.stableId}
              changeId={changeId}
              view="impact"
              allowNavigate={false}
              emptyMessage="当前可见范围内暂无受影响的定义。"
            />
          </div>
        </details>
      )}
    </div>
  );

  return (
    <StepDialog
      open
      size="lg"
      title={`${isEditingExisting ? '编辑' : '新建'}${kindLabel}`}
      steps={[
        { id: 'metadata', title: '基本信息', hideHeading: true, content: metadata },
        {
          id: 'config',
          title: form.kind === 'interface' ? '接口属性' : form.kind === 'valueType' ? '值约束' : '属性类型',
          hideHeading: form.kind === 'interface',
          content: config,
        },
        { id: 'confirm', title: '确认保存', content: review },
      ]}
      activeStepId={step}
      onStepChange={changeStep}
      onOpenChange={(open) => {
        if (!open && !isSaving) handleCancelClick();
      }}
      focusTarget={focusTarget}
      onFinish={handleConfirmClick}
      finishDisabled={isSaving || savePhase === 'conflict'}
      finishLabel={isSaving ? '正在保存…' : hasPendingUncertainPlan
        ? '重试确认' : isEditingExisting ? '保存修改' : '加入改动单'}
    />
  );
}

interface InterfacePropertyRowEditorProps {
  row: EditableInterfacePropertyRow;
  index: number;
  focusTarget: StepDialogFocusTarget | null;
  siblingApiNames: readonly string[];
  disabled: boolean;
  sharedPropertyOptions: readonly SelectOption<string>[];
  sharedPropHasMore: boolean;
  sharedPropLoadingMore: boolean;
  onLoadMoreSharedProps: () => void;
  valueTypeOptions: readonly SelectOption<string>[];
  valueTypeHasMore: boolean;
  valueTypeLoadingMore: boolean;
  onLoadMoreValueTypes: () => void;
  onSelectSharedProperty: (sharedId: string | null) => void;
  onChange: (updater: (row: EditableInterfacePropertyRow) => EditableInterfacePropertyRow) => void;
  onRemove: () => void;
}

function InterfacePropertyRowEditor({
  row,
  index,
  focusTarget,
  siblingApiNames,
  disabled,
  sharedPropertyOptions,
  sharedPropHasMore,
  sharedPropLoadingMore,
  onLoadMoreSharedProps,
  valueTypeOptions,
  valueTypeHasMore,
  valueTypeLoadingMore,
  onLoadMoreValueTypes,
  onSelectSharedProperty,
  onChange,
  onRemove,
}: InterfacePropertyRowEditorProps): ReactElement {
  const apiNameTouchedRef = useRef(Boolean(row.apiName.trim()));
  const sharedPropSelectId = useId();
  const customNameInputId = useId();
  const customBaseTypeSelectId = useId();
  const optionsRef = useRef<HTMLDetailsElement | null>(null);

  useEffect(() => {
    if (focusTarget?.fieldName.startsWith(`ifaceProp-${index}-`) &&
        /-(apiName|valueType|role)$/.test(focusTarget.fieldName) && optionsRef.current) {
      optionsRef.current.open = true;
    }
  }, [focusTarget, index]);

  return (
    <div className={styles.ifacePropCard} data-testid={`interface-prop-row-${index}`}>
      <div className={styles.ifacePropFields}>
        {row.mode === 'shared' ? (
          <div data-field={`ifaceProp-${index}-sharedProperty`} className={styles.fieldStack}>
            <label htmlFor={sharedPropSelectId} className={styles.fieldLabel}>
              共享属性
              <span className={styles.requiredMark} aria-hidden="true">
                *
              </span>
            </label>
            <Select
              id={sharedPropSelectId}
              required
              disabled={disabled}
              options={sharedPropertyOptions}
              value={row.sharedProperty}
              placeholder="选择共享属性"
              onValueChange={(next) => onSelectSharedProperty(next ?? null)}
            />
            {sharedPropHasMore && (
              <Button
                size="sm"
                kind="ghost"
                disabled={sharedPropLoadingMore}
                onClick={onLoadMoreSharedProps}
              >
                {sharedPropLoadingMore ? '加载中…' : '加载更多共享属性'}
              </Button>
            )}
          </div>
        ) : (
          <div className={styles.ifaceCustomGrid}>
            <div className={styles.fieldStack}>
              <label htmlFor={customNameInputId} className={styles.fieldLabel}>
                名称
                <span className={styles.requiredMark} aria-hidden="true">
                  *
                </span>
              </label>
              <Input
                id={customNameInputId}
                name={`ifaceProp-${index}-name`}
                data-field={`ifaceProp-${index}-name`}
                required
                aria-required="true"
                disabled={disabled}
                placeholder="属性业务名称"
                value={row.name}
                onChange={(event) => {
                  const value = event.target.value;
                  onChange((prev) => {
                    if (apiNameTouchedRef.current) {
                      return { ...prev, name: value };
                    }
                    const nextApiName = value.trim()
                      ? suggestApiName(value, {
                          style: 'camel',
                          fallbackPrefix: 'prop',
                          existingNames: siblingApiNames,
                        })
                      : '';
                    return { ...prev, name: value, apiName: nextApiName };
                  });
                }}
              />
            </div>
            <div data-field={`ifaceProp-${index}-baseType`} className={styles.fieldStack}>
              <label htmlFor={customBaseTypeSelectId} className={styles.fieldLabel}>
                基础类型
                <span className={styles.requiredMark} aria-hidden="true">
                  *
                </span>
              </label>
              <Select
                id={customBaseTypeSelectId}
                required
                disabled={disabled}
                options={BASE_TYPE_OPTIONS}
                value={row.baseType}
                onValueChange={(next) => {
                  if (!next) {
                    return;
                  }
                  onChange((prev) => ({ ...prev, baseType: next, valueType: null }));
                }}
              />
            </div>
          </div>
        )}
        <div className={styles.ifacePropActions}>
          <Switch
            label="必填"
            disabled={disabled}
            checked={row.required}
            onCheckedChange={(checked) => onChange((prev) => ({ ...prev, required: checked }))}
          />
          <Button
            size="sm"
            kind="ghost"
            icon={IconClose}
            aria-label={`移除属性 ${index + 1}`}
            disabled={disabled}
            onClick={onRemove}
          />
        </div>
      </div>
      <details ref={optionsRef} className={styles.propertyOptions}>
        <summary className={styles.moreSummary}>属性设置</summary>
        <div className={styles.twoCol}>
          <Select
            label="来源方式"
            disabled={disabled}
            options={INTERFACE_PROP_MODE_OPTIONS}
            value={row.mode}
            onValueChange={(next) => {
              if (!next) {
                return;
              }
              onChange((prev) => ({
                ...prev,
                mode: next,
                sharedProperty: next === 'shared' ? prev.sharedProperty : null,
              }));
            }}
          />
          <Input
            name={`ifaceProp-${index}-apiName`}
            data-field={`ifaceProp-${index}-apiName`}
            label="API 名"
            monospace
            disabled={disabled}
            placeholder="自动生成，可修改"
            value={row.apiName}
            onChange={(event) => {
              const value = event.target.value;
              apiNameTouchedRef.current = value.trim().length > 0;
              onChange((prev) => ({ ...prev, apiName: value }));
            }}
          />
          {row.mode === 'custom' && (
            <>
              <div data-field={`ifaceProp-${index}-valueType`}>
                <Select
                  label="值类型"
                  disabled={disabled}
                  options={valueTypeOptions}
                  value={row.valueType ?? NONE_OPTION_VALUE}
                  onValueChange={(next) =>
                    onChange((prev) => ({
                      ...prev,
                      valueType: !next || next === NONE_OPTION_VALUE ? null : next,
                    }))
                  }
                />
                {valueTypeHasMore && (
                  <Button
                    size="sm"
                    kind="ghost"
                    disabled={valueTypeLoadingMore}
                    onClick={onLoadMoreValueTypes}
                  >
                    {valueTypeLoadingMore ? '加载中…' : '加载更多值类型'}
                  </Button>
                )}
              </div>
              <div data-field={`ifaceProp-${index}-role`}>
                <Select
                  label="语义角色"
                  disabled={disabled}
                  options={ROLE_OPTIONS}
                  value={row.role || NONE_OPTION_VALUE}
                  onValueChange={(next) =>
                    onChange((prev) => ({
                      ...prev,
                      role: !next || next === NONE_OPTION_VALUE ? '' : (next as PropertyRole),
                    }))
                  }
                />
              </div>
            </>
          )}
        </div>
      </details>
    </div>
  );
}
