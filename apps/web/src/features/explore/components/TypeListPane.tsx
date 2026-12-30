// 左侧已发布对象类型栏：复用原型 232px 单行紧凑列表，支持域内按词搜索、选中切换与游标续页。
import type { ReactElement, RefObject } from 'react';
import type { DefinitionSummary } from '../../../shared/api/definitions';
import { Button, cx, ErrorNotice, GObject, GSearch, IconClose, Input } from '../../../shared/ui';
import type { ClassifiedReadError } from '../model/exploreQuery';
import styles from '../ExplorePage.module.css';

export interface TypeListPaneProps {
  items: readonly DefinitionSummary[];
  selectedId: string | null;
  search: string;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: ClassifiedReadError | null;
  hiddenOnMobile: boolean;
  searchInputRef?: RefObject<HTMLInputElement | null>;
  onSearchChange: (value: string) => void;
  onClearSearch: () => void;
  onSelect: (item: DefinitionSummary) => void;
  onLoadMore: () => void;
  onRetry: () => void;
}

/** 渲染业务域内的已发布对象类型切换栏。 */
export function TypeListPane({
  items,
  selectedId,
  search,
  loading,
  loadingMore,
  hasMore,
  error,
  hiddenOnMobile,
  searchInputRef,
  onSearchChange,
  onClearSearch,
  onSelect,
  onLoadMore,
  onRetry,
}: TypeListPaneProps): ReactElement {
  const hasSearch = search.trim().length > 0;

  return (
    <aside
      aria-label="已发布对象类型"
      className={cx(styles.typeRail, hiddenOnMobile && styles.typeRailHiddenMobile)}
    >
      <div className={styles.typeSearchBox}>
        <Input
          ref={searchInputRef}
          size="sm"
          leadingIcon={GSearch}
          placeholder="找对象类型"
          aria-label="搜索对象类型"
          value={search}
          wrapperClassName={styles.typeSearchInput}
          onChange={(event) => onSearchChange(event.target.value)}
        />
        {hasSearch && (
          <Button
            kind="ghost"
            size="sm"
            icon={IconClose}
            aria-label="清空类型搜索"
            onClick={onClearSearch}
          />
        )}
      </div>

      {error ? (
        <div className={styles.railState}>
          <ErrorNotice
            message={error.message}
            requestId={error.requestId}
            action={
              <Button kind="secondary" size="sm" onClick={onRetry}>
                重试
              </Button>
            }
          />
        </div>
      ) : loading && items.length === 0 ? (
        <div role="status" className={styles.railState}>
          正在加载对象类型…
        </div>
      ) : items.length === 0 && hasSearch ? (
        <div className={styles.railState}>
          <span>未找到匹配的对象类型</span>
          <Button kind="secondary" size="sm" onClick={onClearSearch}>
            清空搜索
          </Button>
        </div>
      ) : (
        <>
          <ul className={styles.typeList} role="listbox" aria-label="对象类型列表">
            {items.map((item) => {
              const isSelected = item.id === selectedId;
              const isDeprecated = item.status === 'deprecated';

              return (
                <li key={item.id} role="option" aria-selected={isSelected}>
                  <button
                    type="button"
                    className={cx(
                      styles.typeItemButton,
                      isSelected && styles.typeItemButtonActive,
                    )}
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => onSelect(item)}
                  >
                    <GObject size={16} className={styles.typeItemIcon} aria-hidden="true" />
                    <span className={styles.typeItemName}>{item.name}</span>
                    {isDeprecated && (
                      <span className={styles.typeItemDeprecated}>停用</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>

          {hasMore && (
            <div className={styles.railFooter}>
              <Button
                kind="ghost"
                size="sm"
                loading={loadingMore}
                onClick={onLoadMore}
              >
                加载更多
              </Button>
            </div>
          )}
        </>
      )}
    </aside>
  );
}
