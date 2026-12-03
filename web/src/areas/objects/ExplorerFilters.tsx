import { Button, Callout, HTMLSelect, InputGroup } from '@blueprintjs/core';
import { useEffect, useRef, useState, type FormEvent, type RefObject, type ChangeEvent } from 'react';
import {
  checkCondition,
  checkFilterBudget,
  compileConditions,
  conditionLabel,
  emptyFilter,
  encodeFilters,
  filterNodeAt,
  filterSummary,
  mergeFilterGroups,
  operators,
  relatedSummary,
  relationLabel,
  updateFilterGroup,
  usesBooleanSelect,
  usesValue,
  MAX_RELATION_HOPS,
  type Condition,
  type FilterGroup,
  type FilterPath,
  type FilterSchema,
  type RelationCondition,
  type RelationQuantifier,
} from '@/lib/model/explorerConditions';
import { matchesName } from '@/lib/model/explorerModel';
import { fromLocalInput, toLocalInput } from '@/lib/text/time';
import { codeOption, labelsOf } from '@/lib/text/valueLabels';
import { allowedValuesOf } from '@/lib/model/valueTypeModel';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import { explorerText as text, groupOperatorText, operatorText } from '@/lib/text/explorerText';
import { useDirty } from '@/lib/state/router';
import type { PropertyShape } from '@/lib/model/types';

interface InputLocation {
  parent: FilterPath;
  index?: number;
  touched: boolean;
}
interface PropertyInput extends InputLocation {
  kind: 'property';
  property: string;
  op: string;
  value: string;
  upper: string;
}
interface RelationInput extends InputLocation {
  kind: 'related';
  side: string;
  quantifier: RelationQuantifier;
}

function freshInput(parent: FilterPath = []): PropertyInput {
  return { kind: 'property', parent, property: '', op: 'eq', value: '', upper: '', touched: false };
}

function groupTitle(path: FilterPath, typeLabel: string) {
  if (!path.length) return text.rootFilterGroup;
  if (path.at(-1) === 'target') return text.relatedGroup(typeLabel);
  return text.filterGroup(
    path
      .filter((item): item is number => typeof item === 'number')
      .map(index => index + 1)
      .join('.'),
  );
}

function editScope(tree: FilterGroup, path: FilterPath, type: string, schema: FilterSchema) {
  let label = '';
  let condition: RelationCondition | undefined;
  let hops = 0;
  let scopePath: FilterPath = [];
  for (const [index, part] of path.entries()) {
    if (part !== 'target') continue;
    const node = filterNodeAt(tree, path.slice(0, index));
    if (node?.kind !== 'related') break;
    const relation = schema.get(type)?.relations.get(node.side);
    label = relation ? relationLabel(relation, schema) : node.side;
    type = relation?.target ?? '';
    condition = node;
    scopePath = path.slice(0, index + 1);
    hops++;
  }
  return { type, label, path: scopePath, condition, hops };
}

const noProperties: ReadonlyMap<string, PropertyShape> = new Map();

export function ExplorerFilters({
  typeName,
  schema,
  applied,
  onApply,
  shareHref,
  editorRef,
  onDirtyChange,
}: {
  typeName: string;
  schema: FilterSchema;
  applied: FilterGroup;
  onApply: (tree: FilterGroup) => void;
  shareHref?: string;
  editorRef: RefObject<HTMLDetailsElement>;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { resources } = useWorkspace();
  const appliedKey = encodeFilters(applied);
  const [priorApplied, setPriorApplied] = useState(appliedKey);
  const [pending, setPending] = useState(applied);
  const [input, setInput] = useState<PropertyInput | RelationInput>(freshInput);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [copyStatus, setCopyStatus] = useState<'copied' | 'manual'>();
  if (priorApplied !== appliedKey) {
    setPriorApplied(appliedKey);
    setPending(applied);
    setInput(freshInput());
    setSearch('');
    setError('');
    setCopyStatus(undefined);
  }

  const form = useRef<HTMLFormElement>(null);
  const scope = editScope(pending, input.parent, typeName, schema);
  const scopedType = schema.get(scope.type);
  const typeLabel = scopedType?.name ?? scope.type;
  const scopeGroup = filterNodeAt(pending, scope.path);
  const group = scopeGroup?.kind === 'group' ? scopeGroup : pending;
  const properties = scopedType?.properties ?? noProperties;
  const propertyInput = input.kind === 'property' ? input : undefined;
  const relationInput = input.kind === 'related' ? input : undefined;
  const normalizedSearch = search.trim().toLocaleLowerCase();
  const matches = [...properties.values()].filter(prop => matchesName(prop, normalizedSearch));
  const selected = propertyInput && properties.get(propertyInput.property);
  const prop = propertyInput?.property ? selected : matches[0];
  const choices = selected && !matches.includes(selected) ? [selected, ...matches] : matches;
  const ops = prop ? operators(prop) : [];
  const codes = prop ? allowedValuesOf(prop, resources ?? []) : [];
  const requestedOperator = propertyInput?.op ?? '';
  const op = ops.includes(requestedOperator) ? requestedOperator : 'eq';
  // 时间用选择框填本机时间，存成 UTC；“在列表里”要一次填几个，仍手写。
  const timed = prop?.dataType.base === 'timestamp' && !prop.dataType.array && op !== 'in';
  const relation = relationInput && scopedType?.relations.get(relationInput.side);
  const editing = input.index !== undefined;
  const prior = input.index === undefined ? undefined : filterNodeAt(pending, [...input.parent, input.index]);
  const previousRelation = prior?.kind === 'related' ? prior : undefined;
  const priorTarget = previousRelation && scopedType?.relations.get(previousRelation.side)?.target;
  const changesTarget = !!(
    relation &&
    previousRelation &&
    relation.target !== priorTarget &&
    previousRelation.filter?.children.length
  );
  const dirty = encodeFilters(pending) !== appliedKey || input.touched;
  useDirty(dirty);
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  const summary = filterSummary(pending, typeName, schema);
  const modeLabel = dirty ? text.editSummary : text.appliedSummary;

  function focusForm() {
    requestAnimationFrame(() => {
      const field = form.current?.querySelector<HTMLElement>('input, select');
      (field ?? editorRef.current?.querySelector<HTMLElement>('.filter-scope'))?.focus();
    });
  }

  function requireFinishedInput() {
    if (!input.touched) return true;
    setError(text.finishFilterInput);
    if (editorRef.current) editorRef.current.open = true;
    focusForm();
    return false;
  }

  function startInput(parent: FilterPath, index?: number, condition?: Condition) {
    if (!requireFinishedInput()) return;
    setInput(
      condition
        ? {
            kind: 'property',
            parent,
            index,
            property: condition.property,
            op: condition.op,
            value: condition.value ?? '',
            upper: condition.upper ?? '',
            touched: false,
          }
        : freshInput(parent),
    );
    setSearch('');
    setError('');
    if (editorRef.current) editorRef.current.open = true;
    focusForm();
  }

  function startRelation(parent: FilterPath, index?: number, existing?: RelationCondition) {
    if (!requireFinishedInput()) return;
    setInput({
      kind: 'related',
      parent,
      index,
      side: existing?.side ?? '',
      quantifier: existing?.quantifier ?? 'any',
      touched: false,
    });
    setSearch('');
    setError('');
    focusForm();
  }

  function openTarget(path: FilterPath) {
    if (!requireFinishedInput()) return;
    resetInput([...path, 'target']);
    focusForm();
  }

  function returnToParent() {
    if (!requireFinishedInput()) return;
    const relationPath = scope.path.slice(0, -1);
    resetInput(relationPath.slice(0, -1));
    requestAnimationFrame(() =>
      editorRef.current?.querySelector<HTMLElement>(`[data-related-path="${relationPath.join('.')}"]`)?.focus(),
    );
  }

  function updateInput(patch: Partial<Pick<PropertyInput, 'property' | 'op' | 'value' | 'upper'>>) {
    setInput(value =>
      value.kind === 'property'
        ? { ...value, property: prop?.apiName ?? value.property, ...patch, touched: true }
        : value,
    );
    setError('');
  }

  function updateRelation(patch: Partial<Pick<RelationInput, 'side' | 'quantifier'>>) {
    setInput(value => (value.kind === 'related' ? { ...value, ...patch, touched: true } : value));
    setError('');
  }

  function resetInput(parent: FilterPath = []) {
    setInput(freshInput(parent));
    setSearch('');
    setError('');
  }

  function cancelInput() {
    resetInput(input.parent);
    focusForm();
  }

  function applyDraftChange(next: FilterGroup, resetTarget: FilterPath = scope.path) {
    try {
      checkFilterBudget(next);
      setPending(next);
      resetInput(resetTarget);
      return true;
    } catch (caught) {
      setError((caught as Error).message);
      return false;
    }
  }

  function addGroup(path: FilterPath) {
    if (!requireFinishedInput()) return;
    const group = filterNodeAt(pending, path);
    if (!group || group.kind !== 'group') return;
    const child: FilterGroup = { kind: 'group', op: group.op === 'all' ? 'any' : 'all', children: [] };
    const next = updateFilterGroup(pending, path, current => ({ ...current, children: [...current.children, child] }));
    if (applyDraftChange(next, [...path, group.children.length])) focusForm();
  }

  function changeGroup(path: FilterPath) {
    if (!requireFinishedInput()) return;
    const next = updateFilterGroup(pending, path, group => ({ ...group, op: group.op === 'all' ? 'any' : 'all' }));
    const merged = updateFilterGroup(next, scope.path, mergeFilterGroups);
    if (applyDraftChange(merged) && filterNodeAt(merged, path)?.kind !== 'group') focusForm();
  }

  function removeNode(path: FilterPath) {
    if (!requireFinishedInput()) return;
    const index = path.at(-1);
    const parent = path.slice(0, -1);
    const next = updateFilterGroup(pending, parent, group => ({
      ...group,
      children: group.children.filter((_, i) => i !== index),
    }));
    if (applyDraftChange(next, parent)) focusForm();
  }

  function saveCondition(event: FormEvent) {
    event.preventDefault();
    if (!prop || !propertyInput) {
      setError(text.invalidProperty);
      return;
    }
    const condition: Condition = {
      kind: 'property',
      property: prop.apiName,
      op,
      ...(usesValue(op)
        ? { value: usesBooleanSelect(prop, op) ? propertyInput.value || 'true' : propertyInput.value }
        : {}),
      ...(op === 'range' ? { upper: propertyInput.upper } : {}),
    };
    try {
      checkCondition(condition, prop);
      const next = updateFilterGroup(pending, input.parent, group => ({
        ...group,
        children: editing
          ? group.children.map((child, index) => (index === input.index ? condition : child))
          : [...group.children, condition],
      }));
      const merged = updateFilterGroup(next, scope.path, mergeFilterGroups);
      checkFilterBudget(merged);
      setPending(merged);
      const parent = filterNodeAt(merged, input.parent);
      resetInput(parent?.kind === 'group' ? input.parent : scope.path);
      if (
        !editing &&
        input.parent.length === 0 &&
        merged.children.every(node => node.kind === 'property') &&
        editorRef.current
      ) {
        editorRef.current.open = false;
        editorRef.current.querySelector('summary')?.focus();
      }
    } catch (caught) {
      setError((caught as Error).message);
      form.current?.querySelector<HTMLElement>('[data-filter-value] input, [data-filter-value] select')?.focus();
    }
  }

  function saveRelation(event: FormEvent) {
    event.preventDefault();
    if (!relationInput || !relation) {
      setError(text.invalidRelation);
      return;
    }
    const parent = filterNodeAt(pending, input.parent);
    if (parent?.kind !== 'group') return;
    const condition: RelationCondition = {
      kind: 'related',
      side: relationInput.side,
      quantifier: relationInput.quantifier,
      filter: !changesTarget ? (previousRelation?.filter ?? null) : null,
    };
    const index = relationInput.index ?? parent.children.length;
    const next = updateFilterGroup(pending, input.parent, current => {
      const children = [...current.children];
      children[index] = condition;
      return { ...current, children };
    });
    if (applyDraftChange(next, editing ? input.parent : [...input.parent, index, 'target'])) focusForm();
  }

  function applyFilters() {
    if (!requireFinishedInput()) return;
    try {
      compileConditions(pending, typeName, schema);
      onApply(pending);
      resetInput();
      setCopyStatus(undefined);
      if (editorRef.current) editorRef.current.open = false;
    } catch (caught) {
      setError((caught as Error).message);
      if (editorRef.current) editorRef.current.open = true;
    }
  }

  async function copyLink() {
    if (!shareHref) return;
    const url = new URL(shareHref, location.origin).href;
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('manual');
    }
  }

  const root = schema.get(typeName);
  if (!root?.properties.size && !root?.relations.size && !pending.children.length) return null;
  const typeHelp =
    op === 'in' ? text.listFilterHelp : prop?.dataType.base === 'date' && usesValue(op) ? text.dateFilterHelp : '';
  return (
    <section className="explorer-filters" aria-label={text.apply}>
      {(summary || dirty) && (
        <div className="filter-chips">
          {summary && (
            <details className="filter-summary">
              <summary title={summary}>
                <span>{modeLabel}</span>
                <span>{summary}</span>
              </summary>
              <div>{summary}</div>
            </details>
          )}
          {dirty && <small role="status">{text.pending}</small>}
        </div>
      )}
      <div className="filter-main">
        <details
          ref={editorRef}
          className="filter-builder"
          onToggle={event => {
            if (event.currentTarget.open) {
              const columns = document.querySelector<HTMLDetailsElement>('.explorer-column-settings[open]');
              if (columns) columns.open = false;
            }
          }}
        >
          <summary>{text.filterEditor}</summary>
          <div className="filter-editor">
            {scope.condition && (
              <div className="filter-scope" tabIndex={-1}>
                <Button small variant="minimal" icon="arrow-left" onClick={returnToParent}>
                  {text.backFilterScope}
                </Button>
                <strong title={scope.label}>{scope.label}</strong>
                <span>
                  {
                    (scope.condition.filter?.children.length ? text.relatedQuantifiers : text.relatedExistence)[
                      scope.condition.quantifier
                    ]
                  }
                </span>
                {scope.hops === MAX_RELATION_HOPS && <small>{text.relatedDepth(MAX_RELATION_HOPS)}</small>}
              </div>
            )}
            <div className="filter-editor-scroll">
              <div>
                <FilterTree
                  group={group}
                  type={scope.type}
                  scopedTypeLabel={typeLabel}
                  schema={schema}
                  path={scope.path}
                  active={input.parent}
                  allowRelations={!!scopedType?.relations.size && scope.hops < MAX_RELATION_HOPS}
                  onSwitch={changeGroup}
                  onAddGroup={addGroup}
                  onRemove={removeNode}
                  onEdit={startInput}
                  onEditRelation={startRelation}
                  onOpenTarget={openTarget}
                />
                {scope.condition && (
                  <p className="filter-scope-tip">
                    {group.children.length ? text.sameRelatedObject : text.emptyRelated}
                  </p>
                )}
              </div>
              <form ref={form} className="filter-form" onSubmit={relationInput ? saveRelation : saveCondition}>
                {input.parent.length > scope.path.length && (
                  <div className="filter-target">{groupTitle(input.parent, typeLabel)}</div>
                )}
                {relationInput ? (
                  <>
                    <div className="filter-fields filter-relation-fields">
                      <label>
                        {text.relationSide}
                        <HTMLSelect
                          aria-label={text.relationSide}
                          value={relationInput.side}
                          options={[
                            { value: '', label: text.selectRelation, disabled: true },
                            ...Array.from(scopedType?.relations ?? [], ([side, entry]) => ({
                              value: side,
                              label: relationLabel(entry, schema),
                            })),
                          ]}
                          onChange={event => updateRelation({ side: event.target.value })}
                        />
                      </label>
                      <label>
                        {text.relationQuantifier}
                        <HTMLSelect
                          aria-label={text.relationQuantifier}
                          value={relationInput.quantifier}
                          options={[
                            { value: 'any', label: text.relatedQuantifiers.any },
                            { value: 'none', label: text.relatedQuantifiers.none },
                          ]}
                          onChange={event =>
                            updateRelation({ quantifier: event.target.value === 'none' ? 'none' : 'any' })
                          }
                        />
                      </label>
                    </div>
                    {changesTarget && <small>{text.relationSwitchHelp}</small>}
                    <div className="filter-relation-form-actions">
                      <Button small type="submit" icon={editing ? 'tick' : 'add'} disabled={!relation}>
                        {changesTarget ? text.switchRelation : editing ? text.saveFilterEdit : text.addRelation}
                      </Button>
                      <Button small variant="minimal" onClick={cancelInput}>
                        {text.cancelFilterEdit}
                      </Button>
                    </div>
                  </>
                ) : propertyInput && properties.size > 0 ? (
                  <>
                    <InputGroup
                      aria-label={text.filterSearch}
                      placeholder={text.filterSearch}
                      autoComplete="off"
                      leftIcon="search"
                      value={search}
                      onChange={event => setSearch(event.target.value)}
                    />
                    <div className="filter-fields">
                      <label>
                        {text.filterProperty}
                        <HTMLSelect
                          aria-label={text.filterProperty}
                          value={prop?.apiName ?? ''}
                          options={
                            choices.length
                              ? choices.map(item => ({
                                  value: item.apiName,
                                  label: resourceLabel(item) + ' · ' + item.apiName,
                                }))
                              : [{ value: '', label: text.noPropertyMatches }]
                          }
                          onChange={event => updateInput({ property: event.target.value, value: '', upper: '' })}
                        />
                      </label>
                      <label>
                        {text.operator}
                        <HTMLSelect
                          aria-label={text.operator}
                          value={op}
                          options={
                            ops.length
                              ? ops.map(value => ({ value, label: operatorText[value] }))
                              : [{ value: 'eq', label: operatorText.eq }]
                          }
                          onChange={event => updateInput({ op: event.target.value, value: '', upper: '' })}
                        />
                      </label>
                      {usesValue(op) && (
                        <label data-filter-value>
                          {text.filterValue}
                          {usesBooleanSelect(prop, op) ? (
                            <HTMLSelect
                              aria-label={text.filterValue}
                              value={propertyInput.value || 'true'}
                              options={[
                                { value: 'true', label: '是' },
                                { value: 'false', label: '否' },
                              ]}
                              onChange={event => updateInput({ value: event.target.value })}
                            />
                          ) : codes.length && ['eq', 'ne'].includes(op) ? (
                            <HTMLSelect
                              aria-label={text.filterValue}
                              value={propertyInput.value}
                              options={[
                                { value: '', label: '—' },
                                ...codes.map(code => codeOption(code, labelsOf(prop))),
                              ]}
                              onChange={event => updateInput({ value: event.target.value })}
                            />
                          ) : (
                            <InputGroup
                              aria-label={text.filterValue}
                              autoComplete="off"
                              {...(timed
                                ? {
                                    type: 'datetime-local',
                                    step: 1,
                                    value: toLocalInput(propertyInput.value),
                                    onChange: (event: ChangeEvent<HTMLInputElement>) =>
                                      updateInput({ value: fromLocalInput(event.target.value) }),
                                  }
                                : {
                                    value: propertyInput.value,
                                    onChange: (event: ChangeEvent<HTMLInputElement>) =>
                                      updateInput({ value: event.target.value }),
                                  })}
                            />
                          )}
                        </label>
                      )}
                      {op === 'range' && (
                        <label>
                          {text.upper}
                          <InputGroup
                            aria-label={text.upper}
                            autoComplete="off"
                            {...(timed
                              ? {
                                  type: 'datetime-local',
                                  step: 1,
                                  value: toLocalInput(propertyInput.upper),
                                  onChange: (event: ChangeEvent<HTMLInputElement>) =>
                                    updateInput({ upper: fromLocalInput(event.target.value) }),
                                }
                              : {
                                  value: propertyInput.upper,
                                  onChange: (event: ChangeEvent<HTMLInputElement>) =>
                                    updateInput({ upper: event.target.value }),
                                })}
                          />
                        </label>
                      )}
                      <Button small type="submit" icon={editing ? 'tick' : 'add'} disabled={!prop}>
                        {editing ? text.saveFilterEdit : text.addFilter}
                      </Button>
                      {(editing || input.touched) && (
                        <Button small variant="minimal" onClick={cancelInput}>
                          {text.cancelFilterEdit}
                        </Button>
                      )}
                    </div>
                    {typeHelp && <small>{typeHelp}</small>}
                  </>
                ) : (
                  <small>{text.noProperties}</small>
                )}
              </form>
            </div>
            {error && (
              <Callout intent="danger" role="alert">
                {error}
              </Callout>
            )}
          </div>
        </details>
        <div className="filter-actions">
          {shareHref && (
            <Button small variant="minimal" icon="link" onClick={() => void copyLink()}>
              {text.copyFilterLink}
            </Button>
          )}
          {dirty && applied.children.length > 0 && (
            <Button
              small
              variant="minimal"
              onClick={() => {
                setPending(applied);
                resetInput();
              }}
            >
              {text.resetFilterDraft}
            </Button>
          )}
          {pending.children.length > 0 && (
            <Button
              small
              variant="minimal"
              onClick={() => {
                setPending(emptyFilter());
                resetInput();
              }}
            >
              {text.clearFilters}
            </Button>
          )}
          <Button small intent={dirty ? 'primary' : 'none'} onClick={applyFilters}>
            {text.apply}
          </Button>
        </div>
      </div>
      {copyStatus === 'copied' && (
        <small role="status" className="filter-copy-feedback">
          {text.filterLinkCopied}
        </small>
      )}
      {copyStatus === 'manual' && shareHref && (
        <div className="filter-copy-feedback">
          <small role="status">{text.copyFilterLinkFailed}</small>
          <InputGroup
            aria-label={text.filterLink}
            readOnly
            value={new URL(shareHref, location.origin).href}
            onFocus={event => event.currentTarget.select()}
          />
        </div>
      )}
    </section>
  );
}

interface FilterTreeProps {
  group: FilterGroup;
  type: string;
  scopedTypeLabel: string;
  schema: FilterSchema;
  path: FilterPath;
  active: FilterPath;
  allowRelations: boolean;
  onSwitch: (path: FilterPath) => void;
  onAddGroup: (path: FilterPath) => void;
  onRemove: (path: FilterPath) => void;
  onEdit: (parent: FilterPath, index?: number, condition?: Condition) => void;
  onEditRelation: (parent: FilterPath, index?: number, condition?: RelationCondition) => void;
  onOpenTarget: (path: FilterPath) => void;
}

function FilterTree(props: FilterTreeProps) {
  const {
    group,
    type,
    scopedTypeLabel,
    schema,
    path,
    active,
    allowRelations,
    onSwitch,
    onAddGroup,
    onRemove,
    onEdit,
    onEditRelation,
    onOpenTarget,
  } = props;
  const title = groupTitle(path, scopedTypeLabel);
  const scope = schema.get(type);
  const properties = scope?.properties ?? noProperties;
  const removable = path.length > 0 && path.at(-1) !== 'target';
  const current = path.length === active.length && path.every((index, depth) => index === active[depth]);
  const switchTo = groupOperatorText[group.op === 'all' ? 'any' : 'all'];
  return (
    <section className={`filter-group${current ? ' filter-group-current' : ''}`} aria-label={title}>
      <div className="filter-group-controls">
        <Button
          small
          className="filter-group-operator"
          aria-label={text.changeGroup(title, switchTo)}
          title={text.changeGroup(title, switchTo)}
          onClick={() => onSwitch(path)}
        >
          {groupOperatorText[group.op]}
        </Button>
        {!!properties.size && (
          <Button
            small
            variant="minimal"
            icon="add"
            aria-label={text.composeInGroup(title)}
            onClick={() => onEdit(path)}
          >
            {text.chooseFilterProperty}
          </Button>
        )}
        {allowRelations && (
          <Button
            small
            variant="minimal"
            icon="link"
            aria-label={text.composeRelation(title)}
            onClick={() => onEditRelation(path)}
          >
            {text.chooseRelation}
          </Button>
        )}
        <Button
          small
          variant="minimal"
          icon="folder-new"
          aria-label={text.addNestedGroup(title)}
          onClick={() => onAddGroup(path)}
        >
          {text.addFilterGroup}
        </Button>
        {removable && (
          <Button
            small
            variant="minimal"
            icon="cross"
            aria-label={text.removeGroupAt(title)}
            title={text.removeFilterGroup}
            onClick={() => onRemove(path)}
          />
        )}
      </div>
      {group.children.map((node, index) => {
        const childPath = [...path, index];
        if (node.kind === 'group') return <FilterTree key={index} {...props} group={node} path={childPath} />;
        if (node.kind === 'related') {
          const label = relatedSummary(node, type, schema);
          const relation = scope?.relations.get(node.side);
          const relationName = relation ? relationLabel(relation, schema) : node.side;
          return (
            <div className="filter-leaf filter-relation-leaf" key={index}>
              <Button
                small
                variant="minimal"
                icon="link"
                className="filter-leaf-label"
                title={label}
                aria-label={text.editFilterAt(label)}
                onClick={() => onEditRelation(path, index, node)}
              >
                {label}
              </Button>
              {relation && (
                <Button
                  small
                  variant="minimal"
                  icon="chevron-right"
                  className="filter-open-target"
                  aria-label={text.targetConditionsAt(relationName)}
                  data-related-path={childPath.join('.')}
                  onClick={() => onOpenTarget(childPath)}
                >
                  {text.targetConditions}
                </Button>
              )}
              <Button
                small
                variant="minimal"
                icon="cross"
                aria-label={text.removeFilterAt(label)}
                title={text.removeFilter}
                onClick={() => onRemove(childPath)}
              />
            </div>
          );
        }
        const label = conditionLabel(node, properties);
        return (
          <div className="filter-leaf" key={index}>
            <Button
              small
              variant="minimal"
              className="filter-leaf-label"
              aria-label={text.editFilterAt(label)}
              title={label}
              onClick={() => onEdit(path, index, node)}
            >
              {label}
            </Button>
            <Button
              small
              variant="minimal"
              icon="cross"
              aria-label={text.removeFilterAt(label)}
              title={text.removeFilter}
              onClick={() => onRemove(childPath)}
            />
          </div>
        );
      })}
      {removable && !group.children.length && <span className="filter-empty-group">{text.emptyFilterGroupLabel}</span>}
    </section>
  );
}
