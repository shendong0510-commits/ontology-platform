import { MenuItem } from '@blueprintjs/core';
import { Suggest } from '@blueprintjs/select';
import { useEffect, useMemo, useState } from 'react';
import { prefix, request } from '@/lib/api/api';
import { useWorkspace } from '@/lib/state/context';
import { resourceLabel } from '@/lib/text/displayLabels';
import type { ObjectPage } from '@/lib/api/explorerApi';
import { actionText as text } from '@/lib/text/uiText';
import { useRefTitles } from './useRefTitles';

const PAGE = 20;
interface Item {
  key: string;
  title: string;
}

/**
 * 按名称或编号找一个对象。列表随输入查询，不受条数限制；
 * 这一类只有一个对象时自动选上；读不到列表时可以直接用输入的编号。
 */
export function ObjectPicker({
  id,
  type,
  value,
  onChange,
}: {
  id: string;
  type: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { profile, token, resources } = useWorkspace();
  const definition = resources?.find(doc => doc.kind === 'objectType' && doc.apiName === type);
  const keyProperty = definition?.properties?.find(prop => prop.apiName === definition.primaryKey);
  const titleName = definition?.titleProperty;
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [more, setMore] = useState(false);
  const refs = useMemo(() => (value ? [{ objectType: type, primaryKey: value }] : []), [type, value]);
  const titleOf = useRefTitles(refs);
  const selected: Item | null = value
    ? {
        key: value,
        title: items.find(item => item.key === value)?.title ?? titleOf({ objectType: type, primaryKey: value }) ?? '',
      }
    : null;

  useEffect(() => {
    const controller = new AbortController();
    const wanted = query.trim();
    const conditions = wanted
      ? [
          ...(titleName ? [{ property: titleName, op: 'contains', value: wanted }] : []),
          ...(keyProperty?.dataType.base === 'string'
            ? [{ property: keyProperty.apiName, op: 'contains', value: wanted }]
            : keyProperty && /^-?\d+$/.test(wanted)
              ? [{ property: keyProperty.apiName, op: 'eq', value: Number(wanted) }]
              : []),
        ]
      : [];
    const timer = setTimeout(
      () => {
        request<ObjectPage>(
          `${prefix(profile)}/objects/${encodeURIComponent(type)}/search`,
          token,
          'POST',
          {
            pageSize: PAGE,
            ...(titleName ? { select: [titleName] } : { select: [] }),
            ...(conditions.length ? { filter: conditions.length > 1 ? { any: conditions } : conditions[0] } : {}),
          },
          controller.signal,
        )
          .then(page => {
            const found = page.data.items.map(item => ({
              key: String(item.primaryKey),
              title: String(item.title ?? ''),
            }));
            setItems(found);
            setMore(!!page.data.nextCursor);
            if (!wanted && found.length === 1 && !page.data.nextCursor && !value) onChange(found[0].key);
          })
          .catch(() => {
            if (!controller.signal.aborted) setItems([]);
          });
      },
      wanted ? 220 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // 选中值变化不重查。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, type, profile, token, titleName, keyProperty?.apiName]);

  const label = definition ? resourceLabel(definition) : type;
  return (
    <Suggest<Item>
      fill
      items={items}
      query={query}
      onQueryChange={next => setQuery(next)}
      itemsEqual="key"
      selectedItem={selected}
      inputValueRenderer={item => (item.title ? `${item.title}（${item.key}）` : item.key)}
      itemRenderer={(item, { handleClick, handleFocus, modifiers, ref }) =>
        modifiers.matchesPredicate ? (
          <MenuItem
            key={item.key}
            ref={ref}
            active={modifiers.active}
            selected={item.key === value}
            roleStructure="listoption"
            text={item.title || item.key}
            label={item.title ? item.key : undefined}
            multiline
            onClick={handleClick}
            onFocus={handleFocus}
          />
        ) : null
      }
      itemListRenderer={({ renderItem, renderCreateItem, itemsParentRef, menuProps }) => (
        <ul className="bp6-menu object-picker-menu" ref={itemsParentRef} {...menuProps}>
          {items.map(renderItem)}
          {!items.length && renderCreateItem()}
          {more && <li className="object-picker-more">{text.pickMore}</li>}
        </ul>
      )}
      createNewItemFromQuery={next => ({ key: next.trim(), title: '' })}
      createNewItemRenderer={(next, active, handleClick) => (
        <MenuItem
          icon="key"
          active={active}
          roleStructure="listoption"
          text={text.useKey(next.trim())}
          onClick={handleClick}
        />
      )}
      onItemSelect={item => {
        onChange(item.key);
        setQuery('');
      }}
      resetOnSelect
      noResults={<MenuItem disabled text={text.noObjects} roleStructure="listoption" />}
      inputProps={{
        id,
        leftIcon: 'cube',
        autoComplete: 'off',
        placeholder: text.pickPlaceholder(label),
      }}
      popoverProps={{ minimal: true, matchTargetWidth: true }}
    />
  );
}
