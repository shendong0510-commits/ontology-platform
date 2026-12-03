import { Button, ButtonGroup, Icon } from '@blueprintjs/core';
import { resourceLabel } from '@/lib/text/displayLabels';
import { foreignKeyEnd, relationForm, type RelationForm } from '@/lib/model/relationForm';
import { TypeMark } from './TypeMark';
import { typeColor } from '@/lib/model/typeColor';
import type { Binding, Resource } from '@/lib/model/types';
import { relationText as text } from '@/lib/text/uiText';
import '@/kit/relation.css';

type Row = { name: string; role: 'pk' | 'fk' | 'link' | 'plain'; pending?: boolean };

function TableCard({
  title,
  api,
  color,
  icon,
  rows,
  join,
}: {
  title: string;
  api?: string;
  color?: string;
  icon?: string;
  rows: Row[];
  join?: boolean;
}) {
  return (
    <div className={`rel-table${join ? ' is-join' : ''}`}>
      <header>
        {join ? <Icon icon="th" size={14} /> : <TypeMark color={color} icon={icon} />}
        <strong title={title}>{title}</strong>
        {api && <code>{api}</code>}
      </header>
      <ul>
        {rows.map((row, index) => (
          <li key={index} className={row.pending ? 'is-pending' : row.role === 'link' ? 'is-link' : undefined}>
            <span>
              {row.role === 'pk' ? text.pk : row.role === 'fk' ? text.fk : row.role === 'link' ? text.leg : ''}
            </span>
            <code>{row.name}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 两端用鸦脚线表示：单竖线是“一”，三叉是“多”。 */
function Line({ left, right }: { left: 'one' | 'many'; right: 'one' | 'many' }) {
  const end = (kind: 'one' | 'many', x: number, dir: 1 | -1) =>
    kind === 'one' ? (
      <path d={`M${x + dir * 10} 4v16`} />
    ) : (
      <path d={`M${x + dir * 14} 12L${x} 4M${x + dir * 14} 12L${x} 20`} />
    );
  return (
    <svg className="rel-line" viewBox="0 0 96 24" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 12H96" />
      {end(left, 0, 1)}
      {end(right, 96, -1)}
    </svg>
  );
}

/** 用表的形式画出关系：外键画两张表，多对多画出中间的关联表。没有挂接时列名显示为待选。 */
export function RelationDiagram({
  link,
  all,
  binding,
  assetName,
}: {
  link: Resource;
  all: Resource[];
  binding?: Binding;
  assetName?: string;
}) {
  const form = relationForm(link);
  const typeOf = (apiName?: string) => all.find(doc => doc.kind === 'objectType' && doc.apiName === apiName);
  const source = typeOf(link.source),
    target = typeOf(link.target);
  // 一对一的外键端在挂接里指定，其余由“多”的一端决定。
  const owner = (form === 'oneToOne' && binding?.foreignKey?.end) || foreignKeyEnd(form);
  const foreignKey = binding?.mode === 'foreignKey' ? binding.foreignKey?.property : undefined;
  const keyRow = (type?: Resource): Row => ({
    name: type?.primaryKey ?? text.pickType,
    role: 'pk',
    pending: !type?.primaryKey,
  });
  const card = (type: Resource | undefined, apiName: string | undefined, hasForeignKey: boolean) => (
    <TableCard
      title={type ? resourceLabel(type) : apiName || text.pickType}
      api={apiName}
      color={type && typeColor(type.apiName, all)}
      icon={type?.icon}
      rows={[
        keyRow(type),
        ...(hasForeignKey
          ? [{ name: foreignKey ?? text.pickForeignKey, role: 'fk' as const, pending: !foreignKey }]
          : []),
      ]}
    />
  );
  const many = form === 'manyToMany';
  const backing = many ? link.objectBacking : undefined;
  const middle = typeOf(backing?.objectType);
  const legName = (apiName?: string) => {
    const leg = all.find(doc => doc.kind === 'linkType' && doc.apiName === apiName);
    return leg ? resourceLabel(leg) : '';
  };
  return (
    <div
      className={`rel-diagram${many ? ' has-join' : ''}`}
      role="img"
      aria-label={text.describe(
        source ? resourceLabel(source) : (link.source ?? ''),
        target ? resourceLabel(target) : (link.target ?? ''),
        text.forms[form].name,
      )}
    >
      {card(source, link.source, !many && owner === 'source')}
      {many ? (
        <>
          <Line left="one" right="many" />
          {backing ? (
            <TableCard
              title={middle ? resourceLabel(middle) : text.pickType}
              api={middle?.apiName}
              color={middle && typeColor(middle.apiName, all)}
              icon={middle?.icon}
              rows={[
                keyRow(middle),
                { name: legName(backing.sourceLink) || text.pickLeg, role: 'link', pending: !backing.sourceLink },
                { name: legName(backing.targetLink) || text.pickLeg, role: 'link', pending: !backing.targetLink },
              ]}
            />
          ) : (
            <TableCard
              join
              title={assetName ?? text.joinTable}
              rows={[
                {
                  name: binding?.sourceColumn ?? text.pickColumn(source ? resourceLabel(source) : text.sourceEnd),
                  role: 'fk',
                  pending: !binding?.sourceColumn,
                },
                {
                  name: binding?.targetColumn ?? text.pickColumn(target ? resourceLabel(target) : text.targetEnd),
                  role: 'fk',
                  pending: !binding?.targetColumn,
                },
              ]}
            />
          )}
          <Line left="many" right="one" />
        </>
      ) : (
        <Line left={form === 'manyToOne' ? 'many' : 'one'} right={form === 'oneToMany' ? 'many' : 'one'} />
      )}
      {card(target, link.target, !many && owner === 'target')}
    </div>
  );
}

export function RelationFormPicker({
  value,
  source,
  target,
  disabled,
  onChange,
}: {
  value: RelationForm;
  source?: string;
  target?: string;
  disabled?: boolean;
  onChange: (form: RelationForm) => void;
}) {
  const forms = ['oneToOne', 'oneToMany', 'manyToMany'] as const;
  const shown = value === 'manyToOne' ? 'oneToMany' : value;
  return (
    <>
      <div className="rel-forms" role="radiogroup" aria-label={text.form}>
        {forms.map(form => (
          <button
            key={form}
            type="button"
            role="radio"
            aria-checked={shown === form}
            disabled={disabled}
            className={shown === form ? 'is-chosen' : undefined}
            onClick={() => {
              if (shown !== form) onChange(form);
            }}
          >
            <RelationGlyph form={form === 'oneToMany' ? (value === 'manyToOne' ? 'manyToOne' : 'oneToMany') : form} />
            <strong>{text.forms[form].name}</strong>
            <small>{text.formHelp[form]}</small>
          </button>
        ))}
      </div>
      {shown === 'oneToMany' && (
        <div className="rel-many-end">
          <span>{text.manyEnd}</span>
          <ButtonGroup>
            {(['manyToOne', 'oneToMany'] as const).map(form => (
              <Button key={form} small active={value === form} disabled={disabled} onClick={() => onChange(form)}>
                {form === 'manyToOne' ? source || text.sourceEnd : target || text.targetEnd}
              </Button>
            ))}
          </ButtonGroup>
        </div>
      )}
    </>
  );
}

export function RelationGlyph({ form }: { form: RelationForm }) {
  const many = form === 'manyToMany';
  const left = form === 'manyToOne' || many,
    right = form === 'oneToMany' || many;
  return (
    <svg className="rel-glyph" viewBox="0 0 64 20" aria-hidden="true">
      <rect x="0.5" y="3.5" width="13" height="13" rx="2" />
      <rect x="50.5" y="3.5" width="13" height="13" rx="2" />
      <path d="M14 10H50" />
      {many && <rect x="27.5" y="5.5" width="9" height="9" rx="1" />}
      <path d={left ? 'M20 10L14 5M20 10L14 15' : 'M18 5v10'} />
      <path d={right ? 'M44 10L50 5M44 10L50 15' : 'M46 5v10'} />
    </svg>
  );
}
