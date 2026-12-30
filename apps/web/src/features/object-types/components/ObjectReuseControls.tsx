// 对象类型复用能力子组件：属性共享绑定卡片、值类型/本地约束/引用单位/计划时间配对，以及接口实现显式确认弹窗。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { resolveDomainName } from '../../../shared/api/changes';
import type { InterfaceMapping, PropertyConstraints } from '../../../shared/api/definitions';
import {
  buildReusableDetailQueryKey,
  getReusableDefinition,
  type ReusableDetailRecord,
  type SharedPropertyDraft,
} from '../../../shared/api/reusable';
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../../../shared/api/requests';
import {
  applySharedPropertyToLocalFields,
  ConstraintsEditor,
  detachSharedPropertyFromLocalFields,
  evaluateInterfacePropertyMatch,
  extractConstraintsState,
  formatConstraintsSummary,
  getModelingReusableDocument,
  isInterfaceDraft,
  REUSABLE_BASE_TYPE_LABELS,
  REUSABLE_ROLE_LABELS,
  SharedPropertyPickerDialog,
  useModelingReusableCatalog,
  useSelectedReusableEntries,
} from '../../../shared/reusable';
import {
  Button,
  Dialog,
  ErrorNotice,
  IconPlus,
  Input,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import type { EditableProperty } from '../model/draftModel';
import styles from './ObjectReuseControls.module.css';

const UNSET_VALUE = '__unset__';
const UNIT_MODE_OPTIONS: SelectOption<'none' | 'fixed' | 'fromProperty'>[] = [
  { value: 'none', label: '不指定单位' },
  { value: 'fixed', label: '固定单位' },
  { value: 'fromProperty', label: '逐行取自本对象另一属性' },
];

function updateRawConstraints(
  prev: PropertyConstraints | undefined,
  patch: Partial<PropertyConstraints>,
): PropertyConstraints | undefined {
  const next: PropertyConstraints = { ...prev, ...patch };
  const hasOneOf = Boolean(next.oneOf && next.oneOf.length > 0);
  const hasRange = Boolean(
    next.range && (next.range.min !== undefined || next.range.max !== undefined),
  );
  const hasPattern = Boolean(next.pattern && next.pattern.length > 0);
  if (!hasOneOf && !hasRange && !hasPattern) {
    return undefined;
  }
  return {
    ...(hasOneOf ? { oneOf: next.oneOf } : {}),
    ...(hasRange ? { range: next.range } : {}),
    ...(hasPattern ? { pattern: next.pattern } : {}),
  };
}

export interface PropertySharedBindingCardProps {
  property: EditableProperty;
  changeId: string | null;
  typeLocked: boolean;
  disabled: boolean;
  onChange: (updater: (prev: EditableProperty) => EditableProperty) => void;
}

/** 渲染属性抽屉顶部的共享属性绑定与解除控制。 */
export function PropertySharedBindingCard({
  property,
  changeId,
  typeLocked,
  disabled,
  onChange,
}: PropertySharedBindingCardProps): ReactElement | null {
  const [pickerOpen, setPickerOpen] = useState(false);

  const catalog = useModelingReusableCatalog({
    kind: 'sharedProperty',
    changeId,
    enabled: Boolean(property.sharedProperty),
  });

  const offPageShared = useSelectedReusableEntries({
    ids: property.sharedProperty ? [property.sharedProperty] : [],
    catalogItems: catalog.items,
    changeId,
    enabled: Boolean(property.sharedProperty),
  });

  const boundName = useMemo(() => {
    if (!property.sharedProperty) {
      return null;
    }
    const fromCatalog = catalog.items.find((item) => item.id === property.sharedProperty);
    if (fromCatalog?.name) {
      return fromCatalog.name;
    }
    const fromOffPage = offPageShared.entries.get(property.sharedProperty);
    if (fromOffPage?.name) {
      return fromOffPage.name;
    }
    return property.name || '共享属性';
  }, [catalog.items, offPageShared.entries, property.sharedProperty, property.name]);

  const requiredBaseType = typeLocked && property.baseType ? property.baseType : null;

  function handleSelectShared(sharedId: string, shared: SharedPropertyDraft): void {
    onChange((prev) => applySharedPropertyToLocalFields(prev, sharedId, shared));
  }

  if (!property.sharedProperty && disabled) {
    return null;
  }

  return (
    <>
      {property.sharedProperty ? (
        <div className={styles.sharedCard} data-testid="property-shared-binding-card">
          <div className={styles.sharedHeader}>
            <div className={styles.sharedTitleRow}>
              <span className={styles.sharedBadge}>共享属性</span>
              <span className={styles.sharedName}>{boundName}</span>
            </div>
            {!disabled && (
              <div className={styles.sharedActions}>
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="property-change-shared-btn"
                  onClick={() => setPickerOpen(true)}
                >
                  更换
                </Button>
                <Button
                  size="sm"
                  kind="ghost"
                  data-testid="property-detach-shared-btn"
                  onClick={() => onChange((prev) => detachSharedPropertyFromLocalFields(prev))}
                >
                  解除共享
                </Button>
              </div>
            )}
          </div>
          {!disabled && <p className={styles.fieldNote}>解除后保留当前设置</p>}
        </div>
      ) : (
        <div className={styles.sharedActions} data-testid="property-shared-binding-card">
          <Button
            size="sm"
            kind="secondary"
            data-testid="property-bind-shared-btn"
            onClick={() => setPickerOpen(true)}
          >
            绑定共享属性
          </Button>
        </div>
      )}

      <SharedPropertyPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        changeId={changeId}
        requiredBaseType={requiredBaseType}
        currentSharedPropertyId={property.sharedProperty ?? null}
        title={property.sharedProperty ? '更换共享属性' : '选择要绑定的共享属性'}
        onSelect={handleSelectShared}
      />
    </>
  );
}

export interface PropertyValueAndUnitControlsProps {
  property: EditableProperty;
  allProperties: readonly EditableProperty[];
  changeId: string | null;
  disabled: boolean;
  onChange: (updater: (prev: EditableProperty) => EditableProperty) => void;
}

/** 渲染属性的值类型选择、本地约束、固定/取自属性单位以及实际时间的计划时间配对。 */
export function PropertyValueAndUnitControls({
  property,
  allProperties,
  changeId,
  disabled,
  onChange,
}: PropertyValueAndUnitControlsProps): ReactElement {
  const session = useAuthenticatedSession();
  const isSharedLocked = Boolean(property.sharedProperty);

  const valueTypeCatalog = useModelingReusableCatalog({
    kind: 'valueType',
    changeId,
    enabled: Boolean(property.baseType || property.valueType),
  });

  const offPageValueType = useSelectedReusableEntries({
    ids: property.valueType ? [property.valueType] : [],
    catalogItems: valueTypeCatalog.items,
    changeId,
    enabled: Boolean(property.valueType),
  });

  const valueTypeOptions = useMemo<SelectOption<string>[]>(() => {
    const matched = valueTypeCatalog.items.filter(
      (item) => !property.baseType || !item.baseType || item.baseType === property.baseType,
    );
    const options: SelectOption<string>[] = [
      { value: UNSET_VALUE, label: '暂不指定' },
      ...matched.map((item) => ({
        value: item.id,
        label: item.name,
        description: [resolveDomainName(session.domains, item.domainId), item.apiName]
          .filter(Boolean)
          .join(' · '),
      })),
    ];
    if (property.valueType && !options.some((opt) => opt.value === property.valueType)) {
      const resolved = offPageValueType.entries.get(property.valueType);
      options.splice(1, 0, {
        value: property.valueType,
        label:
          resolved?.name ||
          (offPageValueType.isLoadingAny ? '已选值类型（加载中…）' : '已选值类型'),
        description: resolved
          ? [resolveDomainName(session.domains, resolved.domainId), resolved.apiName]
              .filter(Boolean)
              .join(' · ')
          : undefined,
      });
    }
    return options;
  }, [
    valueTypeCatalog.items,
    property.baseType,
    property.valueType,
    offPageValueType.entries,
    offPageValueType.isLoadingAny,
    session.domains,
  ]);

  const savedOtherProps = useMemo(
    () =>
      allProperties.filter(
        (other) => other.rowKey !== property.rowKey && Boolean(other.stableId),
      ),
    [allProperties, property.rowKey],
  );

  const unitPropOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: UNSET_VALUE, label: '选择表示单位的属性' },
      ...savedOtherProps.map((other) => ({
        value: other.stableId as string,
        label: other.name.trim() || other.apiName.trim() || '未命名属性',
        description: [
          other.apiName.trim() || null,
          other.baseType ? REUSABLE_BASE_TYPE_LABELS[other.baseType] : null,
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    ],
    [savedOtherProps],
  );

  const plannedTimeOptions = useMemo<SelectOption<string>[]>(() => {
    const sorted = [...savedOtherProps].sort((a, b) => {
      const aScore = a.role === 'plannedTime' ? 0 : 1;
      const bScore = b.role === 'plannedTime' ? 0 : 1;
      return aScore - bScore;
    });
    return [
      { value: UNSET_VALUE, label: '暂不配对' },
      ...sorted.map((other) => ({
        value: other.stableId as string,
        label: other.name.trim() || other.apiName.trim() || '未命名属性',
        description: [
          other.role === 'plannedTime' ? '计划时间' : null,
          other.apiName.trim() || null,
        ]
          .filter(Boolean)
          .join(' · '),
      })),
    ];
  }, [savedOtherProps]);

  const [selectedUnitMode, setSelectedUnitMode] = useState<'none' | 'fixed' | 'fromProperty'>(() =>
    property.unitFixed.trim()
      ? 'fixed'
      : property.unitFromProperty
        ? 'fromProperty'
        : 'none',
  );

  // 当绑定或切换共享属性、或外部更新同步单位值时，刷新单位模式显示
  useEffect(() => {
    if (isSharedLocked) {
      setSelectedUnitMode(property.unitFixed.trim() ? 'fixed' : 'none');
    } else if (property.unitFixed.trim()) {
      setSelectedUnitMode('fixed');
    } else if (property.unitFromProperty) {
      setSelectedUnitMode('fromProperty');
    }
  }, [isSharedLocked, property.unitFixed, property.unitFromProperty]);

  const unitMode: 'none' | 'fixed' | 'fromProperty' = isSharedLocked
    ? property.unitFixed.trim()
      ? 'fixed'
      : 'none'
    : selectedUnitMode;

  const constraintsState = extractConstraintsState(property.constraints);
  const constraintsSummary = formatConstraintsSummary(property.constraints);

  return (
    <div className={styles.subStack}>
      <div data-field="valueType" className={styles.unitRow}>
        <Select
          label="值类型"
          disabled={disabled || isSharedLocked || !property.baseType}
          options={valueTypeOptions}
          value={property.valueType ?? UNSET_VALUE}
          placeholder={property.baseType ? '暂不指定' : '请先设置数据类型'}
          onValueChange={(nextValue) => {
            onChange((prev) => ({
              ...prev,
              valueType: !nextValue || nextValue === UNSET_VALUE ? undefined : nextValue,
            }));
          }}
        />
        {!isSharedLocked && valueTypeCatalog.hasMore && (
          <div>
            <Button
              size="sm"
              kind="ghost"
              disabled={valueTypeCatalog.loadingMore}
              onClick={() => {
                void valueTypeCatalog.loadMore();
              }}
            >
              {valueTypeCatalog.loadingMore ? '加载中…' : '加载更多值类型'}
            </Button>
          </div>
        )}
      </div>

      <details className={styles.constraintsDetails} data-field="constraints">
        <summary className={styles.constraintsSummary}>
          <span>本地取值约束</span>
          <span className={styles.constraintsSummaryMeta}>
            {constraintsSummary || '可选值、范围与正则'}
          </span>
        </summary>
        <div className={styles.constraintsBody}>
          <ConstraintsEditor
            baseType={property.baseType}
            oneOf={constraintsState.oneOf}
            range={constraintsState.range}
            pattern={constraintsState.pattern}
            disabled={disabled}
            inheritedHint={
              property.valueType
                ? '本地约束仅可在已选值类型范围内收窄，不可与值类型同时设正则。'
                : null
            }
            onOneOfChange={(nextOneOf) => {
              onChange((prev) => ({
                ...prev,
                constraints: updateRawConstraints(prev.constraints, { oneOf: nextOneOf }),
              }));
            }}
            onRangeChange={(nextRange) => {
              onChange((prev) => ({
                ...prev,
                constraints: updateRawConstraints(prev.constraints, { range: nextRange }),
              }));
            }}
            onPatternChange={(nextPattern) => {
              onChange((prev) => ({
                ...prev,
                constraints: updateRawConstraints(prev.constraints, {
                  pattern: nextPattern || undefined,
                }),
              }));
            }}
          />
        </div>
      </details>

      <div data-field="unit" className={styles.unitRow}>
        <Select
          label="计量单位"
          disabled={disabled || isSharedLocked}
          options={UNIT_MODE_OPTIONS}
          value={unitMode}
          onValueChange={(nextMode) => {
            if (!nextMode || nextMode === 'none') {
              setSelectedUnitMode('none');
              onChange((prev) => ({ ...prev, unitFixed: '', unitFromProperty: undefined }));
            } else if (nextMode === 'fixed') {
              setSelectedUnitMode('fixed');
              onChange((prev) => ({ ...prev, unitFromProperty: undefined }));
            } else {
              setSelectedUnitMode('fromProperty');
              onChange((prev) => ({ ...prev, unitFixed: '' }));
            }
          }}
        />

        {unitMode === 'fixed' && (
          <div className={styles.clearableRow}>
            <Input
              name="unit"
              label="固定单位"
              disabled={disabled || isSharedLocked}
              placeholder="输入固定单位"
              value={property.unitFixed}
              onChange={(event) => {
                const value = event.target.value;
                onChange((prev) => ({ ...prev, unitFixed: value, unitFromProperty: undefined }));
              }}
            />
            {property.unitFixed && !disabled && !isSharedLocked && (
              <Button
                size="sm"
                kind="ghost"
                onClick={() => onChange((prev) => ({ ...prev, unitFixed: '' }))}
              >
                清除
              </Button>
            )}
          </div>
        )}

        {unitMode === 'fromProperty' && !isSharedLocked && (
          <>
            <Select
              label="单位来源属性"
              disabled={disabled || savedOtherProps.length === 0}
              options={unitPropOptions}
              value={property.unitFromProperty ?? UNSET_VALUE}
              placeholder={
                savedOtherProps.length === 0
                  ? '暂无已保存的本对象属性'
                  : '选择记录单位的本对象属性'
              }
              onValueChange={(nextPropId) => {
                onChange((prev) => ({
                  ...prev,
                  unitFixed: '',
                  unitFromProperty:
                    !nextPropId || nextPropId === UNSET_VALUE ? undefined : nextPropId,
                }));
              }}
            />
            {savedOtherProps.length === 0 && (
              <p className={styles.fieldNote}>请先添加并保存记录单位的属性。</p>
            )}
          </>
        )}
      </div>

      {property.role === 'actualTime' && (
        <div data-field="plannedTimeOf" className={styles.unitRow}>
          <Select
            label="对应计划时间属性"
            disabled={disabled || savedOtherProps.length === 0}
            options={plannedTimeOptions}
            value={property.plannedTimeOf ?? UNSET_VALUE}
            placeholder="选择对应的计划时间属性"
            onValueChange={(nextPropId) => {
              onChange((prev) => ({
                ...prev,
                plannedTimeOf:
                  !nextPropId || nextPropId === UNSET_VALUE ? undefined : nextPropId,
              }));
            }}
          />
        </div>
      )}
    </div>
  );
}

export interface ObjectInterfacesSectionProps {
  implementsList: readonly InterfaceMapping[];
  properties: readonly EditableProperty[];
  changeId: string | null;
  disabled: boolean;
  onChangeImplements: (next: InterfaceMapping[]) => void;
}

/** 渲染对象草稿内的“实现接口”区块与局部显式确认弹窗，未完成对应前绝不打断对象其他编辑。 */
export function ObjectInterfacesSection({
  implementsList,
  properties,
  changeId,
  disabled,
  onChangeImplements,
}: ObjectInterfacesSectionProps): ReactElement {
  const [dialogTarget, setDialogTarget] = useState<{
    mode: 'add' | 'edit';
    existing: InterfaceMapping | null;
  } | null>(null);

  const interfaceCatalog = useModelingReusableCatalog({
    kind: 'interface',
    changeId,
    enabled: implementsList.length > 0 || dialogTarget !== null,
  });

  const implementedIds = useMemo(
    () => implementsList.map((entry) => entry.interface),
    [implementsList],
  );
  const offPageInterfaces = useSelectedReusableEntries({
    ids: implementedIds,
    catalogItems: interfaceCatalog.items,
    changeId,
    enabled: implementsList.length > 0,
  });

  const interfaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of interfaceCatalog.items) {
      map.set(item.id, item.name);
    }
    for (const entry of offPageInterfaces.entries.values()) {
      if (entry.name && !map.has(entry.id)) {
        map.set(entry.id, entry.name);
      }
    }
    return map;
  }, [interfaceCatalog.items, offPageInterfaces.entries]);

  const propNameByStableId = useMemo(() => {
    const map = new Map<string, string>();
    for (const prop of properties) {
      if (prop.stableId) {
        map.set(prop.stableId, prop.name.trim() || prop.apiName.trim() || '未命名属性');
      }
    }
    return map;
  }, [properties]);

  function handleConfirmMapping(mapping: InterfaceMapping): void {
    const exists = implementsList.some((item) => item.interface === mapping.interface);
    const next = exists
      ? implementsList.map((item) => (item.interface === mapping.interface ? mapping : item))
      : [...implementsList, mapping];
    onChangeImplements(next);
    setDialogTarget(null);
  }

  function handleRemoveInterface(interfaceId: string): void {
    onChangeImplements(implementsList.filter((item) => item.interface !== interfaceId));
  }

  return (
    <section
      className={styles.ifaceSection}
      aria-label="实现接口"
      data-field="implements"
      data-testid="object-implements-section"
    >
      <div className={styles.ifaceHeader}>
        <h3 className={styles.ifaceTitle}>实现接口（{implementsList.length}）</h3>
        {!disabled && (
          <Button
            size="sm"
            kind="secondary"
            icon={IconPlus}
            data-testid="object-add-interface-btn"
            onClick={() => setDialogTarget({ mode: 'add', existing: null })}
          >
            声明实现接口
          </Button>
        )}
      </div>

      {implementsList.length === 0 ? (
        <p className={styles.fieldNote}>暂未声明实现接口</p>
      ) : (
        <ul className={styles.ifaceList}>
          {implementsList.map((entry) => {
            const ifaceName = interfaceNameById.get(entry.interface) ?? '接口定义';
            const mappedSummary = entry.properties
              .map((p) => propNameByStableId.get(p.property) ?? '已映射属性')
              .join('、');
            return (
              <li key={entry.interface} className={styles.ifaceCard}>
                <div className={styles.ifaceInfo}>
                  <span className={styles.ifaceName}>{ifaceName}</span>
                  <span className={styles.ifaceMeta}>
                    已对应 {entry.properties.length} 项属性
                    {mappedSummary ? `：${mappedSummary}` : ''}
                  </span>
                </div>
                {!disabled && (
                  <div className={styles.ifaceCardActions}>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => setDialogTarget({ mode: 'edit', existing: entry })}
                    >
                      调整对应
                    </Button>
                    <Button
                      size="sm"
                      kind="ghost"
                      onClick={() => handleRemoveInterface(entry.interface)}
                    >
                      移除
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {dialogTarget && (
        <InterfaceImplementDialog
          open
          mode={dialogTarget.mode}
          existing={dialogTarget.existing}
          alreadyImplementedIds={implementsList.map((item) => item.interface)}
          properties={properties}
          changeId={changeId}
          onOpenChange={(open) => {
            if (!open) {
              setDialogTarget(null);
            }
          }}
          onConfirm={handleConfirmMapping}
        />
      )}
    </section>
  );
}

interface InterfaceImplementDialogProps {
  open: boolean;
  mode: 'add' | 'edit';
  existing: InterfaceMapping | null;
  alreadyImplementedIds: readonly string[];
  properties: readonly EditableProperty[];
  changeId: string | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (mapping: InterfaceMapping) => void;
}

function InterfaceImplementDialog({
  open,
  mode,
  existing,
  alreadyImplementedIds,
  properties,
  changeId,
  onOpenChange,
  onConfirm,
}: InterfaceImplementDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const [selectedInterfaceId, setSelectedInterfaceId] = useState<string | null>(
    existing?.interface ?? null,
  );
  const [mappingByIfacePropId, setMappingByIfacePropId] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const pair of existing?.properties ?? []) {
      initial[pair.interfaceProperty] = pair.property;
    }
    return initial;
  });

  const interfaceCatalog = useModelingReusableCatalog({
    kind: 'interface',
    changeId,
    enabled: open,
  });

  const offPageSelectedInterface = useSelectedReusableEntries({
    ids: selectedInterfaceId ? [selectedInterfaceId] : [],
    catalogItems: interfaceCatalog.items,
    changeId,
    enabled: open && Boolean(selectedInterfaceId),
  });

  const interfaceOptions = useMemo<SelectOption<string>[]>(() => {
    const excluded = new Set(
      mode === 'add' ? alreadyImplementedIds : [],
    );
    const options: SelectOption<string>[] = interfaceCatalog.items
      .filter((item) => !excluded.has(item.id))
      .map((item) => ({
        value: item.id,
        label: item.name,
        description: [resolveDomainName(session.domains, item.domainId), item.apiName]
          .filter(Boolean)
          .join(' · '),
      }));
    if (selectedInterfaceId && !options.some((opt) => opt.value === selectedInterfaceId)) {
      const resolved = offPageSelectedInterface.entries.get(selectedInterfaceId);
      options.unshift({
        value: selectedInterfaceId,
        label:
          resolved?.name ||
          (offPageSelectedInterface.isLoadingAny ? '已选接口（加载中…）' : '已选接口'),
        description: resolved
          ? [resolveDomainName(session.domains, resolved.domainId), resolved.apiName]
              .filter(Boolean)
              .join(' · ')
          : undefined,
      });
    }
    return options;
  }, [
    interfaceCatalog.items,
    alreadyImplementedIds,
    mode,
    selectedInterfaceId,
    offPageSelectedInterface.entries,
    offPageSelectedInterface.isLoadingAny,
    session.domains,
  ]);

  const detailQuery = useQuery<ReusableDetailRecord>({
    queryKey: selectedInterfaceId
      ? buildReusableDetailQueryKey(workspace.queryScope, selectedInterfaceId, changeId, {
          domainScope: '__all__',
        })
      : (['reusable:iface-picker:idle'] as const),
    enabled: Boolean(open && selectedInterfaceId),
    staleTime: 10_000,
    queryFn: ({ signal }) => {
      if (!selectedInterfaceId) {
        return Promise.reject(new Error('未选择接口。'));
      }
      return getReusableDefinition(requestClient, selectedInterfaceId, {
        change: changeId,
        signal,
      });
    },
  });

  // 切换目标接口时清空前一个接口的临时对应关系
  useEffect(() => {
    if (mode === 'add') {
      setMappingByIfacePropId({});
    }
  }, [selectedInterfaceId, mode]);

  const ifaceDoc = useMemo(() => {
    const doc = getModelingReusableDocument(detailQuery.data?.data);
    return doc && isInterfaceDraft(doc) ? doc : null;
  }, [detailQuery.data]);

  const detailError = useMemo(() => {
    if (!detailQuery.error || isAbortOrStaleError(detailQuery.error)) {
      return null;
    }
    return detailQuery.error instanceof ApiProblemError
      ? detailQuery.error.problem
      : parseProblem(null);
  }, [detailQuery.error]);

  const missingRequiredCount = useMemo(() => {
    if (!ifaceDoc) {
      return 0;
    }
    let missing = 0;
    for (const ifaceProp of ifaceDoc.properties) {
      if (!ifaceProp.required || !ifaceProp.stableId) {
        continue;
      }
      const chosenLocalId = mappingByIfacePropId[ifaceProp.stableId];
      if (!chosenLocalId) {
        missing += 1;
        continue;
      }
      const localProp = properties.find((p) => p.stableId === chosenLocalId);
      if (!localProp || !evaluateInterfacePropertyMatch(ifaceProp, localProp).compatible) {
        missing += 1;
      }
    }
    return missing;
  }, [ifaceDoc, mappingByIfacePropId, properties]);

  const canConfirm = Boolean(selectedInterfaceId && ifaceDoc && missingRequiredCount === 0);

  function handleConfirm(): void {
    if (!selectedInterfaceId || !ifaceDoc) {
      return;
    }
    const pairs: InterfaceMapping['properties'] = [];
    for (const ifaceProp of ifaceDoc.properties) {
      if (!ifaceProp.stableId) {
        continue;
      }
      const localPropId = mappingByIfacePropId[ifaceProp.stableId];
      if (localPropId) {
        pairs.push({
          interfaceProperty: ifaceProp.stableId,
          property: localPropId,
        });
      }
    }
    onConfirm({
      interface: selectedInterfaceId,
      properties: pairs,
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={mode === 'edit' ? '调整接口属性对应' : '声明实现接口'}
      description="将本对象已保存的属性与接口要求逐项对应。"
      size="lg"
      closeLabel="关闭接口对应弹窗"
      footer={
        <div className={styles.dialogFooter}>
          {ifaceDoc && missingRequiredCount > 0 ? (
            <span className={styles.dialogFooterWarn}>
              还有 {missingRequiredCount} 项必填接口属性未匹配兼容的已保存属性。
            </span>
          ) : (
            <span />
          )}
          <div className={styles.dialogFooterBtns}>
            <Button size="sm" kind="secondary" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              size="sm"
              kind="primary"
              disabled={!canConfirm}
              data-testid="interface-implement-confirm-btn"
              onClick={handleConfirm}
            >
              确认实现
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.dialogBody}>
        <Select
          label="目标接口"
          required
          disabled={mode === 'edit'}
          options={interfaceOptions}
          value={selectedInterfaceId}
          placeholder="选择要实现的接口"
          onValueChange={(next) => setSelectedInterfaceId(next ?? null)}
        />

        {interfaceCatalog.hasMore && mode === 'add' && (
          <div>
            <Button
              size="sm"
              kind="ghost"
              disabled={interfaceCatalog.loadingMore}
              onClick={() => {
                void interfaceCatalog.loadMore();
              }}
            >
              {interfaceCatalog.loadingMore ? '加载中…' : '加载更多接口'}
            </Button>
          </div>
        )}

        {detailError ? (
          <ErrorNotice
            message={detailError.detail || detailError.title}
            requestId={detailError.requestId ?? undefined}
          />
        ) : selectedInterfaceId && detailQuery.isPending ? (
          <p className={styles.fieldNote} role="status">
            正在读取接口属性要求…
          </p>
        ) : ifaceDoc ? (
          ifaceDoc.properties.length === 0 ? (
            <p className={styles.fieldNote}>该接口无属性要求。</p>
          ) : (
            <div className={styles.mappingList}>
              {ifaceDoc.properties.map((ifaceProp, idx) => {
                const ifacePropId = ifaceProp.stableId ?? `idx-${idx}`;
                const selectedLocalId = mappingByIfacePropId[ifacePropId] ?? UNSET_VALUE;
                const reqSummary = [
                  ifaceProp.baseType ? `类型：${REUSABLE_BASE_TYPE_LABELS[ifaceProp.baseType]}` : null,
                  ifaceProp.sharedProperty ? '要求绑定同一共享属性' : null,
                  ifaceProp.valueType ? '要求值类型一致' : null,
                  ifaceProp.role ? `角色：${REUSABLE_ROLE_LABELS[ifaceProp.role]}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ');

                const localOptions: SelectOption<string>[] = [
                  { value: UNSET_VALUE, label: ifaceProp.required ? '请选择兼容属性' : '暂不对应' },
                  ...properties.map((localProp) => {
                    const check = evaluateInterfacePropertyMatch(ifaceProp, localProp);
                    const valueKey = localProp.stableId ?? `unsaved:${localProp.rowKey}`;
                    const label =
                      localProp.name.trim() || localProp.apiName.trim() || '未命名属性';
                    const baseDesc = [
                      localProp.apiName.trim() || null,
                      localProp.baseType ? REUSABLE_BASE_TYPE_LABELS[localProp.baseType] : null,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return {
                      value: valueKey,
                      label,
                      description: check.compatible
                        ? baseDesc || undefined
                        : [baseDesc || null, check.reason].filter(Boolean).join(' · '),
                      disabled: !check.compatible,
                    };
                  }),
                ];

                return (
                  <div key={ifacePropId} className={styles.mappingRow}>
                    <div className={styles.mappingRowHead}>
                      <span className={styles.mappingPropName}>
                        {ifaceProp.name || ifaceProp.apiName || `属性 #${idx + 1}`}
                      </span>
                      <span className={ifaceProp.required ? styles.reqChip : styles.optChip}>
                        {ifaceProp.required ? '必填' : '可选'}
                      </span>
                    </div>
                    {reqSummary && <span className={styles.mappingReqs}>{reqSummary}</span>}
                    <Select
                      aria-label={`对应接口属性 ${ifaceProp.name || idx + 1}`}
                      size="sm"
                      options={localOptions}
                      value={selectedLocalId}
                      disabled={!ifaceProp.stableId}
                      onValueChange={(next) => {
                        if (!ifaceProp.stableId) {
                          return;
                        }
                        const idKey = ifaceProp.stableId;
                        setMappingByIfacePropId((prev) => {
                          const updated = { ...prev };
                          if (!next || next === UNSET_VALUE || next.startsWith('unsaved:')) {
                            delete updated[idKey];
                          } else {
                            updated[idKey] = next;
                          }
                          return updated;
                        });
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )
        ) : null}
      </div>
    </Dialog>
  );
}
