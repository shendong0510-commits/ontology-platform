import { Button, FormGroup, HTMLSelect, Switch } from '@blueprintjs/core';
import { isSemanticRole, roleProblems, semanticRoles, withRole, withSearchable } from '@/lib/model/semanticRoles';
import type { Property } from '@/lib/model/types';
import { semanticRoleText as text } from '@/lib/text/semanticRoleText';

/**
 * 属性的语义角色。不适用或已被别的属性占用的角色不能选，括注说明原因。
 * 已选的角色因改类型等原因不再成立时保留原值，就地说明并可一键清除；能否发布以服务端校验为准。
 */
export function SemanticRolePicker({
  prop,
  siblings,
  field,
  issue,
  onChange,
}: {
  prop: Property;
  /** 同一对象类型的全部属性，按当前顺序。 */
  siblings: Property[];
  field: string;
  /** 从检查结果定位过来时，服务端的原话。 */
  issue?: string;
  onChange: (value: Property) => void;
}) {
  const id = prop.rid + '-semantic-role';
  const role = prop.semanticRole;
  const messages = issue
    ? [issue]
    : role
      ? roleProblems(role, prop, siblings).map(problem => text.problem(role, problem, prop.dataType))
      : [];
  const helper = messages.length ? (
    <span className="semantic-role-problem" role="alert">
      {messages.join(' ')}
      <Button small variant="minimal" intent="danger" onClick={() => onChange(withRole(prop, ''))}>
        {text.clear}
      </Button>
    </span>
  ) : role ? (
    text.hints[role]
  ) : undefined;
  return (
    <FormGroup
      className="semantic-role-picker"
      label={text.label}
      labelFor={id}
      helperText={helper}
      intent={messages.length ? 'danger' : 'none'}
    >
      <HTMLSelect
        id={id}
        data-field={field}
        value={role ?? ''}
        onChange={event => {
          const next = event.target.value;
          onChange(withRole(prop, isSemanticRole(next) ? next : ''));
        }}
        options={[
          { value: '', label: text.none },
          ...semanticRoles.map(option => {
            // 当前已选的一项总能显示和保留，问题写在下方。
            const blocked = option === role ? undefined : roleProblems(option, prop, siblings)[0];
            return {
              value: option,
              label: blocked ? `${text.roles[option]}（${text.blocked(blocked)}）` : text.roles[option],
              disabled: !!blocked,
            };
          }),
        ]}
      />
    </FormGroup>
  );
}

/**
 * 对象检索和 Agent 能否按这个属性找到对象。主键和标题总能找到，只显示不让改。
 * 已开启的属性改成非文本后仍可关闭，原因写在下方。
 */
export function SearchableSwitch({
  prop,
  always,
  field,
  issue,
  onChange,
}: {
  prop: Property;
  /** 主键或标题。 */
  always: boolean;
  field: string;
  issue?: string;
  onChange: (value: Property) => void;
}) {
  const textual = prop.dataType.base === 'string';
  const on = !!prop.searchable;
  const problem = issue ?? (on && !textual ? text.searchable.textOnly : undefined);
  return (
    <FormGroup
      className="searchable-switch"
      label={text.searchable.label}
      labelFor={prop.rid + '-searchable'}
      helperText={
        problem ?? (always ? text.searchable.always : textual ? text.searchable.hint : text.searchable.textOnly)
      }
      intent={problem ? 'danger' : 'none'}
    >
      <Switch
        id={prop.rid + '-searchable'}
        data-field={field}
        checked={always || on}
        disabled={always || (!on && !textual)}
        onChange={event => onChange(withSearchable(prop, event.currentTarget.checked))}
      />
    </FormGroup>
  );
}
