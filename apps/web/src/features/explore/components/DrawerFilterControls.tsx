// 抽屉内联筛选与排序面板：供模态详情抽屉内的关联明细使用，避免外部 Portal 弹层与模态焦点约束冲突。
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import type { ObjectOrder } from '../../../shared/api/objects';
import {
  Button,
  IconClose,
  IconPlus,
  IconRefresh,
  Input,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import {
  type ExploreFilterClause,
  FILTER_OPERATOR_LABELS,
  type FilterOperator,
  getOperatorsForProperty,
  isUnaryFilterOperator,
  MAX_ORDER_BY_COUNT,
  parseFilterInputValue,
  type ResolvedPropertyMeta,
} from '../model/exploreQuery';
import styles from '../ExplorePage.module.css';

export interface DrawerFilterControlsProps {
  readonly leadingMeta?: ReactElement | null;
  readonly filterableProperties: readonly ResolvedPropertyMeta[];
  readonly sortableProperties: readonly ResolvedPropertyMeta[];
  readonly filters: readonly ExploreFilterClause[];
  readonly orderBy: readonly ObjectOrder[];
  readonly businessTimezone: string | null;
  readonly loading: boolean;
  readonly onAddFilter: (clause: ExploreFilterClause) => void;
  readonly onChangeOrderBy: (next: ObjectOrder[]) => void;
  readonly onRefresh: () => void;
  readonly extraAction?: ReactElement;
}

const DIRECTION_OPTIONS: readonly SelectOption<'asc' | 'desc'>[] = [
  { value: 'asc', label: '升序 ↑' },
  { value: 'desc', label: '降序 ↓' },
];

const BOOLEAN_VALUE_OPTIONS: readonly SelectOption<'true' | 'false'>[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
];

/** 渲染抽屉内联展开式筛选、排序与刷新控制条，全部表单留在抽屉焦点域内。 */
export function DrawerFilterControls({
  leadingMeta,
  filterableProperties,
  sortableProperties,
  filters,
  orderBy,
  businessTimezone,
  loading,
  onAddFilter,
  onChangeOrderBy,
  onRefresh,
  extraAction,
}: DrawerFilterControlsProps): ReactElement {
  const [activePanel, setActivePanel] = useState<'none' | 'filter' | 'sort'>('none');
  const [selectedPropApi, setSelectedPropApi] = useState<string>('');
  const [selectedOp, setSelectedOp] = useState<FilterOperator>('eq');
  const [rawValue, setRawValue] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (filterableProperties.length === 0) {
      setSelectedPropApi('');
      return;
    }
    const stillValid = filterableProperties.some((item) => item.apiName === selectedPropApi);
    if (!stillValid) {
      const first = filterableProperties[0];
      setSelectedPropApi(first.apiName);
      setSelectedOp(getOperatorsForProperty(first)[0] ?? 'eq');
      setRawValue('');
      setFormError(null);
    }
  }, [filterableProperties, selectedPropApi]);

  const activeProp = useMemo(
    () => filterableProperties.find((item) => item.apiName === selectedPropApi) ?? null,
    [filterableProperties, selectedPropApi],
  );

  const operatorOptions = useMemo<SelectOption<FilterOperator>[]>(() => {
    if (!activeProp) {
      return [];
    }
    return getOperatorsForProperty(activeProp).map((op) => ({
      value: op,
      label: FILTER_OPERATOR_LABELS[op],
    }));
  }, [activeProp]);

  const filterPropertyOptions = useMemo<SelectOption<string>[]>(
    () =>
      filterableProperties.map((prop) => ({
        value: prop.apiName,
        label: prop.unitFixed ? `${prop.name}（${prop.unitFixed}）` : prop.name,
      })),
    [filterableProperties],
  );

  const oneOfOptions = useMemo<SelectOption<string>[]>(() => {
    if (!activeProp?.oneOf || activeProp.oneOf.length === 0) {
      return [];
    }
    return activeProp.oneOf.map((option) => ({
      value: option.value,
      label: option.label?.trim() ? `${option.label.trim()} (${option.value})` : option.value,
    }));
  }, [activeProp]);

  const usedSortProperties = useMemo(
    () => new Set(orderBy.map((item) => item.property)),
    [orderBy],
  );

  const canAddSort =
    orderBy.length < MAX_ORDER_BY_COUNT &&
    sortableProperties.some((prop) => !usedSortProperties.has(prop.apiName));

  function handlePropChange(nextPropApi: string | null): void {
    if (!nextPropApi) {
      return;
    }
    setSelectedPropApi(nextPropApi);
    const prop = filterableProperties.find((item) => item.apiName === nextPropApi);
    if (prop) {
      setSelectedOp(getOperatorsForProperty(prop)[0] ?? 'eq');
    }
    setRawValue('');
    setFormError(null);
  }

  function handleFilterSubmit(event: FormEvent): void {
    event.preventDefault();
    if (!activeProp) {
      return;
    }
    if (isUnaryFilterOperator(selectedOp)) {
      onAddFilter({
        id: `${activeProp.apiName}-${selectedOp}-${Date.now()}`,
        property: activeProp.apiName,
        op: selectedOp,
      });
      setActivePanel('none');
      setRawValue('');
      setFormError(null);
      return;
    }
    const parsed = parseFilterInputValue(activeProp, selectedOp, rawValue, businessTimezone);
    if (!parsed.ok) {
      setFormError(parsed.error);
      return;
    }
    onAddFilter({
      id: `${activeProp.apiName}-${selectedOp}-${Date.now()}`,
      property: activeProp.apiName,
      op: selectedOp,
      value: parsed.value,
      displayValue: parsed.displayValue,
    });
    setActivePanel('none');
    setRawValue('');
    setFormError(null);
  }

  function handleAddSortRule(): void {
    const nextProp = sortableProperties.find((prop) => !usedSortProperties.has(prop.apiName));
    if (!nextProp) {
      return;
    }
    onChangeOrderBy([...orderBy, { property: nextProp.apiName, direction: 'asc' }]);
  }

  function handleUpdateSortProperty(index: number, property: string | null): void {
    if (!property) {
      return;
    }
    const next = [...orderBy];
    const current = next[index];
    if (!current) {
      return;
    }
    next[index] = { ...current, property };
    onChangeOrderBy(next);
  }

  function handleUpdateSortDirection(index: number, direction: 'asc' | 'desc' | null): void {
    if (!direction) {
      return;
    }
    const next = [...orderBy];
    const current = next[index];
    if (!current) {
      return;
    }
    next[index] = { ...current, direction };
    onChangeOrderBy(next);
  }

  function handleRemoveSortRule(index: number): void {
    const next = [...orderBy];
    next.splice(index, 1);
    onChangeOrderBy(next);
  }

  const useOneOfSelect =
    Boolean(activeProp?.oneOf?.length) && (selectedOp === 'eq' || selectedOp === 'neq');

  return (
    <div className={styles.drawerFilterWrap}>
      <div className={styles.relToolbar}>
        {leadingMeta && <div className={styles.relToolbarMeta}>{leadingMeta}</div>}
        <div className={styles.relToolbarActions}>
          <Button
            kind={activePanel === 'filter' || filters.length > 0 ? 'secondary' : 'ghost'}
            size="sm"
            disabled={filterableProperties.length === 0}
            aria-expanded={activePanel === 'filter'}
            onClick={() => {
              setFormError(null);
              setActivePanel((prev) => (prev === 'filter' ? 'none' : 'filter'));
            }}
          >
            {filters.length > 0 ? `筛选 (${filters.length})` : '筛选'}
          </Button>

          <Button
            kind={activePanel === 'sort' || orderBy.length > 0 ? 'secondary' : 'ghost'}
            size="sm"
            disabled={sortableProperties.length === 0}
            aria-expanded={activePanel === 'sort'}
            onClick={() => setActivePanel((prev) => (prev === 'sort' ? 'none' : 'sort'))}
          >
            {orderBy.length > 0 ? `排序 (${orderBy.length})` : '排序'}
          </Button>

          <Button
            kind="ghost"
            size="sm"
            icon={IconRefresh}
            loading={loading}
            aria-label="重新查询"
            title="重新查询"
            onClick={onRefresh}
          />

          {extraAction}
        </div>
      </div>

      {activePanel === 'filter' && (
        <form
          className={styles.drawerInlinePanel}
          aria-label="添加关联筛选条件"
          onSubmit={handleFilterSubmit}
        >
          <Select
            size="sm"
            label="属性"
            options={filterPropertyOptions}
            value={selectedPropApi || null}
            onValueChange={handlePropChange}
          />
          <Select
            size="sm"
            label="条件"
            options={operatorOptions}
            value={selectedOp}
            onValueChange={(val) => {
              if (val) {
                setSelectedOp(val);
                setFormError(null);
              }
            }}
          />

          {activeProp && !isUnaryFilterOperator(selectedOp) && (
            <>
              {activeProp.baseType === 'boolean' ? (
                <Select
                  size="sm"
                  label="取值"
                  placeholder="请选择"
                  options={BOOLEAN_VALUE_OPTIONS}
                  value={rawValue === 'true' || rawValue === 'false' ? rawValue : null}
                  onValueChange={(val) => {
                    setRawValue(val ?? '');
                    setFormError(null);
                  }}
                />
              ) : useOneOfSelect ? (
                <Select
                  size="sm"
                  label="取值"
                  placeholder="选择可选值"
                  options={oneOfOptions}
                  value={rawValue || null}
                  onValueChange={(val) => {
                    setRawValue(val ?? '');
                    setFormError(null);
                  }}
                />
              ) : activeProp.baseType === 'date' ? (
                <Input
                  size="sm"
                  label="日期"
                  type="date"
                  value={rawValue}
                  error={formError ?? undefined}
                  onChange={(event) => {
                    setRawValue(event.target.value);
                    setFormError(null);
                  }}
                />
              ) : activeProp.baseType === 'timestamp' ? (
                <div>
                  <Input
                    size="sm"
                    label="时间"
                    type="datetime-local"
                    step="1"
                    value={rawValue}
                    error={formError ?? undefined}
                    onChange={(event) => {
                      setRawValue(event.target.value);
                      setFormError(null);
                    }}
                  />
                  <span className={styles.timezoneLabel}>
                    时区：{businessTimezone || '浏览器本地时区'}
                  </span>
                </div>
              ) : (
                <Input
                  size="sm"
                  label={activeProp.unitFixed ? `取值（${activeProp.unitFixed}）` : '取值'}
                  inputMode={
                    activeProp.baseType === 'integer' || activeProp.baseType === 'decimal'
                      ? 'decimal'
                      : 'text'
                  }
                  value={rawValue}
                  error={formError ?? undefined}
                  onChange={(event) => {
                    setRawValue(event.target.value);
                    setFormError(null);
                  }}
                />
              )}
            </>
          )}

          {formError && (activeProp?.baseType === 'boolean' || useOneOfSelect) && (
            <div role="alert" className={styles.inlineError}>
              {formError}
            </div>
          )}

          <div className={styles.builderActions}>
            <Button kind="ghost" size="sm" onClick={() => setActivePanel('none')}>
              取消
            </Button>
            <Button type="submit" kind="primary" size="sm">
              应用
            </Button>
          </div>
        </form>
      )}

      {activePanel === 'sort' && (
        <div className={styles.drawerInlinePanel} aria-label="关联排序设置">
          {orderBy.map((rule, index) => {
            const rowOptions: SelectOption<string>[] = sortableProperties
              .filter(
                (prop) =>
                  prop.apiName === rule.property || !usedSortProperties.has(prop.apiName),
              )
              .map((prop) => ({
                value: prop.apiName,
                label: prop.name,
              }));
            return (
              <div key={`${rule.property}-${index}`} className={styles.sortRow}>
                <span className={styles.sortIndex}>{index + 1}</span>
                <Select
                  size="sm"
                  aria-label={`第 ${index + 1} 排序属性`}
                  options={rowOptions}
                  value={rule.property}
                  onValueChange={(val) => handleUpdateSortProperty(index, val)}
                />
                <Select
                  size="sm"
                  aria-label={`第 ${index + 1} 排序方向`}
                  options={DIRECTION_OPTIONS}
                  value={rule.direction}
                  onValueChange={(val) => handleUpdateSortDirection(index, val)}
                />
                <Button
                  kind="ghost"
                  size="sm"
                  icon={IconClose}
                  aria-label={`移除第 ${index + 1} 项排序`}
                  onClick={() => handleRemoveSortRule(index)}
                />
              </div>
            );
          })}

          <div className={styles.builderActions}>
            {orderBy.length > 0 && (
              <Button kind="ghost" size="sm" onClick={() => onChangeOrderBy([])}>
                清除排序
              </Button>
            )}
            {canAddSort && (
              <Button kind="secondary" size="sm" icon={IconPlus} onClick={handleAddSortRule}>
                添加排序列
              </Button>
            )}
            <Button kind="ghost" size="sm" onClick={() => setActivePanel('none')}>
              完成
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
