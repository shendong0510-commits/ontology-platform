// 选表模式候选键建议与确认区：根据标识字段或列名与样本无空无重复提出建议，仅用户显式确认才选用，绝不覆盖手工选择。
import { type ReactElement, useMemo } from 'react';
import type { DataProfile, SourceColumn } from '../api/dataTables';
import { Button } from '../ui/Button';
import { cx } from '../ui/cx';
import { Select, type SelectOption } from '../ui/Select';
import {
  computeCandidateKeySuggestions,
  getSourceColumnPrimaryKeyEligibility,
} from './tableModel';
import styles from './TablePicker.module.css';

const NO_CANDIDATE_KEY_VALUE = '__none__';

export interface TableCandidateKeyBarProps {
  columns: readonly SourceColumn[];
  profile: DataProfile | null;
  profileLoading: boolean;
  selectedCandidateKey: string | null;
  onSelectCandidateKey: (columnName: string | null) => void;
}

/** 渲染选表模式下的候选键建议与手工选择区，仅用户显式采纳或选择后生效。 */
export function TableCandidateKeyBar({
  columns,
  profile,
  selectedCandidateKey,
  onSelectCandidateKey,
}: TableCandidateKeyBarProps): ReactElement {
  const suggestions = useMemo(
    () => computeCandidateKeySuggestions(columns, profile),
    [columns, profile],
  );

  const supportedColumnOptions = useMemo<SelectOption<string>[]>(() => {
    const items: SelectOption<string>[] = [
      { value: NO_CANDIDATE_KEY_VALUE, label: '暂不指定候选键' },
    ];
    for (const column of columns) {
      if (!column.supported) {
        continue;
      }
      const keyEligibility = getSourceColumnPrimaryKeyEligibility(column);
      items.push({
        value: column.name,
        label: column.name,
        disabled: !keyEligibility.eligible,
        description: !keyEligibility.eligible
          ? `${column.nativeType} · ${keyEligibility.reason ?? '不可作主键'}`
          : column.identifier
            ? `${column.nativeType} · 表标识字段`
            : column.nativeType,
      });
    }
    return items;
  }, [columns]);

  return (
    <section
      aria-label="候选键确认"
      className={styles.candidateKeyBox}
      data-testid="table-candidate-key-bar"
    >
      <div className={styles.candidateKeyHeader}>
        <h4 className={styles.sectionTitle}>候选键</h4>

        <div className={styles.candidateKeyControl}>
          <Select
            size="sm"
            aria-label="手动指定候选键列"
            options={supportedColumnOptions}
            value={selectedCandidateKey ?? NO_CANDIDATE_KEY_VALUE}
            onValueChange={(nextValue) => {
              onSelectCandidateKey(
                !nextValue || nextValue === NO_CANDIDATE_KEY_VALUE ? null : nextValue,
              );
            }}
          />
        </div>
      </div>

      {suggestions.length > 0 && (
        <ul className={styles.suggestionList} aria-label="系统建议的候选键">
          {suggestions.map((suggestion) => {
            const isSelected = selectedCandidateKey === suggestion.columnName;
            return (
              <li
                key={suggestion.columnName}
                className={cx(
                  styles.suggestionItem,
                  isSelected && styles.suggestionItemSelected,
                )}
              >
                <div className={styles.suggestionInfo}>
                  <div className={styles.suggestionTitleRow}>
                    <code className={styles.colNameCode}>{suggestion.columnName}</code>
                    <span className={styles.suggestionType}>{suggestion.nativeType}</span>
                    <span
                      className={cx(
                        styles.suggestionBasis,
                        suggestion.hasSampleAnomaly && styles.suggestionBasisWarn,
                      )}
                    >
                      {suggestion.basisLabel}
                    </span>
                  </div>
                </div>
                <Button
                  kind={isSelected ? 'primary' : 'secondary'}
                  size="sm"
                  onClick={() => {
                    onSelectCandidateKey(isSelected ? null : suggestion.columnName);
                  }}
                >
                  {isSelected ? '已选用' : '采纳'}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
