import { HTMLSelect, InputGroup } from '@blueprintjs/core';
import type { ActionParameter } from '@/lib/api/actionsApi';
import { actionText as text } from '@/lib/text/uiText';
import { codeLabel } from '@/lib/text/valueLabels';

/** 按参数类型给出输入框：可选值和是否用下拉，日期时间用选择器，多值用逗号分隔。 */
export function ValueInput({
  id,
  param,
  value,
  invalid,
  onChange,
}: {
  id: string;
  param: ActionParameter;
  value: string;
  invalid?: boolean;
  onChange: (value: string) => void;
}) {
  const { base, array } = param.dataType;
  const allowed = param.validation?.allowedValues;
  if (allowed?.length && !array)
    return (
      <HTMLSelect
        id={id}
        fill
        value={value}
        onChange={event => onChange(event.target.value)}
        options={[
          { value: '', label: param.required ? '—' : text.optional },
          ...allowed.map(item => ({ value: String(item), label: codeLabel(item, param.valueLabels) })),
        ]}
      />
    );
  if (base === 'boolean' && !array)
    return (
      <HTMLSelect
        id={id}
        fill
        value={value}
        onChange={event => onChange(event.target.value)}
        options={[
          { value: '', label: '—' },
          { value: 'true', label: text.yes },
          { value: 'false', label: text.no },
        ]}
      />
    );
  return (
    <InputGroup
      id={id}
      value={value}
      onChange={event => onChange(event.target.value)}
      autoComplete="off"
      intent={invalid ? 'danger' : 'none'}
      type={
        array
          ? 'text'
          : base === 'date'
            ? 'date'
            : base === 'timestamp'
              ? 'datetime-local'
              : ['integer', 'double'].includes(base)
                ? 'number'
                : 'text'
      }
      step={!array && base === 'timestamp' ? 1 : undefined}
      placeholder={array ? text.manyValues : undefined}
    />
  );
}
