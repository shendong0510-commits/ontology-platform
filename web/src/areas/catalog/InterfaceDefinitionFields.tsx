import { Button, Checkbox, FormGroup, HTMLSelect, InputGroup } from '@blueprintjs/core';
import { resourceLabel } from '@/lib/text/displayLabels';
import { interfaceDefinitions } from './interfaceModel';
import { propertyVisibilityLabel, propertyVisibilityOptions } from '@/lib/text/explorerText';
import { applySharedProperty, propertyBases, sharedProperties } from '@/lib/model/sharedPropertyModel';
import type { InterfaceDefinition, InterfaceLinkConstraint, InterfaceProperty, Resource } from '@/lib/model/types';
import { copy, interfaceText as text, sharedPropertyText } from '@/lib/text/uiText';
import { ValueVersionPicker } from './ValueTypes';

type FormProps = {
  value: InterfaceDefinition;
  committed?: InterfaceDefinition;
  resources: Resource[];
  errors: Record<string, string>;
  onChange: (value: Partial<InterfaceDefinition>) => void;
};

const newProperty = (): InterfaceProperty => ({
  apiName: '',
  displayName: '',
  description: '',
  required: true,
  visibility: 'normal',
  dataType: { base: 'string', array: false },
  sharedPropertyType: null,
  valueType: null,
});
const newLink = (): InterfaceLinkConstraint => ({
  apiName: '',
  displayName: '',
  description: '',
  targetKind: 'objectType',
  target: '',
  cardinality: 'ONE',
  required: true,
});
const updated = <T,>(items: T[], index: number, value: T) => items.map((item, at) => (at === index ? value : item));

export function InterfacePropertyFields({ value, committed, resources, errors, onChange }: FormProps) {
  const sources = sharedProperties(resources).sort((a, b) => resourceLabel(a).localeCompare(resourceLabel(b), 'zh-CN'));
  const parents = interfaceDefinitions(resources).filter(item => item.rid !== value.rid);
  const stable = committed?.status === 'active';
  return (
    <>
      {!!parents.length && (
        <details className="interface-parents" data-field="extends" tabIndex={-1}>
          <summary>
            {text.parents}
            {value.extends.length > 0 && <span> · {value.extends.join('、')}</span>}
          </summary>
          {parents.map(parent => (
            <Checkbox
              key={parent.rid}
              checked={value.extends.includes(parent.apiName)}
              disabled={stable && committed.extends.includes(parent.apiName)}
              onChange={event =>
                onChange({
                  extends: event.currentTarget.checked
                    ? [...value.extends, parent.apiName]
                    : value.extends.filter(name => name !== parent.apiName),
                })
              }
            >
              {resourceLabel(parent)} <code>{parent.apiName}</code>
            </Checkbox>
          ))}
        </details>
      )}
      <div className="inline-toolbar interface-add">
        <span>{text.propertyCount(value.properties.length)}</span>
        <Button small icon="add" onClick={() => onChange({ properties: [...value.properties, newProperty()] })}>
          {text.addProperty}
        </Button>
      </div>
      {value.properties.map((slot, index) => {
        const path = `properties/${slot.apiName || index}/`;
        const id = `interface-property-${index}-`;
        const inherited = sources.find(source => source.apiName === slot.sharedPropertyType);
        const locked = stable && committed.properties.some(item => item.apiName === slot.apiName);
        const patch = (next: Partial<InterfaceProperty>) =>
          onChange({ properties: updated(value.properties, index, { ...slot, ...next }) });
        return (
          <section
            className="interface-slot-form"
            key={index}
            aria-label={slot.displayName || text.propertyOrdinal(index + 1)}
          >
            <div className="form-pair">
              <FormGroup label={text.slotName} labelFor={id + 'name'} helperText={errors[path + 'displayName']}>
                <InputGroup
                  id={id + 'name'}
                  data-field={path + 'displayName'}
                  value={slot.displayName}
                  maxLength={120}
                  readOnly={!!inherited}
                  onChange={event => patch({ displayName: event.target.value })}
                />
              </FormGroup>
              <FormGroup label={copy.c079} labelFor={id + 'api'} helperText={errors[path + 'apiName']}>
                <InputGroup
                  id={id + 'api'}
                  data-field={path + 'apiName'}
                  value={slot.apiName}
                  maxLength={100}
                  readOnly={locked}
                  spellCheck={false}
                  onChange={event => patch({ apiName: event.target.value })}
                />
              </FormGroup>
            </div>
            <div className="form-pair">
              <FormGroup label={sharedPropertyText.kind} labelFor={id + 'source'}>
                <HTMLSelect
                  id={id + 'source'}
                  data-field={path + 'sharedPropertyType'}
                  value={slot.sharedPropertyType ?? ''}
                  disabled={locked}
                  options={[
                    { value: '', label: text.localProperty },
                    ...sources.map(source => ({
                      value: source.apiName,
                      label: resourceLabel(source),
                    })),
                  ]}
                  onChange={event =>
                    onChange({
                      properties: updated(
                        value.properties,
                        index,
                        applySharedProperty(
                          slot,
                          sources.find(source => source.apiName === event.target.value),
                        ),
                      ),
                    })
                  }
                />
              </FormGroup>
              <FormGroup label={sharedPropertyText.baseType} labelFor={id + 'type'}>
                <HTMLSelect
                  id={id + 'type'}
                  data-field={path + 'dataType'}
                  options={propertyBases}
                  disabled={locked || !!inherited}
                  value={slot.dataType.base}
                  onChange={event => patch({ dataType: { ...slot.dataType, base: event.target.value } })}
                />
              </FormGroup>
            </div>
            <div className="interface-constraints">
              <Checkbox
                checked={slot.required}
                disabled={locked}
                data-field={path + 'required'}
                onChange={event => patch({ required: event.currentTarget.checked })}
              >
                {text.requiredMapping}
              </Checkbox>
              <Checkbox
                checked={slot.dataType.array}
                disabled={locked || !!inherited}
                onChange={event => patch({ dataType: { ...slot.dataType, array: event.currentTarget.checked } })}
              >
                {sharedPropertyText.array}
              </Checkbox>
              <HTMLSelect
                aria-label={propertyVisibilityLabel}
                options={propertyVisibilityOptions}
                disabled={locked || !!inherited}
                value={slot.visibility}
                onChange={event => patch({ visibility: event.target.value })}
              />
              <Button
                small
                icon="trash"
                variant="minimal"
                aria-label={text.removeProperty(index + 1)}
                disabled={locked}
                onClick={() => onChange({ properties: value.properties.filter((_, at) => at !== index) })}
              />
            </div>
            <ValueVersionPicker
              reference={slot.valueType}
              dataType={slot.dataType}
              resources={resources}
              id={id + 'value'}
              field={path + 'valueType'}
              locked={!!locked}
              inherited={!!inherited?.valueType}
              issue={errors[path + 'valueType']}
              onChange={valueType => patch({ valueType })}
              linkSource={false}
            />
            {!inherited && (
              <FormGroup label={copy.c169} labelFor={id + 'description'}>
                <InputGroup
                  id={id + 'description'}
                  value={slot.description}
                  maxLength={4000}
                  onChange={event => patch({ description: event.target.value })}
                />
              </FormGroup>
            )}
          </section>
        );
      })}
    </>
  );
}

export function InterfaceLinkFields({ value, committed, resources, errors, onChange }: FormProps) {
  return (
    <>
      <div className="inline-toolbar interface-add">
        <span>{text.linkCount(value.linkConstraints.length)}</span>
        <Button small icon="add" onClick={() => onChange({ linkConstraints: [...value.linkConstraints, newLink()] })}>
          {text.addLink}
        </Button>
      </div>
      {value.linkConstraints.map((slot, index) => {
        const id = `interface-link-${index}-`,
          path = `linkConstraints/${slot.apiName || index}/`;
        const locked =
          committed?.status === 'active' && committed.linkConstraints.some(item => item.apiName === slot.apiName);
        const targets = [value, ...resources.filter(item => item.rid !== value.rid)].filter(
          doc => doc.kind === slot.targetKind && doc.apiName,
        );
        const patch = (next: Partial<InterfaceLinkConstraint>) =>
          onChange({ linkConstraints: updated(value.linkConstraints, index, { ...slot, ...next }) });
        return (
          <section
            className="interface-slot-form"
            key={index}
            aria-label={slot.displayName || text.linkOrdinal(index + 1)}
          >
            <div className="form-pair">
              <FormGroup label={text.slotName} labelFor={id + 'name'} helperText={errors[path + 'displayName']}>
                <InputGroup
                  id={id + 'name'}
                  data-field={path + 'displayName'}
                  value={slot.displayName}
                  maxLength={120}
                  onChange={event => patch({ displayName: event.target.value })}
                />
              </FormGroup>
              <FormGroup label={copy.c079} labelFor={id + 'api'} helperText={errors[path + 'apiName']}>
                <InputGroup
                  id={id + 'api'}
                  data-field={path + 'apiName'}
                  value={slot.apiName}
                  maxLength={100}
                  readOnly={locked}
                  spellCheck={false}
                  onChange={event => patch({ apiName: event.target.value })}
                />
              </FormGroup>
            </div>
            <div className="form-pair">
              <FormGroup label={text.targetKind} labelFor={id + 'kind'}>
                <HTMLSelect
                  id={id + 'kind'}
                  value={slot.targetKind}
                  disabled={locked}
                  options={[
                    { value: 'objectType', label: text.objectType },
                    { value: 'interfaceType', label: text.kind },
                  ]}
                  onChange={event =>
                    patch({
                      targetKind: event.target.value === 'interfaceType' ? 'interfaceType' : 'objectType',
                      target: '',
                    })
                  }
                />
              </FormGroup>
              <FormGroup label={text.target} labelFor={id + 'target'} helperText={errors[path + 'target']}>
                <HTMLSelect
                  id={id + 'target'}
                  data-field={path + 'target'}
                  value={slot.target}
                  disabled={locked}
                  options={[
                    { value: '', label: text.targetRequired },
                    ...targets.map(doc => ({ value: doc.apiName, label: resourceLabel(doc) })),
                  ]}
                  onChange={event => patch({ target: event.target.value })}
                />
              </FormGroup>
            </div>
            <div className="interface-constraints">
              <HTMLSelect
                aria-label={text.cardinality}
                data-field={path + 'cardinality'}
                value={slot.cardinality}
                disabled={locked}
                onChange={event => patch({ cardinality: event.target.value === 'MANY' ? 'MANY' : 'ONE' })}
                options={[
                  { value: 'ONE', label: text.one },
                  { value: 'MANY', label: text.many },
                ]}
              />
              <Checkbox
                checked={slot.required}
                disabled={locked}
                data-field={path + 'required'}
                onChange={event => patch({ required: event.currentTarget.checked })}
              >
                {text.requiredMapping}
              </Checkbox>
              <Button
                small
                icon="trash"
                variant="minimal"
                aria-label={text.removeLink(index + 1)}
                disabled={locked}
                onClick={() => onChange({ linkConstraints: value.linkConstraints.filter((_, at) => at !== index) })}
              />
            </div>
            <FormGroup label={copy.c169} labelFor={id + 'description'}>
              <InputGroup
                id={id + 'description'}
                value={slot.description}
                maxLength={4000}
                onChange={event => patch({ description: event.target.value })}
              />
            </FormGroup>
          </section>
        );
      })}
    </>
  );
}
