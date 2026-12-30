// 对象草稿编辑器的记忆化属性列表与来源范围分组：编辑对象名称或说明时跳过整表与大批下拉选项重绘。
import { memo, type ReactElement, useMemo } from 'react';
import type { DefinitionStatus, TableSource } from '../../../shared/api/definitions';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { GData, IconMore, IconPlus } from '../../../shared/ui/icons';
import { Menu, type MenuEntry } from '../../../shared/ui/Menu';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import {
  canChangeObjectPrimaryKey,
  canChangeObjectSourceKind,
  canDeletePropertyInDraft,
  DATA_SCOPE_LABELS,
  type EditableProperty,
  formatPropertySourceBrief,
  getPlantPropertyEligibility,
  getPrimaryKeyEligibility,
  getTitleEligibility,
  type ObjectDataScope,
  PROPERTY_BASE_TYPE_LABELS,
  type PropertyRoleEligibility,
} from '../model/draftModel';
import styles from './ObjectDraftEditor.module.css';

const UNSET_VALUE = '__unset__';

const OBJECT_SOURCE_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '暂未指定' },
  { value: 'action', label: '由行动供数' },
];

const DATA_SCOPE_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VALUE, label: '暂不指定' },
  { value: 'plant', label: DATA_SCOPE_LABELS.plant, description: '仅显示范围值已获授权的行，缺少范围值的行不可见' },
  { value: 'domain', label: DATA_SCOPE_LABELS.domain, description: '组内有数据读取权限的成员可查看全部行' },
];

interface PropertyTableRowProps {
  property: EditableProperty;
  objectSourceKind: '' | 'action' | 'table';
  tableSource: TableSource | null;
  canChangePrimaryKey: PropertyRoleEligibility;
  isPrimaryKey: boolean;
  isTitle: boolean;
  isPlantProperty: boolean;
  isEditing: boolean;
  isFirst: boolean;
  isLast: boolean;
  showPlantOption: boolean;
  disabled: boolean;
  isPropertyPublished: boolean;
  onOpen: (rowKey: string) => void;
  onTogglePrimaryKey: (rowKey: string, nextChecked: boolean) => void;
  onToggleTitle: (rowKey: string, nextChecked: boolean) => void;
  onTogglePlantProperty: (rowKey: string, nextChecked: boolean) => void;
  onMove: (rowKey: string, direction: -1 | 1) => void;
  onDelete: (rowKey: string) => void;
  onRequestDeprecate?: (rowKey: string, mode: 'deprecate' | 'edit') => void;
  onRequestRestore?: (rowKey: string) => void;
  onRequestRemovePublished?: (rowKey: string) => void;
}

const PropertyTableRow = memo(function PropertyTableRow({
  property,
  objectSourceKind,
  tableSource,
  canChangePrimaryKey,
  isPrimaryKey,
  isTitle,
  isPlantProperty,
  isEditing,
  isFirst,
  isLast,
  showPlantOption,
  disabled,
  isPropertyPublished,
  onOpen,
  onTogglePrimaryKey,
  onToggleTitle,
  onTogglePlantProperty,
  onMove,
  onDelete,
  onRequestDeprecate,
  onRequestRestore,
  onRequestRemovePublished,
}: PropertyTableRowProps): ReactElement {
  const deletable = !isPropertyPublished && canDeletePropertyInDraft(property);
  const displayName = property.name.trim() || '未命名属性';
  const apiName = property.apiName.trim();

  const objectSlice = useMemo(
    () => ({ sourceKind: objectSourceKind, tableSource }),
    [objectSourceKind, tableSource],
  );
  const pkCheck = useMemo(
    () => getPrimaryKeyEligibility(objectSlice, property),
    [objectSlice, property],
  );
  const titleCheck = useMemo(() => getTitleEligibility(property), [property]);
  const plantCheck = useMemo(
    () => getPlantPropertyEligibility(objectSlice, property),
    [objectSlice, property],
  );

  const pkInvalidSelected = isPrimaryKey && !pkCheck.eligible;
  const pkDisabled =
    disabled || !canChangePrimaryKey.eligible || (!isPrimaryKey && !pkCheck.eligible);
  const pkTooltip = !canChangePrimaryKey.eligible
    ? (canChangePrimaryKey.reason ?? undefined)
    : pkInvalidSelected
      ? `当前主键无效：${pkCheck.reason}（可点击取消或打开抽屉修正类型）`
      : !pkCheck.eligible
        ? (pkCheck.reason ?? undefined)
        : undefined;

  const titleInvalidSelected = isTitle && !titleCheck.eligible;
  const titleDisabled = disabled || (!isTitle && !titleCheck.eligible);
  const titleTooltip = !titleCheck.eligible ? (titleCheck.reason ?? undefined) : undefined;

  const sourceBrief = formatPropertySourceBrief(property, tableSource);

  const menuItems = useMemo<MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      {
        id: 'edit',
        label: '编辑属性',
        onSelect: () => onOpen(property.rowKey),
      },
      {
        id: 'move-up',
        label: '上移',
        disabled: disabled || isFirst,
        onSelect: () => onMove(property.rowKey, -1),
      },
      {
        id: 'move-down',
        label: '下移',
        disabled: disabled || isLast,
        onSelect: () => onMove(property.rowKey, 1),
      },
    ];

    if (showPlantOption) {
      entries.push({
        id: 'toggle-plant',
        label: isPlantProperty
          ? '取消范围属性'
          : plantCheck.eligible
            ? '设为范围属性'
            : '设为范围属性（不满足条件）',
        disabled: disabled || (!isPlantProperty && !plantCheck.eligible),
        onSelect: () => onTogglePlantProperty(property.rowKey, !isPlantProperty),
      });
    }

    if (deletable) {
      entries.push(
        { kind: 'separator', id: 'sep-delete' },
        {
          id: 'delete',
          label: '删除属性',
          danger: true,
          disabled,
          onSelect: () => onDelete(property.rowKey),
        },
      );
    } else if (isPropertyPublished) {
      entries.push({ kind: 'separator', id: 'sep-lifecycle' });
      if (property.status === 'deprecated') {
        if (onRequestDeprecate) {
          entries.push({
            id: 'edit-deprecation',
            label: '变更停用信息',
            disabled,
            onSelect: () => onRequestDeprecate(property.rowKey, 'edit'),
          });
        }
        if (onRequestRestore) {
          entries.push({
            id: 'restore',
            label: '恢复使用',
            disabled,
            onSelect: () => onRequestRestore(property.rowKey),
          });
        }
      } else if (onRequestDeprecate) {
        entries.push({
          id: 'deprecate',
          label: '停用属性',
          disabled,
          onSelect: () => onRequestDeprecate(property.rowKey, 'deprecate'),
        });
      }
      if (onRequestRemovePublished) {
        entries.push({
          id: 'remove-published',
          label: '申请移除',
          danger: true,
          disabled,
          onSelect: () => onRequestRemovePublished(property.rowKey),
        });
      }
    }

    return entries;
  }, [
    deletable,
    disabled,
    isFirst,
    isLast,
    isPlantProperty,
    isPropertyPublished,
    onDelete,
    onMove,
    onOpen,
    onRequestDeprecate,
    onRequestRemovePublished,
    onRequestRestore,
    onTogglePlantProperty,
    plantCheck.eligible,
    property.rowKey,
    property.status,
    showPlantOption,
  ]);

  return (
    <tr
      data-property-row-key={property.rowKey}
      className={cx(isEditing && styles.propRowActive)}
    >
      <td>
        <div className={styles.propIdentity}>
          <button
            type="button"
            className={styles.propNameButton}
            onClick={() => onOpen(property.rowKey)}
          >
            <span className={styles.propName}>{displayName}</span>
            {apiName && <code className={styles.propApi}>{apiName}</code>}
          </button>
          {(property.status === 'deprecated' ||
            isPlantProperty ||
            property.sensitive ||
            property.sharedProperty) && (
            <div className={styles.inlineBadges}>
              {property.status === 'deprecated' && (
                <span className={styles.tagDeprecated}>停用</span>
              )}
              {property.sharedProperty && <span className={styles.tag}>共享</span>}
              {isPlantProperty && <span className={styles.tag}>范围属性</span>}
              {property.sensitive && <span className={styles.tagSensitive}>敏感</span>}
            </div>
          )}
        </div>
      </td>
      <td className={styles.mutedCell}>
        {property.baseType ? PROPERTY_BASE_TYPE_LABELS[property.baseType] : '未设置'}
      </td>
      <td className={styles.mutedCell} title={property.columnBinding?.nativeType}>
        {sourceBrief}
      </td>
      <td className={styles.actionsCell}>
        <div className={styles.rowActions}>
          <button
            type="button"
            className={cx(
              styles.roleToggle,
              isPrimaryKey && !pkInvalidSelected && styles.roleTogglePrimary,
              pkInvalidSelected && styles.roleToggleInvalid,
            )}
            aria-pressed={isPrimaryKey}
            aria-label={isPrimaryKey ? '取消主键' : '设为主键'}
            title={pkTooltip}
            disabled={pkDisabled}
            onClick={() => onTogglePrimaryKey(property.rowKey, !isPrimaryKey)}
          >
            {pkInvalidSelected ? '主键（无效）' : isPrimaryKey ? '主键' : '设为主键'}
          </button>
          <button
            type="button"
            className={cx(
              styles.roleToggle,
              isTitle && !titleInvalidSelected && styles.roleToggleActive,
              titleInvalidSelected && styles.roleToggleInvalid,
            )}
            aria-pressed={isTitle}
            aria-label={isTitle ? '取消标题' : '设为标题'}
            title={titleTooltip}
            disabled={titleDisabled}
            onClick={() => onToggleTitle(property.rowKey, !isTitle)}
          >
            {titleInvalidSelected ? '标题（无效）' : isTitle ? '标题' : '设为标题'}
          </button>
          <Menu
            trigger={
              <Button
                size="sm"
                kind="ghost"
                icon={IconMore}
                aria-label={`属性「${displayName}」更多操作`}
              />
            }
            items={menuItems}
          />
        </div>
      </td>
    </tr>
  );
});

export interface PropertyTableSectionProps {
  properties: readonly EditableProperty[];
  objectSourceKind: '' | 'action' | 'table';
  objectStatus: DefinitionStatus;
  objectIsPublished: boolean;
  tableSource: TableSource | null;
  primaryKeyRowKey: string | null;
  titleRowKey: string | null;
  plantRowKey: string | null;
  selectedPropertyRowKey: string | null;
  showPlantOption: boolean;
  disabled: boolean;
  publishedPropertyIds?: ReadonlySet<string>;
  onAddProperty: () => void;
  onAddSharedProperty?: () => void;
  onOpenProperty: (rowKey: string) => void;
  onTogglePrimaryKey: (rowKey: string, nextChecked: boolean) => void;
  onToggleTitle: (rowKey: string, nextChecked: boolean) => void;
  onTogglePlantProperty: (rowKey: string, nextChecked: boolean) => void;
  onMoveProperty: (rowKey: string, direction: -1 | 1) => void;
  onDeleteProperty: (rowKey: string) => void;
  onRequestDeprecateProperty?: (rowKey: string, mode: 'deprecate' | 'edit') => void;
  onRequestRestoreProperty?: (rowKey: string) => void;
  onRequestRemovePublishedProperty?: (rowKey: string) => void;
}

/** 记忆化属性区：仅在属性数组、关键标记或抽屉选中行变化时重绘，单行改动不影响其余未变行。 */
export const PropertyTableSection = memo(function PropertyTableSection({
  properties,
  objectSourceKind,
  objectStatus,
  objectIsPublished,
  tableSource,
  primaryKeyRowKey,
  titleRowKey,
  plantRowKey,
  selectedPropertyRowKey,
  showPlantOption,
  disabled,
  publishedPropertyIds,
  onAddProperty,
  onAddSharedProperty,
  onOpenProperty,
  onTogglePrimaryKey,
  onToggleTitle,
  onTogglePlantProperty,
  onMoveProperty,
  onDeleteProperty,
  onRequestDeprecateProperty,
  onRequestRestoreProperty,
  onRequestRemovePublishedProperty,
}: PropertyTableSectionProps): ReactElement {
  const count = properties.length;
  const canChangePrimaryKey = useMemo(
    () => canChangeObjectPrimaryKey({ isPublished: objectIsPublished, status: objectStatus }),
    [objectIsPublished, objectStatus],
  );

  return (
    <section className={styles.section} aria-label="属性" data-field="properties">
      <div className={cx(styles.sectionHeader, count === 0 && styles.emptyProperties)}>
        {count > 0 && <h3 className={styles.sectionTitle}>属性（{count}）</h3>}
        <div className={styles.rowActions}>
          {onAddSharedProperty && (
            <Button
              size="sm"
              kind="secondary"
              disabled={disabled}
              data-testid="object-add-shared-property"
              onClick={onAddSharedProperty}
            >
              使用共享属性
            </Button>
          )}
          <Button
            size="sm"
            kind={count > 0 ? 'secondary' : 'primary'}
            icon={IconPlus}
            disabled={disabled}
            data-testid="object-add-property"
            onClick={onAddProperty}
          >
            {count > 0 ? '添加属性' : '添加第一个属性'}
          </Button>
        </div>
      </div>

      {count > 0 && (
        <div className={styles.propTableWrap}>
          <table className={styles.propTable}>
            <thead>
              <tr>
                <th scope="col">属性</th>
                <th scope="col">类型</th>
                <th scope="col">来源</th>
                <th scope="col" className={styles.actionsHead}>
                  主键与标题
                </th>
              </tr>
            </thead>
            <tbody>
              {properties.map((prop, index) => (
                <PropertyTableRow
                  key={prop.rowKey}
                  property={prop}
                  objectSourceKind={objectSourceKind}
                  tableSource={tableSource}
                  canChangePrimaryKey={canChangePrimaryKey}
                  isPrimaryKey={primaryKeyRowKey === prop.rowKey}
                  isTitle={titleRowKey === prop.rowKey}
                  isPlantProperty={plantRowKey === prop.rowKey}
                  isEditing={selectedPropertyRowKey === prop.rowKey}
                  isFirst={index === 0}
                  isLast={index === count - 1}
                  showPlantOption={showPlantOption}
                  disabled={disabled}
                  isPropertyPublished={Boolean(
                    prop.stableId && publishedPropertyIds?.has(prop.stableId),
                  )}
                  onOpen={onOpenProperty}
                  onTogglePrimaryKey={onTogglePrimaryKey}
                  onToggleTitle={onToggleTitle}
                  onTogglePlantProperty={onTogglePlantProperty}
                  onMove={onMoveProperty}
                  onDelete={onDeleteProperty}
                  onRequestDeprecate={onRequestDeprecateProperty}
                  onRequestRestore={onRequestRestoreProperty}
                  onRequestRemovePublished={onRequestRemovePublishedProperty}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
});

export interface SourceAndScopeSectionProps {
  properties: readonly EditableProperty[];
  sourceKind: '' | 'action' | 'table';
  tableSource: TableSource | null;
  objectStatus: DefinitionStatus;
  objectIsPublished: boolean;
  dataScope: ObjectDataScope | '';
  primaryKeyRowKey: string | null;
  hasPrimaryKeyRef: boolean;
  titleRowKey: string | null;
  hasTitleRef: boolean;
  plantRowKey: string | null;
  hasPlantRef: boolean;
  disabled: boolean;
  onSourceKindChange: (next: '' | 'action') => void;
  onDataScopeChange: (next: ObjectDataScope | '') => void;
  onPrimaryKeyRowChange: (rowKey: string | null) => void;
  onTitleRowChange: (rowKey: string | null) => void;
  onPlantRowChange: (rowKey: string | null) => void;
  onOpenMappingWizard?: (mode: 'attach' | 'edit') => void;
  mappingBusy?: boolean;
  hideHeading?: boolean;
  sectionPart?: 'all' | 'source' | 'keys';
  dataScopeError?: string;
  plantPropertyError?: string;
}

/** 记忆化来源、范围与主键/标题选择区：编辑对象说明等字段时不重新构造和渲染大批属性下拉选项。 */
export const SourceAndScopeSection = memo(function SourceAndScopeSection({
  properties,
  sourceKind,
  tableSource,
  objectStatus,
  objectIsPublished,
  dataScope,
  primaryKeyRowKey,
  hasPrimaryKeyRef,
  titleRowKey,
  hasTitleRef,
  plantRowKey,
  hasPlantRef,
  disabled,
  onSourceKindChange,
  onDataScopeChange,
  onPrimaryKeyRowChange,
  onTitleRowChange,
  onPlantRowChange,
  onOpenMappingWizard,
  mappingBusy = false,
  hideHeading = false,
  sectionPart = 'all',
  dataScopeError,
  plantPropertyError,
}: SourceAndScopeSectionProps): ReactElement {
  const hasProperties = properties.length > 0;
  const showKeySelectors =
    hasProperties ||
    hasPrimaryKeyRef ||
    hasTitleRef ||
    (dataScope === 'plant' && hasPlantRef);

  const objectSlice = useMemo(
    () => ({ sourceKind, tableSource }),
    [sourceKind, tableSource],
  );
  const canChangePk = useMemo(
    () => canChangeObjectPrimaryKey({ isPublished: objectIsPublished, status: objectStatus }),
    [objectIsPublished, objectStatus],
  );
  const canSwitchToAction = useMemo(
    () =>
      canChangeObjectSourceKind(
        { isPublished: objectIsPublished, status: objectStatus, sourceKind },
        'action',
      ),
    [objectIsPublished, objectStatus, sourceKind],
  );
  const canSwitchToTable = useMemo(
    () =>
      canChangeObjectSourceKind(
        { isPublished: objectIsPublished, status: objectStatus, sourceKind },
        'table',
      ),
    [objectIsPublished, objectStatus, sourceKind],
  );

  const primaryKeyOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showKeySelectors) {
      return [];
    }
    const items: SelectOption<string>[] = [{ value: UNSET_VALUE, label: '暂不指定' }];
    for (const prop of properties) {
      const check = getPrimaryKeyEligibility(objectSlice, prop);
      const label = prop.name.trim() || prop.apiName.trim() || '未命名属性';
      const baseDetail = [
        prop.apiName.trim() || null,
        prop.baseType ? PROPERTY_BASE_TYPE_LABELS[prop.baseType] : null,
      ]
        .filter(Boolean)
        .join(' · ');
      items.push({
        value: prop.rowKey,
        label,
        description: check.eligible
          ? baseDetail || undefined
          : [baseDetail || null, check.reason].filter(Boolean).join(' · '),
        disabled: !check.eligible && prop.rowKey !== primaryKeyRowKey,
      });
    }
    return items;
  }, [objectSlice, primaryKeyRowKey, properties, showKeySelectors]);

  const titleOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showKeySelectors) {
      return [];
    }
    const items: SelectOption<string>[] = [{ value: UNSET_VALUE, label: '暂不指定' }];
    for (const prop of properties) {
      const check = getTitleEligibility(prop);
      const label = prop.name.trim() || prop.apiName.trim() || '未命名属性';
      const baseDetail = [
        prop.apiName.trim() || null,
        prop.baseType ? PROPERTY_BASE_TYPE_LABELS[prop.baseType] : null,
      ]
        .filter(Boolean)
        .join(' · ');
      items.push({
        value: prop.rowKey,
        label,
        description: check.eligible
          ? baseDetail || undefined
          : [baseDetail || null, check.reason].filter(Boolean).join(' · '),
        disabled: !check.eligible && prop.rowKey !== titleRowKey,
      });
    }
    return items;
  }, [properties, showKeySelectors, titleRowKey]);

  const plantOptions = useMemo<SelectOption<string>[]>(() => {
    if (!showKeySelectors || dataScope !== 'plant') {
      return [];
    }
    const items: SelectOption<string>[] = [{ value: UNSET_VALUE, label: '暂不指定' }];
    for (const prop of properties) {
      const check = getPlantPropertyEligibility(objectSlice, prop);
      const label = prop.name.trim() || prop.apiName.trim() || '未命名属性';
      const baseDetail = [
        prop.apiName.trim() || null,
        prop.baseType ? PROPERTY_BASE_TYPE_LABELS[prop.baseType] : null,
      ]
        .filter(Boolean)
        .join(' · ');
      items.push({
        value: prop.rowKey,
        label,
        description: check.eligible
          ? baseDetail || undefined
          : [baseDetail || null, check.reason].filter(Boolean).join(' · '),
        disabled: !check.eligible && prop.rowKey !== plantRowKey,
      });
    }
    return items;
  }, [dataScope, objectSlice, plantRowKey, properties, showKeySelectors]);

  const selectedPkInvalidReason = useMemo(() => {
    if (!primaryKeyRowKey) {
      return null;
    }
    const prop = properties.find((item) => item.rowKey === primaryKeyRowKey);
    if (!prop) {
      return null;
    }
    const check = getPrimaryKeyEligibility(objectSlice, prop);
    return check.eligible ? null : check.reason;
  }, [objectSlice, primaryKeyRowKey, properties]);

  const selectedTitleInvalidReason = useMemo(() => {
    if (!titleRowKey) {
      return null;
    }
    const prop = properties.find((item) => item.rowKey === titleRowKey);
    if (!prop) {
      return null;
    }
    const check = getTitleEligibility(prop);
    return check.eligible ? null : check.reason;
  }, [properties, titleRowKey]);

  const selectedPlantInvalidReason = useMemo(() => {
    if (dataScope !== 'plant' || !plantRowKey) {
      return null;
    }
    const prop = properties.find((item) => item.rowKey === plantRowKey);
    if (!prop) {
      return null;
    }
    const check = getPlantPropertyEligibility(objectSlice, prop);
    return check.eligible ? null : check.reason;
  }, [dataScope, objectSlice, plantRowKey, properties]);

  return (
    <section className={styles.section} aria-label={sectionPart === 'keys' ? '主键和标题' : '来源与数据范围'}>
      {!hideHeading && <h3 className={styles.sectionTitle}>来源与数据范围</h3>}

      {sectionPart !== 'keys' && (
        <div className={styles.twoColGrid}>
          <div data-field="source" className={styles.fieldStack}>
            {sourceKind === 'table' && tableSource ? (
              <div className={styles.tableSourceBox} data-testid="object-table-source-summary">
                <div className={styles.tableSourceInfo}>
                  <span className={styles.tableSourceLabel}>数据来源：数据表</span>
                  <span className={styles.tableSourceMain}>
                    {tableSource.extensions.length > 0 ? '主表：' : ''}
                    {tableSource.main.namespace
                      ? `${tableSource.main.namespace}.${tableSource.main.name}`
                      : tableSource.main.name}
                  </span>
                  {tableSource.extensions.length > 0 && (
                    <span className={styles.tableSourceMeta}>
                      扩展表：
                      {tableSource.extensions
                        .map((ext) => `${ext.table.name}（键 ${ext.key.name}）`)
                        .join('、')}
                    </span>
                  )}
                </div>
                {onOpenMappingWizard && !disabled && (
                  <Button
                    size="sm"
                    kind="secondary"
                    icon={GData}
                    disabled={mappingBusy}
                    title={mappingBusy ? '正在保存当前草稿，稍后可打开映射配置' : undefined}
                    data-testid="object-open-mapping-wizard"
                    onClick={() => onOpenMappingWizard('edit')}
                  >
                    修改映射 / 换表
                  </Button>
                )}
              </div>
            ) : (
              <>
                <Select
                  label="数据来源"
                  disabled={disabled || !canSwitchToAction.eligible}
                  options={OBJECT_SOURCE_OPTIONS}
                  value={sourceKind || UNSET_VALUE}
                  onValueChange={(nextValue) => {
                    onSourceKindChange(nextValue === 'action' ? 'action' : '');
                  }}
                />
                {((onOpenMappingWizard && !disabled) || !canSwitchToTable.eligible) && (
                  <div className={styles.sourceActionRow}>
                    {onOpenMappingWizard && !disabled && (
                      <Button
                        size="sm"
                        kind="secondary"
                        icon={GData}
                        disabled={mappingBusy || !canSwitchToTable.eligible}
                        title={
                          mappingBusy
                            ? '正在保存当前草稿，稍后可接入数据表'
                            : !canSwitchToTable.eligible
                              ? (canSwitchToTable.reason ?? undefined)
                              : undefined
                        }
                        data-testid="object-attach-table-source"
                        onClick={() => onOpenMappingWizard('attach')}
                      >
                        从数据表接入来源
                      </Button>
                    )}
                    {!canSwitchToTable.eligible && (
                      <span className={styles.guidanceNote}>{canSwitchToTable.reason}</span>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          <div data-field="dataScope" className={styles.fieldStack}>
            <Select
              label="数据范围"
              disabled={disabled}
              options={DATA_SCOPE_OPTIONS}
              value={dataScope || UNSET_VALUE}
              error={dataScopeError}
              onValueChange={(nextValue) => {
                const resolved: ObjectDataScope | '' =
                  nextValue === 'plant' || nextValue === 'domain' ? nextValue : '';
                onDataScopeChange(resolved);
              }}
            />
          </div>
        </div>
      )}

      {sectionPart !== 'source' && showKeySelectors && (
        <div className={styles.twoColGrid}>
          <div data-field="primaryKey" className={styles.fieldStack}>
            <div className={styles.selectWithClear}>
              <Select
                label="主键属性"
                disabled={disabled || !hasProperties || !canChangePk.eligible}
                options={primaryKeyOptions}
                value={primaryKeyRowKey ?? UNSET_VALUE}
                placeholder="暂不指定"
                onValueChange={(nextValue) => {
                  onPrimaryKeyRowChange(
                    nextValue && nextValue !== UNSET_VALUE ? nextValue : null,
                  );
                }}
              />
              {hasPrimaryKeyRef && !disabled && canChangePk.eligible && (
                <Button size="sm" kind="ghost" onClick={() => onPrimaryKeyRowChange(null)}>
                  清除
                </Button>
              )}
            </div>
            {!canChangePk.eligible && (
              <span className={styles.guidanceNote}>{canChangePk.reason}</span>
            )}
            {selectedPkInvalidReason && (
              <span className={styles.keyWarningNote} role="status">
                当前主键无效：{selectedPkInvalidReason}，请改选主键或修改该属性类型。
              </span>
            )}
          </div>

          <div data-field="title" className={styles.fieldStack}>
            <div className={styles.selectWithClear}>
              <Select
                label="标题属性"
                disabled={disabled || !hasProperties}
                options={titleOptions}
                value={titleRowKey ?? UNSET_VALUE}
                placeholder="暂不指定"
                onValueChange={(nextValue) => {
                  onTitleRowChange(nextValue && nextValue !== UNSET_VALUE ? nextValue : null);
                }}
              />
              {hasTitleRef && !disabled && (
                <Button size="sm" kind="ghost" onClick={() => onTitleRowChange(null)}>
                  清除
                </Button>
              )}
            </div>
            {selectedTitleInvalidReason && (
              <span className={styles.keyWarningNote} role="status">
                当前标题暂无效：{selectedTitleInvalidReason}
              </span>
            )}
          </div>
        </div>
      )}

      {sectionPart !== 'keys' && dataScope === 'plant' && showKeySelectors && (
        <div data-field="plantPropertyId" className={styles.fieldStack}>
          <div className={styles.selectWithClear}>
            <Select
              label="范围属性"
              disabled={disabled || !hasProperties}
              options={plantOptions}
              value={plantRowKey ?? UNSET_VALUE}
              placeholder="选择用于授权的属性"
              error={plantPropertyError}
              onValueChange={(nextValue) => {
                onPlantRowChange(nextValue && nextValue !== UNSET_VALUE ? nextValue : null);
              }}
            />
            {hasPlantRef && !disabled && (
              <Button size="sm" kind="ghost" onClick={() => onPlantRowChange(null)}>
                清除
              </Button>
            )}
          </div>
          {selectedPlantInvalidReason && selectedPlantInvalidReason !== plantPropertyError && (
            <span className={styles.keyWarningNote} role="status">
              当前范围属性无效：{selectedPlantInvalidReason}
            </span>
          )}
        </div>
      )}
    </section>
  );
});
