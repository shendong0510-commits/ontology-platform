// 通用分组标签编辑器：维护主标签（用于列表分段，默认“未分组”）与辅助标签（用于同域筛选）。
import { type ReactElement, useState } from 'react';
import type { DefinitionLabels } from '../api/reusable';
import { Button, Input } from '../ui';
import { normalizeDefinitionLabels } from './reusableModel';
import styles from './ReusableShared.module.css';

export interface LabelsEditorProps {
  value: DefinitionLabels | undefined;
  disabled?: boolean;
  onChange: (next: DefinitionLabels | undefined) => void;
}

/** 渲染主标签与辅助标签编辑区，供对象类型、链接类型与可复用定义统一复用。 */
export function LabelsEditor({
  value,
  disabled = false,
  onChange,
}: LabelsEditorProps): ReactElement {
  const [otherInput, setOtherInput] = useState('');
  const primary = value?.primary ?? '';
  const others = value?.others ?? [];

  function handlePrimaryChange(nextPrimary: string): void {
    onChange(
      normalizeDefinitionLabels({
        primary: nextPrimary,
        others,
      }),
    );
  }

  function handleAddOther(): void {
    const trimmed = otherInput.trim();
    if (!trimmed) {
      return;
    }
    if (trimmed === primary.trim() || others.includes(trimmed)) {
      setOtherInput('');
      return;
    }
    onChange(
      normalizeDefinitionLabels({
        primary,
        others: [...others, trimmed],
      }),
    );
    setOtherInput('');
  }

  function handleRemoveOther(target: string): void {
    onChange(
      normalizeDefinitionLabels({
        primary,
        others: others.filter((item) => item !== target),
      }),
    );
  }

  return (
    <div className={styles.stack} data-field="labels">
      <div className={styles.row}>
        <Input
          name="primaryLabel"
          data-field="primaryLabel"
          label="主标签"
          disabled={disabled}
          placeholder="留空归入“未标记”"
          value={primary}
          onChange={(event) => handlePrimaryChange(event.target.value)}
        />
        {primary.trim() && !disabled && (
          <Button size="sm" kind="ghost" onClick={() => handlePrimaryChange('')}>
            清除
          </Button>
        )}
      </div>

      <div className={styles.stack}>
        <div className={styles.row}>
          <Input
            name="otherLabels"
            label="辅助标签"
            disabled={disabled}
            placeholder="输入标签后点击添加或按回车"
            value={otherInput}
            onChange={(event) => setOtherInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                handleAddOther();
              }
            }}
          />
          <Button
            size="sm"
            kind="secondary"
            disabled={disabled || !otherInput.trim()}
            onClick={handleAddOther}
          >
            添加标签
          </Button>
        </div>

        {others.length > 0 && (
          <div className={styles.chips}>
            {others.map((tag) => (
              <span key={tag} className={styles.chip}>
                <span>{tag}</span>
                {!disabled && (
                  <button
                    type="button"
                    className={styles.chipRemove}
                    aria-label={`移除辅助标签 ${tag}`}
                    onClick={() => handleRemoveOther(tag)}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
