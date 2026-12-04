import { Button, Checkbox, FormGroup, HTMLSelect, InputGroup, TextArea } from '@blueprintjs/core';
import { useRef, useState } from 'react';
import { compatible } from '@/areas/data/bindingModel';
import type { AssetColumn } from '@/lib/model/bindingTypes';
import { DerivedPicker } from './DerivedPicker';
import { propertyVisibilityLabel, propertyVisibilityOptions } from '@/lib/text/explorerText';
import { newProperty } from '@/lib/model/model';
import { SharedPropertyPicker } from './SharedProperties';
import { propertyBases, sharedProperties } from '@/lib/model/sharedPropertyModel';
import { propertyFrom } from './tableToType';
import { roleProblems } from '@/lib/model/semanticRoles';
import { SearchableSwitch, SemanticRolePicker } from './SemanticRolePicker';
import { objectProperties, type Property, type Resource } from '@/lib/model/types';
import { copy, propertyRowText as text } from '@/lib/text/uiText';
import { ValueVersionPicker } from './ValueTypes';

/** 属性一行一个：名称、API 名、类型、主键和标题直接填，其余收进“更多”。在最后一行按回车接着加。 */
export function PropertyRows({
  value,
  committed,
  others,
  errors,
  issue,
  located,
  isKnown,
  onChange,
  source,
}: {
  value: Resource;
  committed?: Resource;
  others: Resource[];
  errors: Record<string, string>;
  issue?: string;
  /** 从检查结果定位过来的字段（`properties/<属性RID>/…`）和服务端原话。 */
  located?: { field: string; message?: string };
  isKnown: (rid: string) => boolean;
  onChange: (patch: Partial<Resource>) => void;
  source?: {
    columns: AssetColumn[];
    mapping: Record<string, string>;
    missing: Record<string, string[]>;
    onMap: (rid: string, column: string) => void;
  };
}) {
  const root = useRef<HTMLDivElement>(null);
  const properties = objectProperties(value);
  const add = () => {
    const next = newProperty();
    onChange({ properties: [...properties, next] });
    requestAnimationFrame(() =>
      root.current?.querySelector<HTMLElement>(`[data-field="properties/${next.rid}/displayName"]`)?.focus(),
    );
  };
  const addColumn = (name: string) => {
    const column = source?.columns.find(item => item.name === name);
    if (!column || !source) return;
    const next = propertyFrom(column);
    onChange({ properties: [...properties, next] });
    source.onMap(next.rid, column.name);
  };
  const taken = new Set(properties.map(prop => source?.mapping[prop.rid]).filter(Boolean));
  const unused = source?.columns.filter(column => column.dataType && !taken.has(column.name)) ?? [];
  const replace = (before: Property, after: Property) =>
    onChange({
      properties: properties.map(item => (item.rid === before.rid ? after : item)),
      // 主键和标题按 API 名引用，改名时一起改。
      ...(value.primaryKey === before.apiName ? { primaryKey: after.apiName } : {}),
      ...(value.titleProperty === before.apiName ? { titleProperty: after.apiName } : {}),
    });
  const remove = (prop: Property) => {
    if (!isKnown(prop.rid) || window.confirm(copy.removeProperty(prop.displayName)))
      onChange({ properties: properties.filter(item => item.rid !== prop.rid) });
  };
  return (
    <div className={`property-rows${source ? ' has-source' : ''}`} ref={root}>
      <div className="property-head" aria-hidden="true">
        <span />
        <span>{text.name}</span>
        <span>{text.api}</span>
        {source && <span>{text.column}</span>}
        <span>{text.type}</span>
        <span>{text.required}</span>
        <span>{text.key}</span>
        <span>{text.title}</span>
        <span />
      </div>
      {properties.map((prop, index) => (
        <PropertyRow
          key={prop.rid}
          prop={prop}
          index={index}
          resource={value}
          committed={committed}
          others={others}
          errors={errors}
          located={located}
          onChange={after => replace(prop, after)}
          onRemove={() => remove(prop)}
          canRemove={properties.length > 1}
          onKey={() =>
            onChange({
              primaryKey: prop.apiName,
              properties: properties.map(item => (item.rid === prop.rid ? { ...item, required: true } : item)),
            })
          }
          onTitle={() => onChange({ titleProperty: prop.apiName })}
          onEnter={index === properties.length - 1 ? add : undefined}
          source={
            source && {
              columns: source.columns,
              column: source.mapping[prop.rid] ?? '',
              missing: !!source.missing[prop.rid],
              onMap: column => source.onMap(prop.rid, column),
            }
          }
        />
      ))}
      <div className="property-foot">
        <Button small variant="minimal" icon="add" onClick={add}>
          {copy.c141}
        </Button>
        {unused.length > 0 && (
          <HTMLSelect
            minimal
            aria-label={text.addColumn}
            value=""
            onChange={event => addColumn(event.target.value)}
            options={[
              { value: '', label: text.addColumnHint(unused.length) },
              ...unused.map(column => ({ value: column.name, label: column.name })),
            ]}
          />
        )}
        <span className="muted">{text.count(properties.length)}</span>
        {issue && (
          <span className="field-error" role="alert">
            {issue}
          </span>
        )}
      </div>
    </div>
  );
}

function PropertyRow({
  prop,
  index,
  resource,
  committed,
  others,
  errors,
  located,
  onChange,
  onRemove,
  onKey,
  onTitle,
  onEnter,
  canRemove,
  source,
}: {
  prop: Property;
  index: number;
  resource: Resource;
  committed?: Resource;
  others: Resource[];
  errors: Record<string, string>;
  located?: { field: string; message?: string };
  onChange: (value: Property) => void;
  onRemove: () => void;
  onKey: () => void;
  onTitle: () => void;
  onEnter?: () => void;
  canRemove: boolean;
  source?: { columns: AssetColumn[]; column: string; missing: boolean; onMap: (column: string) => void };
}) {
  const prefix = `properties/${prop.rid}/`;
  const siblings = objectProperties(resource);
  const moreFields = [
    'sharedPropertyType',
    'valueType',
    'derived',
    'visibility',
    'description',
    'semanticRole',
    'searchable',
  ];
  // 定位到“更多”里的字段，或已选的语义角色、检索设置因改类型等不再成立时，自动展开；之后仍可收起。
  const locatedHere = moreFields.some(
    key => located?.field === prefix + key || !!located?.field.startsWith(prefix + key + '/'),
  );
  const roleBroken = !!prop.semanticRole && roleProblems(prop.semanticRole, prop, siblings).length > 0;
  const searchBroken = !!prop.searchable && prop.dataType.base !== 'string';
  const wanted = locatedHere || roleBroken || searchBroken;
  const [opened, setOpened] = useState(wanted);
  const [wasWanted, setWasWanted] = useState(wanted);
  if (wanted !== wasWanted) {
    setWasWanted(wanted);
    if (wanted) setOpened(true);
  }
  const prior = objectProperties(committed).find(item => item.rid === prop.rid);
  const contractLocked = !!prior && (committed?.status === 'active' || prior.status === 'active');
  const inherits = prop.sharedPropertyType !== null;
  const sharedSource = sharedProperties(others).find(source => source.apiName === prop.sharedPropertyType);
  const hidden = moreFields.some(key => errors[prefix + key]);
  const more = opened || hidden;
  const issue = errors[prefix + 'displayName'] ?? errors[prefix + 'apiName'];
  const isKey = prop.apiName === resource.primaryKey,
    isTitle = prop.apiName === resource.titleProperty;
  const input = (key: 'displayName' | 'apiName') => (
    <InputGroup
      data-field={prefix + key}
      aria-label={copy.c226(index + 1, key === 'displayName' ? copy.c078 : copy.c225)}
      autoComplete="off"
      spellCheck={false}
      readOnly={key === 'displayName' && inherits}
      maxLength={key === 'apiName' ? 100 : 120}
      intent={errors[prefix + key] ? 'danger' : 'none'}
      placeholder={key === 'displayName' ? text.namePlaceholder : text.apiPlaceholder}
      value={prop[key]}
      onChange={event => onChange({ ...prop, [key]: event.target.value })}
      onKeyDown={event => {
        if (event.key === 'Enter' && onEnter && prop.displayName && prop.apiName && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onEnter();
        }
      }}
    />
  );
  return (
    <section className={`property-line${more ? ' is-open' : ''}`}>
      <div className="property-cells">
        <span className="property-number">{index + 1}</span>
        {input('displayName')}
        {input('apiName')}
        {source && (
          <HTMLSelect
            fill
            aria-label={text.columnOf(index + 1)}
            value={source.column}
            className={source.missing ? 'is-missing' : undefined}
            onChange={event => source.onMap(event.target.value)}
            options={[
              { value: '', label: text.noColumn },
              ...source.columns
                .filter(column => column.name === source.column || compatible(column.dataType, prop.dataType))
                .map(column => ({ value: column.name, label: column.name })),
            ]}
          />
        )}
        <HTMLSelect
          fill
          aria-label={copy.c227(index + 1)}
          value={prop.dataType.array ? prop.dataType.base + '[]' : prop.dataType.base}
          disabled={inherits}
          options={propertyBases.flatMap(base => [base, base + '[]'])}
          onChange={event =>
            onChange({
              ...prop,
              dataType: {
                ...prop.dataType,
                base: event.target.value.replace('[]', ''),
                array: event.target.value.endsWith('[]'),
              },
            })
          }
        />
        <Checkbox
          aria-label={copy.c226(index + 1, copy.c130)}
          checked={prop.required}
          disabled={isKey}
          onChange={event => onChange({ ...prop, required: event.currentTarget.checked })}
        />
        <input
          type="radio"
          name={resource.rid + '-key'}
          data-field={isKey ? 'primaryKey' : undefined}
          aria-label={copy.c226(index + 1, text.key)}
          checked={isKey}
          disabled={(contractLocked && !isKey) || !prop.apiName}
          onChange={onKey}
        />
        <input
          type="radio"
          name={resource.rid + '-title'}
          data-field={isTitle ? 'titleProperty' : undefined}
          aria-label={copy.c226(index + 1, text.title)}
          checked={isTitle}
          disabled={!prop.apiName}
          onChange={onTitle}
        />
        <span className="property-tools">
          <Button
            small
            variant="minimal"
            icon={more ? 'chevron-up' : 'chevron-down'}
            aria-expanded={more}
            aria-label={text.more(index + 1)}
            title={text.more(index + 1)}
            onClick={() => setOpened(!more)}
          />
          <Button
            small
            variant="minimal"
            icon="trash"
            aria-label={copy.c228(index + 1)}
            title={copy.c228(index + 1)}
            disabled={!canRemove || isKey || isTitle}
            onClick={onRemove}
          />
        </span>
      </div>
      {(issue || source?.missing) && <p className="field-error">{issue ?? text.needColumn}</p>}
      {more && (
        <div className="property-more">
          <FormGroup label={copy.c169} labelFor={prop.rid + '-description'}>
            <TextArea
              id={prop.rid + '-description'}
              data-field={prefix + 'description'}
              fill
              rows={2}
              maxLength={4000}
              value={prop.description}
              onChange={event => onChange({ ...prop, description: event.target.value })}
            />
          </FormGroup>
          <div className="form-pair">
            <FormGroup label={propertyVisibilityLabel} labelFor={prop.rid + '-visibility'}>
              <HTMLSelect
                id={prop.rid + '-visibility'}
                data-field={prefix + 'visibility'}
                disabled={inherits}
                value={prop.visibility}
                options={propertyVisibilityOptions}
                onChange={event => onChange({ ...prop, visibility: event.target.value })}
              />
            </FormGroup>
            <SharedPropertyPicker
              property={prop}
              resources={others}
              siblings={siblings}
              selectId={prop.rid + '-shared-source'}
              field={prefix + 'sharedPropertyType'}
              contractLocked={contractLocked}
              fresh={!prior}
              issue={errors[prefix + 'sharedPropertyType']}
              onChange={onChange}
              showSourceLink={false}
            />
          </div>
          <div className="form-pair">
            <SemanticRolePicker
              prop={prop}
              siblings={siblings}
              field={prefix + 'semanticRole'}
              issue={
                errors[prefix + 'semanticRole'] ??
                (located?.field === prefix + 'semanticRole' ? located.message : undefined)
              }
              onChange={onChange}
            />
            <SearchableSwitch
              prop={prop}
              always={isKey || isTitle}
              field={prefix + 'searchable'}
              issue={
                errors[prefix + 'searchable'] ??
                (located?.field === prefix + 'searchable' ? located.message : undefined)
              }
              onChange={onChange}
            />
          </div>
          <ValueVersionPicker
            reference={prop.valueType}
            dataType={prop.dataType}
            resources={others}
            id={prop.rid + '-value-version'}
            field={prefix + 'valueType'}
            locked={contractLocked}
            inherited={!!sharedSource?.valueType}
            issue={errors[prefix + 'valueType']}
            onChange={valueType => onChange({ ...prop, valueType })}
            linkSource={false}
          />
          <DerivedPicker
            prop={prop}
            owner={resource}
            others={others}
            issue={errors[prefix + 'derived']}
            locked={inherits || isKey}
            onChange={onChange}
          />
        </div>
      )}
    </section>
  );
}
