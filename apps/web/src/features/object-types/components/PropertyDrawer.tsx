// 属性编辑与查看抽屉内容：通过工作台 InspectorDrawer 挂载，按前端永久 rowKey 稳定复用，不因首次落库分配 stableId 丢焦点。
import { type ReactElement, useEffect, useRef, useState } from 'react';
import type {
  DefinitionStatus,
  PropertyDraft,
  TableSource,
} from '../../../shared/api/definitions';
import { Button } from '../../../shared/ui/Button';
import { IconChevronDown, IconChevronRight } from '../../../shared/ui/icons';
import { Input, Textarea } from '../../../shared/ui/Input';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { Switch } from '../../../shared/ui/Switch';
import { formatConstraintsSummary, suggestApiName } from '../../../shared/reusable';
import {
  type AnchoredFinding,
  canChangeObjectPrimaryKey,
  canDeletePropertyInDraft,
  DEFINITION_STATUS_LABELS,
  DEFINITION_VISIBILITY_LABELS,
  type EditableProperty,
  getPlantPropertyEligibility,
  getPrimaryKeyEligibility,
  getTitleEligibility,
  LOW_FREQUENCY_PROPERTY_FIELDS,
  PROPERTY_BASE_TYPE_LABELS,
  PROPERTY_ROLE_LABELS,
  type PropertyBaseType,
  type PropertyRole,
  resolveTableLabelInSource,
  validatePropertyApiName,
  publicationFindings,
} from '../model/draftModel';
import {
  PropertySharedBindingCard,
  PropertyValueAndUnitControls,
} from './ObjectReuseControls';
import { DeprecationNotice } from './DeprecationNotice';
import styles from './PropertyDrawer.module.css';

const UNSET_VALUE = '__unset__';

const BASE_TYPE_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '暂不指定' },
  { value: 'string', label: PROPERTY_BASE_TYPE_LABELS.string },
  { value: 'integer', label: PROPERTY_BASE_TYPE_LABELS.integer },
  { value: 'decimal', label: PROPERTY_BASE_TYPE_LABELS.decimal },
  { value: 'boolean', label: PROPERTY_BASE_TYPE_LABELS.boolean },
  { value: 'date', label: PROPERTY_BASE_TYPE_LABELS.date },
  { value: 'timestamp', label: PROPERTY_BASE_TYPE_LABELS.timestamp },
];

const SOURCE_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '暂未指定' },
  { value: 'action', label: '由行动填写' },
];

const ROLE_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '暂不指定' },
  { value: 'code', label: PROPERTY_ROLE_LABELS.code },
  { value: 'name', label: PROPERTY_ROLE_LABELS.name },
  { value: 'status', label: PROPERTY_ROLE_LABELS.status },
  { value: 'plannedTime', label: PROPERTY_ROLE_LABELS.plannedTime },
  { value: 'actualTime', label: PROPERTY_ROLE_LABELS.actualTime },
  { value: 'deadline', label: PROPERTY_ROLE_LABELS.deadline },
  { value: 'quantity', label: PROPERTY_ROLE_LABELS.quantity },
  { value: 'amount', label: PROPERTY_ROLE_LABELS.amount },
];

const VISIBILITY_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '暂不指定' },
  { value: 'prominent', label: DEFINITION_VISIBILITY_LABELS.prominent },
  { value: 'normal', label: DEFINITION_VISIBILITY_LABELS.normal },
  { value: 'hidden', label: DEFINITION_VISIBILITY_LABELS.hidden },
];

const TRI_STATE_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '跟随默认' },
  { value: 'true', label: '开启' },
  { value: 'false', label: '关闭' },
];

function booleanToSelectValue(value: boolean | undefined): string {
  if (value === true) {
    return 'true';
  }
  if (value === false) {
    return 'false';
  }
  return UNSET_VALUE;
}

function selectValueToBoolean(value: string | null): boolean | undefined {
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  return undefined;
}

export interface EditablePropertyDrawerProps {
  property: EditableProperty;
  allProperties: readonly EditableProperty[];
  changeId?: string | null;
  objectSourceKind?: '' | 'action' | 'table';
  objectStatus?: DefinitionStatus;
  objectIsPublished?: boolean;
  tableSource?: TableSource | null;
  isPrimaryKey: boolean;
  isTitle: boolean;
  isPlantProperty: boolean;
  showPlantOption: boolean;
  disabled?: boolean;
  findings: readonly AnchoredFinding[];
  /** 当外部从待完善清单跳到低频字段时自动展开更多设置。 */
  requestedField?: string | null;
  onChange: (updater: (prev: EditableProperty) => EditableProperty) => void;
  onTogglePrimaryKey: (next: boolean) => void;
  onToggleTitle: (next: boolean) => void;
  onTogglePlantProperty: (next: boolean) => void;
  onOpenMappingWizard?: () => void;
  mappingBusy?: boolean;
  /** 该属性是否存在于当前已发布版本中（决定是否开放停用、恢复与已发布移除）。 */
  isPropertyPublished?: boolean;
  onSelectPropertyByStableId?: (stableId: string) => void;
  onOpenDeprecateProperty?: (mode: 'deprecate' | 'edit') => void;
  onOpenRestoreProperty?: () => void;
  onOpenRemovePublishedProperty?: () => void;
  onDelete?: () => void;
}

/** 渲染可编辑的属性抽屉内容：常用字段直接呈现，未输入时不显示无关报错，低频设置就近折叠展开。 */
export function EditablePropertyDrawer({
  property,
  allProperties,
  changeId = null,
  objectSourceKind = '',
  objectStatus = 'trial',
  objectIsPublished = false,
  tableSource = null,
  isPrimaryKey,
  isTitle,
  isPlantProperty,
  showPlantOption,
  disabled = false,
  findings,
  requestedField,
  onChange,
  onTogglePrimaryKey,
  onToggleTitle,
  onTogglePlantProperty,
  onOpenMappingWizard,
  mappingBusy = false,
  isPropertyPublished,
  onSelectPropertyByStableId,
  onOpenDeprecateProperty,
  onOpenRestoreProperty,
  onOpenRemovePublishedProperty,
  onDelete,
}: EditablePropertyDrawerProps): ReactElement {
  const focusMore = requestedField === 'apiName' ||
    Boolean(requestedField && LOW_FREQUENCY_PROPERTY_FIELDS.has(requestedField));
  const [moreOpen, setMoreOpen] = useState(focusMore);
  const publication = publicationFindings(findings);
  const [findingsOpen, setFindingsOpen] = useState(false);
  const apiNameTouchedRef = useRef(Boolean(property.apiName.trim()));

  const apiNameError = validatePropertyApiName(allProperties, property.rowKey);
  const sensitiveLockedByKey = isPrimaryKey || isTitle || isPlantProperty;
  const effectivePropertyPublished =
    isPropertyPublished !== undefined ? isPropertyPublished : Boolean(property.isPublished);
  const deletable = !effectivePropertyPublished && canDeletePropertyInDraft(property);

  const objectSlice = { sourceKind: objectSourceKind, tableSource };
  const pkCheck = getPrimaryKeyEligibility(objectSlice, property);
  const titleCheck = getTitleEligibility(property);
  const plantCheck = getPlantPropertyEligibility(objectSlice, property);
  const canChangePk = canChangeObjectPrimaryKey({
    isPublished: objectIsPublished,
    status: objectStatus,
  });

  const isColumnMapped = property.sourceKind === 'column' && Boolean(property.columnBinding);
  const isSharedLocked = Boolean(property.sharedProperty);
  const typeLocked = isColumnMapped || effectivePropertyPublished || isSharedLocked;
  const baseTypeLockForSharedPicker = isColumnMapped || effectivePropertyPublished;
  const columnTableInfo = property.columnBinding
    ? resolveTableLabelInSource(tableSource, property.columnBinding.tableId)
    : null;

  const hasTableExtensions = Boolean(tableSource && tableSource.extensions.length > 0);
  const columnTableSubText = columnTableInfo
    ? hasTableExtensions
      ? `${columnTableInfo.isMain ? '主表' : '扩展表'}${columnTableInfo.namespace ? ` · ${columnTableInfo.namespace}` : ''}`
      : columnTableInfo.namespace || null
    : null;

  const pkSwitchDisabled =
    disabled ||
    !canChangePk.eligible ||
    (!isPrimaryKey && !pkCheck.eligible);
  const pkSwitchDescription = !canChangePk.eligible
    ? (canChangePk.reason ?? '已发布对象类型不可更换主键。')
    : isPrimaryKey && !pkCheck.eligible
      ? `当前主键无效：${pkCheck.reason}`
      : !pkCheck.eligible
        ? (pkCheck.reason ?? '当前属性不可设为主键。')
        : undefined;

  const titleSwitchDisabled = disabled || (!isTitle && !titleCheck.eligible);
  const titleSwitchDescription =
    isTitle && !titleCheck.eligible
      ? `当前标题无效：${titleCheck.reason}`
      : !titleCheck.eligible
        ? (titleCheck.reason ?? '敏感属性不可设为标题。')
        : undefined;

  const plantSwitchDisabled = disabled || (!isPlantProperty && !plantCheck.eligible);
  const plantSwitchDescription =
    isPlantProperty && !plantCheck.eligible
      ? `当前范围属性无效：${plantCheck.reason}`
      : !plantCheck.eligible
        ? (plantCheck.reason ?? '当前属性不可设为范围属性。')
        : undefined;

  const findingForField = (field: string): AnchoredFinding | undefined =>
    findings.find((item) => item.target.kind === 'property' && item.target.field === field);

  const nameFinding = findingForField('name');
  const apiFinding = findingForField('apiName');
  const baseTypeFinding = findingForField('baseType');
  const sensitiveFinding = findingForField('sensitive');

  const hasName = property.name.trim().length > 0;
  const hasApiName = property.apiName.trim().length > 0;
  const hasBaseType = property.baseType !== '';

  const resolvedApiError =
    apiNameError ?? (apiFinding?.severity === 'blocking' ? apiFinding.reason : undefined);

  useEffect(() => {
    if (focusMore || resolvedApiError) setMoreOpen(true);
  }, [focusMore, requestedField, resolvedApiError]);

  return (
    <div className={styles.root} data-testid="property-drawer-editor">
      {property.status === 'deprecated' && property.deprecation && (
        <DeprecationNotice
          targetKind="property"
          deprecation={property.deprecation}
          siblingProperties={allProperties}
          onSelectReplacementProperty={onSelectPropertyByStableId}
          onEditDeprecation={
            !disabled && onOpenDeprecateProperty
              ? () => onOpenDeprecateProperty('edit')
              : undefined
          }
          onRestoreActive={!disabled ? onOpenRestoreProperty : undefined}
          disabled={disabled}
          compact
        />
      )}

      <PropertySharedBindingCard
        property={property}
        changeId={changeId}
        typeLocked={baseTypeLockForSharedPicker}
        disabled={disabled}
        onChange={onChange}
      />

      <div className={styles.group}>
        <Input
          name="name"
          data-field="name"
          label="名称"
          disabled={disabled || isSharedLocked}
          placeholder="输入属性名称"
          value={property.name}
          error={hasName && nameFinding?.severity === 'blocking' ? nameFinding.reason : undefined}
          hint={
            !isSharedLocked && !hasName && requestedField === 'name' && nameFinding
              ? nameFinding.reason
              : !isSharedLocked && hasName && nameFinding?.severity === 'warning'
                ? nameFinding.reason
                : undefined
          }
          onChange={(event) => {
            const value = event.target.value;
            onChange((prev) => {
              if (apiNameTouchedRef.current || prev.sharedProperty ||
                  prev.status === 'active' || prev.status === 'deprecated') {
                return { ...prev, name: value };
              }
              const otherApiNames = allProperties
                .filter((item) => item.rowKey !== prev.rowKey)
                .map((item) => item.apiName);
              const nextApiName = value.trim()
                ? suggestApiName(value, {
                    style: 'camel',
                    fallbackPrefix: 'prop',
                    existingNames: otherApiNames,
                  })
                : '';
              return { ...prev, name: value, apiName: nextApiName };
            });
          }}
        />

        <div data-field="baseType" className={styles.sourceGroup}>
          <Select
            label="数据类型"
            disabled={disabled || typeLocked}
            options={BASE_TYPE_OPTIONS}
            value={property.baseType || UNSET_VALUE}
            error={
              hasBaseType && baseTypeFinding?.severity === 'blocking'
                ? baseTypeFinding.reason
                : undefined
            }
            onValueChange={(nextValue) => {
              const resolved =
                !nextValue || nextValue === UNSET_VALUE ? '' : (nextValue as PropertyBaseType);
              onChange((prev) => ({
                ...prev,
                baseType: resolved,
                valueType: prev.baseType === resolved ? prev.valueType : undefined,
              }));
            }}
          />
          {!isSharedLocked && isColumnMapped ? (
            <span className={styles.fieldNote}>跟随映射源列</span>
          ) : !isSharedLocked && effectivePropertyPublished ? (
            <span className={styles.fieldNote}>已发布属性不可更改数据类型。</span>
          ) : null}
        </div>

        <div data-field="source" className={styles.sourceGroup}>
          {isColumnMapped && property.columnBinding ? (
            <div className={styles.mappingBox} data-testid="property-drawer-column-mapping">
              <div className={styles.mappingHeader}>
                <span className={styles.mappingLabel}>已映射数据表列</span>
                {onOpenMappingWizard && !disabled && (
                  <Button
                    size="sm"
                    kind="secondary"
                    disabled={mappingBusy}
                    title={mappingBusy ? '正在保存当前草稿，稍后可打开映射配置' : undefined}
                    data-testid="property-drawer-open-mapping"
                    onClick={onOpenMappingWizard}
                  >
                    配置映射
                  </Button>
                )}
              </div>
              <dl className={styles.mappingMeta}>
                <div>
                  <dt>来源表</dt>
                  <dd>
                    {columnTableInfo ? (
                      <div className={styles.mappingTableBlock}>
                        <span className={styles.mappingTableName}>
                          {columnTableInfo.shortName}
                        </span>
                        {columnTableSubText && (
                          <span className={styles.mappingTableSub}>{columnTableSubText}</span>
                        )}
                      </div>
                    ) : (
                      property.columnBinding.tableId
                    )}
                  </dd>
                </div>
                <div>
                  <dt>列名</dt>
                  <dd className={styles.mono}>
                    {property.columnBinding.name}
                    {typeof property.columnBinding.fieldId === 'number'
                      ? ` (#${property.columnBinding.fieldId})`
                      : ''}
                  </dd>
                </div>
                <div>
                  <dt>原生类型</dt>
                  <dd className={styles.mono}>{property.columnBinding.nativeType}</dd>
                </div>
              </dl>

              {property.baseType === 'timestamp' && (
                <div className={styles.clearableRow}>
                  <Input
                    size="sm"
                    name="sourceTimezone"
                    data-field="sourceTimezone"
                    label="源端时区"
                    disabled={disabled}
                    placeholder="如 UTC，留空沿用表设置"
                    value={property.columnBinding.sourceTimezone ?? ''}
                    onChange={(event) => {
                      const tz = event.target.value;
                      onChange((prev) =>
                        prev.columnBinding
                          ? {
                              ...prev,
                              columnBinding: {
                                ...prev.columnBinding,
                                sourceTimezone: tz || undefined,
                              },
                            }
                          : prev,
                      );
                    }}
                  />
                  {property.columnBinding.sourceTimezone && !disabled && (
                    <Button
                      size="sm"
                      kind="ghost"
                      onClick={() =>
                        onChange((prev) =>
                          prev.columnBinding
                            ? {
                                ...prev,
                                columnBinding: {
                                  ...prev.columnBinding,
                                  sourceTimezone: undefined,
                                },
                              }
                            : prev,
                        )
                      }
                    >
                      清除
                    </Button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              <Select
                label="取值来源"
                disabled={disabled || effectivePropertyPublished}
                options={SOURCE_OPTIONS}
                value={property.sourceKind || UNSET_VALUE}
                onValueChange={(nextValue) => {
                  const kind = nextValue === 'action' ? 'action' : '';
                  onChange((prev) => ({
                    ...prev,
                    sourceKind: kind,
                    sourceRequired: kind === 'action' ? prev.sourceRequired : undefined,
                  }));
                }}
              />
              {property.sourceKind === 'action' && (
                <Switch
                  disabled={disabled}
                  label="行动填写时必填"
                  checked={Boolean(property.sourceRequired)}
                  onCheckedChange={(checked) => {
                    onChange((prev) => ({ ...prev, sourceRequired: checked }));
                  }}
                />
              )}
              {onOpenMappingWizard && !disabled && !effectivePropertyPublished && (
                <div>
                  <Button
                    size="sm"
                    kind="secondary"
                    disabled={mappingBusy}
                    title={mappingBusy ? '正在保存当前草稿，稍后可打开映射配置' : undefined}
                    data-testid="property-drawer-open-mapping"
                    onClick={onOpenMappingWizard}
                  >
                    {objectSourceKind === 'table' ? '配置表与列映射' : '从数据表接入来源'}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>

        <Textarea
          name="description"
          data-field="description"
          label="说明"
          disabled={disabled || isSharedLocked}
          rows={2}
          placeholder="说明这个属性的业务含义"
          value={property.description}
          onChange={(event) => {
            const value = event.target.value;
            onChange((prev) => ({ ...prev, description: value }));
          }}
        />
      </div>

      <div className={styles.divider} />

      <div className={styles.group}>
        <h4 className={styles.groupTitle}>关键角色与敏感设置</h4>

        <Switch
          disabled={pkSwitchDisabled}
          label="作为对象主键"
          description={pkSwitchDescription}
          checked={isPrimaryKey}
          onCheckedChange={onTogglePrimaryKey}
        />

        <Switch
          disabled={titleSwitchDisabled}
          label="作为对象标题"
          description={titleSwitchDescription}
          checked={isTitle}
          onCheckedChange={onToggleTitle}
        />

        {showPlantOption && (
          <Switch
            disabled={plantSwitchDisabled}
            label="作为范围属性"
            description={plantSwitchDescription}
            checked={isPlantProperty}
            onCheckedChange={onTogglePlantProperty}
          />
        )}

        <div data-field="sensitive">
          <Switch
            disabled={disabled || (sensitiveLockedByKey && !property.sensitive)}
            label="标记为敏感属性"
            description={
              sensitiveLockedByKey
                ? '主键、标题和范围属性不能标为敏感。'
                : sensitiveFinding?.reason
            }
            checked={Boolean(property.sensitive)}
            onCheckedChange={(checked) => {
              onChange((prev) => ({ ...prev, sensitive: checked }));
            }}
          />
        </div>
      </div>

      {findings.length > 0 && (
        <>
          <div className={styles.divider} />
          <div className={styles.disclosure}>
            <button
              type="button"
              className={styles.disclosureToggle}
              aria-expanded={findingsOpen}
              onClick={() => setFindingsOpen((open) => !open)}
            >
              {findingsOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
              <span>{publication.summary}</span>
            </button>
            {findingsOpen && (
              publication.groups.map((group) => (
                <ul key={group.label} className={styles.findingsList} aria-label={group.label}>
                  {group.items.map((item) => (
                    <li key={item.id} className={styles.findingLine}>
                      <span className={styles.findingKind}>
                        {group.label}
                      </span>
                      <span>{item.reason}</span>
                    </li>
                  ))}
                </ul>
              ))
            )}
          </div>
        </>
      )}

      <div className={styles.divider} />

      <div className={styles.disclosure}>
        <button
          type="button"
          className={styles.disclosureToggle}
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((open) => !open)}
        >
          {moreOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
          <span>更多属性设置</span>
        </button>

        {moreOpen && (
          <div className={styles.moreBody}>
            <Input
              name="apiName"
              data-field="apiName"
              label="API 名"
              monospace
              disabled={disabled || property.status === 'active' || property.status === 'deprecated'}
              placeholder="自动生成，可修改"
              value={property.apiName}
              error={resolvedApiError}
              hint={
                !resolvedApiError && !hasApiName && requestedField === 'apiName' && apiFinding
                  ? apiFinding.reason
                  : !resolvedApiError && hasApiName && apiFinding?.severity === 'warning'
                    ? apiFinding.reason
                    : undefined
              }
              onChange={(event) => {
                const value = event.target.value;
                apiNameTouchedRef.current = value.trim().length > 0;
                onChange((prev) => ({ ...prev, apiName: value }));
              }}
            />

            <div data-field="role">
              <Select
                label="语义角色"
                disabled={disabled || isSharedLocked}
                options={ROLE_OPTIONS}
                value={property.role || UNSET_VALUE}
                onValueChange={(nextValue) => {
                  const resolved =
                    !nextValue || nextValue === UNSET_VALUE ? '' : (nextValue as PropertyRole);
                  onChange((prev) => ({
                    ...prev,
                    role: resolved,
                    plannedTimeOf: resolved === 'actualTime' ? prev.plannedTimeOf : undefined,
                  }));
                }}
              />
            </div>

            <PropertyValueAndUnitControls
              property={property}
              allProperties={allProperties}
              changeId={changeId}
              disabled={disabled}
              onChange={onChange}
            />

            <div className={styles.clearableRow}>
              <Input
                name="displayFormat"
                data-field="displayFormat"
                label="显示格式"
                disabled={disabled || isSharedLocked}
                placeholder="输入显示格式"
                value={property.displayFormat}
                onChange={(event) => {
                  const value = event.target.value;
                  onChange((prev) => ({ ...prev, displayFormat: value }));
                }}
              />
              {property.displayFormat && !disabled && !isSharedLocked && (
                <Button
                  size="sm"
                  kind="ghost"
                  onClick={() => onChange((prev) => ({ ...prev, displayFormat: '' }))}
                >
                  清除
                </Button>
              )}
            </div>

            <div data-field="visibility">
              <Select
                label="可见性"
                disabled={disabled}
                options={VISIBILITY_OPTIONS}
                value={property.visibility || UNSET_VALUE}
                onValueChange={(nextValue) => {
                  const resolved =
                    !nextValue || nextValue === UNSET_VALUE
                      ? ''
                      : (nextValue as EditableProperty['visibility']);
                  onChange((prev) => ({ ...prev, visibility: resolved }));
                }}
              />
            </div>

            <div className={styles.triStateGrid}>
              <div data-field="searchable">
                <Select
                  size="sm"
                  label="允许搜索"
                  disabled={disabled}
                  options={TRI_STATE_OPTIONS}
                  value={booleanToSelectValue(property.searchable)}
                  onValueChange={(val) =>
                    onChange((prev) => ({ ...prev, searchable: selectValueToBoolean(val) }))
                  }
                />
              </div>
              <div data-field="filterable">
                <Select
                  size="sm"
                  label="允许筛选"
                  disabled={disabled}
                  options={TRI_STATE_OPTIONS}
                  value={booleanToSelectValue(property.filterable)}
                  onValueChange={(val) =>
                    onChange((prev) => ({ ...prev, filterable: selectValueToBoolean(val) }))
                  }
                />
              </div>
              <div data-field="aggregatable">
                <Select
                  size="sm"
                  label="允许统计"
                  disabled={disabled}
                  options={TRI_STATE_OPTIONS}
                  value={booleanToSelectValue(property.aggregatable)}
                  onValueChange={(val) =>
                    onChange((prev) => ({ ...prev, aggregatable: selectValueToBoolean(val) }))
                  }
                />
              </div>
            </div>

            {property.status && (
              <div className={styles.statusRow}>
                <span className={styles.statusLabel}>属性状态</span>
                <StatusDot
                  tone={
                    property.status === 'active'
                      ? 'ok'
                      : property.status === 'deprecated'
                        ? 'warn'
                        : 'idle'
                  }
                  label={DEFINITION_STATUS_LABELS[property.status]}
                />
              </div>
            )}
          </div>
        )}
      </div>

      {!disabled && (deletable || effectivePropertyPublished) && (
        <div className={styles.dangerZone}>
          {deletable && onDelete ? (
            <Button
              size="sm"
              kind="ghost"
              data-testid="property-drawer-delete"
              onClick={onDelete}
            >
              删除此属性
            </Button>
          ) : effectivePropertyPublished ? (
            <>
              {property.status !== 'deprecated' && onOpenDeprecateProperty && (
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="property-drawer-deprecate"
                  onClick={() => onOpenDeprecateProperty('deprecate')}
                >
                  停用此属性
                </Button>
              )}
              {onOpenRemovePublishedProperty && (
                <Button
                  size="sm"
                  kind="ghost"
                  data-testid="property-drawer-remove"
                  onClick={onOpenRemovePublishedProperty}
                >
                  申请移除
                </Button>
              )}
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

export interface ReadonlyPropertyDrawerProps {
  property: PropertyDraft;
  allProperties?: readonly PropertyDraft[];
  tableSource?: TableSource | null;
  isPrimaryKey: boolean;
  isTitle: boolean;
  isPlantProperty: boolean;
  onSelectPropertyByStableId?: (stableId: string) => void;
}

/** 渲染只读建模视图下的属性详情抽屉内容。 */
export function ReadonlyPropertyDrawer({
  property,
  allProperties = [],
  tableSource = null,
  isPrimaryKey,
  isTitle,
  isPlantProperty,
  onSelectPropertyByStableId,
}: ReadonlyPropertyDrawerProps): ReactElement {
  const columnSource = property.source?.kind === 'column' ? property.source : null;
  const columnTableInfo = columnSource
    ? resolveTableLabelInSource(tableSource, columnSource.tableId)
    : null;
  const hasTableExtensions = Boolean(tableSource && tableSource.extensions.length > 0);
  const columnTableSubText = columnTableInfo
    ? hasTableExtensions
      ? `${columnTableInfo.isMain ? '主表' : '扩展表'}${columnTableInfo.namespace ? ` · ${columnTableInfo.namespace}` : ''}`
      : columnTableInfo.namespace || null
    : null;
  const constraintsSummary = formatConstraintsSummary(property.constraints);
  const unitFromPropName = property.unit?.fromProperty
    ? (allProperties.find((p) => p.stableId === property.unit?.fromProperty)?.name?.trim() ||
        '其他属性')
    : null;
  const plannedTimePropName = property.plannedTimeOf
    ? (allProperties.find((p) => p.stableId === property.plannedTimeOf)?.name?.trim() ||
        '计划时间属性')
    : null;

  return (
    <div className={styles.readonlyRoot}>
      {property.status === 'deprecated' && property.deprecation && (
        <DeprecationNotice
          targetKind="property"
          deprecation={property.deprecation}
          siblingProperties={allProperties}
          onSelectReplacementProperty={onSelectPropertyByStableId}
          compact
        />
      )}
      <dl className={styles.readonlyList}>
      {property.status && (
        <div>
          <dt>状态</dt>
          <dd>
            <StatusDot
              tone={
                property.status === 'active'
                  ? 'ok'
                  : property.status === 'deprecated'
                    ? 'warn'
                    : 'idle'
              }
              label={DEFINITION_STATUS_LABELS[property.status]}
            />
          </dd>
        </div>
      )}
      <div>
        <dt>名称</dt>
        <dd>{property.name?.trim() || '未命名属性'}</dd>
      </div>
      <div>
        <dt>API 名</dt>
        <dd className={styles.mono}>{property.apiName || '未设置'}</dd>
      </div>
      <div>
        <dt>数据类型</dt>
        <dd>{property.baseType ? PROPERTY_BASE_TYPE_LABELS[property.baseType] : '未设置'}</dd>
      </div>
      <div>
        <dt>取值来源</dt>
        <dd>
          {columnSource ? (
            <div className={styles.readonlyMapping}>
              {columnTableInfo ? (
                <div className={styles.mappingTableBlock}>
                  <span className={styles.mappingTableName}>{columnTableInfo.shortName}</span>
                  {columnTableSubText && (
                    <span className={styles.mappingTableSub}>{columnTableSubText}</span>
                  )}
                </div>
              ) : (
                <div>{columnSource.tableId}</div>
              )}
              <div className={styles.mono}>
                列：{columnSource.name}
                {typeof columnSource.fieldId === 'number' ? ` (#${columnSource.fieldId})` : ''} ·{' '}
                {columnSource.nativeType}
              </div>
              {columnSource.sourceTimezone && (
                <div className={styles.fieldNote}>源端时区：{columnSource.sourceTimezone}</div>
              )}
            </div>
          ) : property.source?.kind === 'action' ? (
            property.source.required ? (
              '由行动填写（必填）'
            ) : (
              '由行动填写'
            )
          ) : (
            '暂未指定'
          )}
        </dd>
      </div>
      <div>
        <dt>说明</dt>
        <dd className={styles.preserve}>{property.description || '暂无说明'}</dd>
      </div>
      <div>
        <dt>关键标记</dt>
        <dd>
          {[
            isPrimaryKey ? '主键' : null,
            isTitle ? '标题' : null,
            isPlantProperty ? '范围属性' : null,
            property.sensitive ? '敏感属性' : null,
          ]
            .filter(Boolean)
            .join('、') || '无'}
        </dd>
      </div>
      {property.sharedProperty && (
        <div>
          <dt>共享属性</dt>
          <dd>已绑定共享属性</dd>
        </div>
      )}
      {property.valueType && (
        <div>
          <dt>值类型</dt>
          <dd>已关联值类型</dd>
        </div>
      )}
      {constraintsSummary && (
        <div>
          <dt>本地约束</dt>
          <dd>{constraintsSummary}</dd>
        </div>
      )}
      {property.role && (
        <div>
          <dt>语义角色</dt>
          <dd>{PROPERTY_ROLE_LABELS[property.role]}</dd>
        </div>
      )}
      {plannedTimePropName && (
        <div>
          <dt>对应计划时间</dt>
          <dd>{plannedTimePropName}</dd>
        </div>
      )}
      {property.unit?.fixed && (
        <div>
          <dt>固定单位</dt>
          <dd>{property.unit.fixed}</dd>
        </div>
      )}
      {unitFromPropName && (
        <div>
          <dt>计量单位</dt>
          <dd>逐行取自属性「{unitFromPropName}」</dd>
        </div>
      )}
      {property.displayFormat && (
        <div>
          <dt>显示格式</dt>
          <dd>{property.displayFormat}</dd>
        </div>
      )}
      {property.visibility && (
        <div>
          <dt>可见性</dt>
          <dd>{DEFINITION_VISIBILITY_LABELS[property.visibility]}</dd>
        </div>
      )}
      </dl>
    </div>
  );
}
