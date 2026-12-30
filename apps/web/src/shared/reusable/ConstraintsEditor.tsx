// 通用值约束编辑器：支持可选值（含显示名）、字符串上下界范围、无锚点正则，以及值类型小数位。
import { type ReactElement } from 'react';
import type {
  AllowedValues,
  PropertyBaseType,
  PropertyConstraints,
  ValueRange,
} from '../api/reusable';
import { Button, IconPlus, Input } from '../ui';
import { validatePatternConstraint } from './reusableModel';
import styles from './ReusableShared.module.css';

export interface ConstraintsEditorProps {
  baseType: PropertyBaseType | '';
  oneOf: AllowedValues;
  range: ValueRange | undefined;
  pattern: string;
  /** 仅值类型编辑小数时显示 scale；对象属性本地约束不传此项。 */
  showScale?: boolean;
  scale?: string;
  onScaleChange?: (next: string) => void;
  disabled?: boolean;
  /** 当对象属性继承值类型或共享属性时提示叠加收窄边界。 */
  inheritedHint?: string | null;
  onOneOfChange: (next: AllowedValues) => void;
  onRangeChange: (next: ValueRange | undefined) => void;
  onPatternChange: (next: string) => void;
}

function getRangePlaceholders(baseType: PropertyBaseType | ''): {
  title: string;
  min: string;
  max: string;
} {
  if (baseType === 'string') {
    return { title: '文本长度范围（含端点）', min: '最小长度，如 1', max: '最大长度，如 64' };
  }
  if (baseType === 'integer' || baseType === 'decimal') {
    return { title: '数值范围（含端点）', min: '最小值，如 0', max: '最大值，如 100' };
  }
  if (baseType === 'date') {
    return { title: '日期范围（含端点）', min: '如 2020-01-01', max: '如 2099-12-31' };
  }
  if (baseType === 'timestamp') {
    return {
      title: '时间范围（ISO 8601，含端点）',
      min: '如 2020-01-01T00:00:00Z',
      max: '如 2099-12-31T23:59:59Z',
    };
  }
  return { title: '取值范围（含端点）', min: '下限', max: '上限' };
}

/** 渲染值约束表单控件（oneOf、range、pattern 与可选 scale），供值类型与对象属性共用。 */
export function ConstraintsEditor({
  baseType,
  oneOf,
  range,
  pattern,
  showScale = false,
  scale = '',
  onScaleChange,
  disabled = false,
  inheritedHint = null,
  onOneOfChange,
  onRangeChange,
  onPatternChange,
}: ConstraintsEditorProps): ReactElement {
  const supportsRange = baseType !== 'boolean';
  const supportsPattern = !baseType || baseType === 'string';
  const rangeMeta = getRangePlaceholders(baseType);
  const patternError = supportsPattern ? validatePatternConstraint(pattern) : null;

  const scaleTrimmed = scale.trim();
  const scaleError =
    showScale && baseType === 'decimal' && scaleTrimmed
      ? !/^\d+$/.test(scaleTrimmed)
        ? '小数位须为非负整数。'
        : undefined
      : undefined;

  return (
    <div className={styles.stack}>
      {inheritedHint && <p className={styles.note}>{inheritedHint}</p>}

      {showScale && baseType === 'decimal' && onScaleChange && (
        <div className={styles.row}>
          <Input
            name="scale"
            data-field="scale"
            label="小数位数"
            disabled={disabled}
            placeholder="非负整数，如 2"
            value={scale}
            error={scaleError}
            onChange={(event) => onScaleChange(event.target.value)}
          />
          {scale && !disabled && (
            <Button size="sm" kind="ghost" onClick={() => onScaleChange('')}>
              清除
            </Button>
          )}
        </div>
      )}

      {/* 可选值列表（规范文本 + 可选显示名） */}
      {(!disabled || oneOf.length > 0) && (
        <div className={styles.subBox} data-field="oneOf">
          <div className={styles.subHeader}>
            <span className={styles.subTitle}>可选值清单</span>
            {!disabled && (
              <Button
                size="sm"
                kind="secondary"
                icon={IconPlus}
                data-testid="constraints-add-oneof"
                onClick={() => onOneOfChange([...oneOf, { value: '' }])}
              >
                添加可选值
              </Button>
            )}
          </div>

          {oneOf.length > 0 && (
            <div className={styles.oneOfList}>
              {oneOf.map((entry, idx) => (
                <div key={`oneof-${idx}`} className={styles.oneOfRow}>
                  <Input
                    size="sm"
                    name={`oneOf-${idx}-value`}
                    label={idx === 0 ? '存储值（文本）' : undefined}
                    aria-label={`可选值 ${idx + 1} 存储值`}
                    disabled={disabled}
                    placeholder="规范文本值"
                    value={entry.value}
                    onChange={(event) => {
                      const nextVal = event.target.value;
                      onOneOfChange(
                        oneOf.map((item, i) => (i === idx ? { ...item, value: nextVal } : item)),
                      );
                    }}
                  />
                  <Input
                    size="sm"
                    name={`oneOf-${idx}-label`}
                    label={idx === 0 ? '显示名' : undefined}
                    aria-label={`可选值 ${idx + 1} 显示名`}
                    disabled={disabled}
                    placeholder="展示名称"
                    value={entry.label ?? ''}
                    onChange={(event) => {
                      const nextLabel = event.target.value;
                      onOneOfChange(
                        oneOf.map((item, i) =>
                          i === idx
                            ? { value: item.value, ...(nextLabel ? { label: nextLabel } : {}) }
                            : item,
                        ),
                      );
                    }}
                  />
                  {!disabled && (
                    <Button
                      size="sm"
                      kind="ghost"
                      onClick={() => onOneOfChange(oneOf.filter((_, i) => i !== idx))}
                    >
                      移除
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 范围约束（字符串上下界） */}
      {supportsRange && (
        <div className={styles.subBox}>
          <span className={styles.subTitle}>{rangeMeta.title}</span>
          <div className={styles.twoCol}>
            <Input
              size="sm"
              name="rangeMin"
              data-field="rangeMin"
              label="下限"
              disabled={disabled}
              placeholder={rangeMeta.min}
              value={range?.min ?? ''}
              onChange={(event) => {
                const min = event.target.value;
                const max = range?.max ?? '';
                onRangeChange(min || max ? { ...(min ? { min } : {}), ...(max ? { max } : {}) } : undefined);
              }}
            />
            <Input
              size="sm"
              name="rangeMax"
              data-field="rangeMax"
              label="上限"
              disabled={disabled}
              placeholder={rangeMeta.max}
              value={range?.max ?? ''}
              onChange={(event) => {
                const max = event.target.value;
                const min = range?.min ?? '';
                onRangeChange(min || max ? { ...(min ? { min } : {}), ...(max ? { max } : {}) } : undefined);
              }}
            />
          </div>
        </div>
      )}

      {/* 无锚点整值正则（仅文本适用） */}
      {supportsPattern && (
        <div className={styles.row}>
          <Input
            name="pattern"
            data-field="pattern"
            label="正则表达式（整值匹配，省略 ^ $）"
            monospace
            disabled={disabled}
            placeholder="例如 [A-Z0-9]{4,16}"
            value={pattern}
            error={patternError ?? undefined}
            onChange={(event) => onPatternChange(event.target.value)}
          />
          {pattern && !disabled && (
            <Button size="sm" kind="ghost" onClick={() => onPatternChange('')}>
              清除
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** 从 PropertyConstraints 拆出供受控编辑器使用的三项状态。 */
export function extractConstraintsState(constraints: PropertyConstraints | undefined): {
  oneOf: AllowedValues;
  range: ValueRange | undefined;
  pattern: string;
} {
  return {
    oneOf: constraints?.oneOf ? constraints.oneOf.map((e) => ({ ...e })) : [],
    range: constraints?.range ? { ...constraints.range } : undefined,
    pattern: constraints?.pattern ?? '',
  };
}
