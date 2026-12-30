// 筛选与多列排序栏：按有权可见属性的基础类型构造服务端 where 条件与最多三列 orderBy 排序。
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import type { ObjectOrder } from '../../../shared/api/objects';
import {
  Button,
  cx,
  IconClose,
  IconPlus,
  IconRefresh,
  Input,
  Popover,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import {
  type ExploreFilterClause,
  FILTER_OPERATOR_LABELS,
  type FilterOperator,
  formatFilterChipText,
  getOperatorsForProperty,
  isUnaryFilterOperator,
  MAX_ORDER_BY_COUNT,
  parseFilterInputValue,
  type ResolvedPropertyMeta,
} from '../model/exploreQuery';
import styles from '../ExplorePage.module.css';

export interface ObjectFilterControlsProps {
  filterableProperties: readonly ResolvedPropertyMeta[];
  sortableProperties: readonly ResolvedPropertyMeta[];
  filters: readonly ExploreFilterClause[];
  orderBy: readonly ObjectOrder[];
  businessTimezone: string | null;
  loading: boolean;
  onAddFilter: (clause: ExploreFilterClause) => void;
  onChangeOrderBy: (next: ObjectOrder[]) => void;
  onRefresh: () => void;
}

export interface ObjectFilterChipsProps {
  propertyByApiName: ReadonlyMap<string, ResolvedPropertyMeta>;
  filters: readonly ExploreFilterClause[];
  orderBy: readonly ObjectOrder[];
  onRemoveFilter: (id: string) => void;
  onClearFilters: () => void;
  onChangeOrderBy: (next: ObjectOrder[]) => void;
}

const DIRECTION_OPTIONS: readonly SelectOption<'asc' | 'desc'>[] = [
  { value: 'asc', label: '升序 ↑' },
  { value: 'desc', label: '降序 ↓' },
];

const BOOLEAN_VALUE_OPTIONS: readonly SelectOption<'true' | 'false'>[] = [
  { value: 'true', label: '是' },
  { value: 'false', label: '否' },
];

/** 渲染内联于标题行的按需筛选、多列排序与刷新入口，常态不额外占一整行工具条。 */
export function ObjectFilterControls({
  filterableProperties,
  sortableProperties,
  filters,
  orderBy,
  businessTimezone,
  loading,
  onAddFilter,
  onChangeOrderBy,
  onRefresh,
}: ObjectFilterControlsProps): ReactElement {
  const [filterOpen, setFilterOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);

  const [selectedPropApi, setSelectedPropApi] = useState<string>('');
  const [selectedOp, setSelectedOp] = useState<FilterOperator>('eq');
  const [rawValue, setRawValue] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // 可筛选属性变化时同步默认选中属性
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

  function handlePropChange(nextPropApi: string | null): void {
    if (!nextPropApi) {
      return;
    }
    setSelectedPropApi(nextPropApi);
    const prop = filterableProperties.find((item) => item.apiName === nextPropApi);
    if (prop) {
      const ops = getOperatorsForProperty(prop);
      setSelectedOp(ops[0] ?? 'eq');
    }
    setRawValue('');
    setFormError(null);
  }

  function handleOpChange(nextOp: FilterOperator | null): void {
    if (!nextOp) {
      return;
    }
    setSelectedOp(nextOp);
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
      setFilterOpen(false);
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
    setFilterOpen(false);
    setRawValue('');
    setFormError(null);
  }

  const usedSortProperties = useMemo(
    () => new Set(orderBy.map((item) => item.property)),
    [orderBy],
  );

  const canAddSort =
    orderBy.length < MAX_ORDER_BY_COUNT &&
    sortableProperties.some((prop) => !usedSortProperties.has(prop.apiName));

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
    <div className={styles.headToolGroup}>
      <Popover
        open={filterOpen}
        onOpenChange={(nextOpen) => {
          setFilterOpen(nextOpen);
          if (nextOpen) {
            setFormError(null);
          }
        }}
        trigger={
          <Button
            kind={filters.length > 0 ? 'secondary' : 'ghost'}
            size="sm"
            disabled={filterableProperties.length === 0}
          >
            {filters.length > 0 ? `筛选 (${filters.length})` : '筛选'}
          </Button>
        }
        title="添加筛选条件"
        showClose
        closeLabel="关闭筛选窗口"
        className={styles.builderPopover}
      >
            <form className={styles.builderForm} onSubmit={handleFilterSubmit}>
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
                onValueChange={handleOpChange}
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

              {formError &&
                (activeProp?.baseType === 'boolean' || useOneOfSelect) && (
                  <div role="alert" className={styles.inlineError}>
                    {formError}
                  </div>
                )}

              <div className={styles.builderActions}>
                <Button kind="ghost" size="sm" onClick={() => setFilterOpen(false)}>
                  取消
                </Button>
                <Button type="submit" kind="primary" size="sm">
                  应用
                </Button>
              </div>
            </form>
          </Popover>

          <Popover
            open={sortOpen}
            onOpenChange={setSortOpen}
            trigger={
              <Button
                kind={orderBy.length > 0 ? 'secondary' : 'ghost'}
                size="sm"
                disabled={sortableProperties.length === 0}
              >
                {orderBy.length > 0 ? `排序 (${orderBy.length})` : '排序'}
              </Button>
            }
            title="排序设置"
            showClose
            closeLabel="关闭排序窗口"
            className={styles.sortPopover}
          >
            <div className={styles.builderForm}>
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
                  <Button
                    kind="ghost"
                    size="sm"
                    onClick={() => {
                      onChangeOrderBy([]);
                    }}
                  >
                    清除排序
                  </Button>
                )}
                {canAddSort && (
                  <Button
                    kind="secondary"
                    size="sm"
                    icon={IconPlus}
                    onClick={handleAddSortRule}
                  >
                    添加排序列
                  </Button>
                )}
              </div>
            </div>
          </Popover>

      <Button
        kind="ghost"
        size="sm"
        icon={IconRefresh}
        loading={loading}
        aria-label="重新查询"
        title="重新查询"
        onClick={onRefresh}
      />
    </div>
  );
}

/** 仅在存在生效筛选或排序条件时渲染紧凑条件标签行，无条件时不占空间。 */
export function ObjectFilterChips({
  propertyByApiName,
  filters,
  orderBy,
  onRemoveFilter,
  onClearFilters,
  onChangeOrderBy,
}: ObjectFilterChipsProps): ReactElement | null {
  if (filters.length === 0 && orderBy.length === 0) {
    return null;
  }

  function handleRemoveSortRule(index: number): void {
    const next = [...orderBy];
    next.splice(index, 1);
    onChangeOrderBy(next);
  }

  return (
    <div className={styles.chipsRow} aria-label="当前筛选与排序条件">
      {filters.map((clause) => {
        const prop = propertyByApiName.get(clause.property);
        const label = formatFilterChipText(clause, prop);
        return (
          <span key={clause.id} className={styles.chip}>
            <span>{label}</span>
            <button
              type="button"
              className={styles.chipRemoveBtn}
              aria-label={`移除筛选 ${label}`}
              onClick={() => onRemoveFilter(clause.id)}
            >
              <IconClose size={12} />
            </button>
          </span>
        );
      })}

      {orderBy.map((rule, index) => {
        const prop = propertyByApiName.get(rule.property);
        const propName = prop?.name ?? rule.property;
        const dirText = rule.direction === 'asc' ? '↑' : '↓';
        const prefix = orderBy.length > 1 ? `${index + 1}. ` : '';
        return (
          <span key={`${rule.property}-${rule.direction}`} className={cx(styles.chip, styles.chipSort)}>
            <span>
              排序 {prefix}
              {propName} {dirText}
            </span>
            <button
              type="button"
              className={styles.chipRemoveBtn}
              aria-label={`移除排序 ${propName}`}
              onClick={() => handleRemoveSortRule(index)}
            >
              <IconClose size={12} />
            </button>
          </span>
        );
      })}

      {filters.length > 0 && (
        <Button kind="ghost" size="sm" onClick={onClearFilters}>
          清空筛选
        </Button>
      )}
    </div>
  );
}
