// 数据表发布依赖展示区：独立加载映射关系，如实区分可见依赖、已被其他分组使用与暂不可查状态，绝不虚称未使用。
import type { ReactElement } from 'react';
import { shouldIgnoreReadError, toUiError } from '../api/accessApi';
import type { DataMappings, TableMapping } from '../api/dataTables';
import { Button } from '../ui/Button';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { StatusDot } from '../ui/StatusDot';
import styles from './TablePicker.module.css';

export interface TableMappingsSectionProps {
  mappings: DataMappings | null;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  highlightedDefinitionId?: string | null;
  openingDefinitionId?: string | null;
  onOpenMappingDefinition?: (mapping: TableMapping) => void;
  onToggleHighlightDefinition?: (mapping: TableMapping) => void;
}

/** 渲染单张数据表的发布依赖；hidden 显示“已被其他分组使用”，available=false 简洁说明暂不可查。 */
export function TableMappingsSection({
  mappings,
  isLoading,
  error,
  onRetry,
  highlightedDefinitionId = null,
  openingDefinitionId = null,
  onOpenMappingDefinition,
  onToggleHighlightDefinition,
}: TableMappingsSectionProps): ReactElement {
  const parsedError =
    error && !shouldIgnoreReadError(error)
      ? toUiError(error, '无法查询发布依赖关系，请稍后重试。')
      : null;

  return (
    <section aria-label="发布依赖" className={styles.detailSection}>
      {isLoading ? (
        <p role="status" className={styles.mutedNote}>
          正在查询发布依赖…
        </p>
      ) : parsedError ? (
        <ErrorNotice
          message={parsedError.message}
          requestId={parsedError.requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={onRetry}>
              重试
            </Button>
          }
        />
      ) : !mappings ? (
        <p className={styles.mutedNote}>暂无依赖查询结果。</p>
      ) : !mappings.available ? (
        <div className={styles.mappingNoticeBox} data-mappings-state="unavailable">
          <StatusDot tone="idle" label="发布依赖暂不可查" />
          <p className={styles.mappingNoticeText}>无法判断是否已被定义使用。</p>
        </div>
      ) : mappings.items.length === 0 && !mappings.hidden ? (
        <p className={styles.mutedNote} data-mappings-state="unused">
          当前发布未使用此表。
        </p>
      ) : (
        <div className={styles.mappingsStack} data-mappings-state="used">
          {mappings.items.length > 0 && (
            <ul className={styles.mappingList} aria-label="使用此表的定义列表">
              {mappings.items.map((item) => {
                const isHighlighted = highlightedDefinitionId === item.definitionId;
                const isOpening = openingDefinitionId === item.definitionId;
                return (
                  <li key={item.definitionId} className={styles.mappingItem}>
                    <div className={styles.mappingItemHeader}>
                      <span className={styles.mappingName}>{item.name}</span>
                      <div className={styles.mappingItemActions}>
                        {onOpenMappingDefinition && (
                          <button
                            type="button"
                            className={styles.inlineLinkBtn}
                            disabled={Boolean(openingDefinitionId)}
                            data-testid={`table-mappings-tab-open-${item.definitionId}`}
                            onClick={() => onOpenMappingDefinition(item)}
                          >
                            {isOpening ? '打开中…' : '打开定义'}
                          </button>
                        )}
                        {item.columns.length > 0 && onToggleHighlightDefinition && (
                          <button
                            type="button"
                            className={styles.inlineLinkBtn}
                            onClick={() => onToggleHighlightDefinition(item)}
                          >
                            {isHighlighted ? '查看已高亮列' : '在列结构中对照'}
                          </button>
                        )}
                      </div>
                    </div>
                    {item.columns.length > 0 && (
                      <ul className={styles.mappingColumnList} aria-label={`${item.name} 引用的列`}>
                        {item.columns.map((columnName) => (
                          <li key={columnName} className={styles.mappingColumnChip}>
                            {columnName}
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {mappings.hidden && (
            <div className={styles.mappingNoticeBox} data-mappings-hidden="true">
              <StatusDot tone="info" label="已被其他分组使用" />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
