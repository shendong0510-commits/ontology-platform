import { useEffect, useState } from 'react';
import type { ObjectRef } from '@/lib/api/actionsApi';
import { prefix, request } from '@/lib/api/api';
import { useWorkspace } from '@/lib/state/context';

const CHUNK = 100;
const keyOf = (ref: ObjectRef) => `${ref.objectType}/${ref.primaryKey}`;

/**
 * 把对象引用换成对象标题，按类型分批查。
 * 查不到或没有权限时不报错，调用处显示主键。
 */
export function useRefTitles(refs: ObjectRef[]) {
  const { profile, token, resources } = useWorkspace();
  const [titles, setTitles] = useState<Record<string, string>>({});
  const signature = [...new Set(refs.map(keyOf))].sort().join('\n');
  useEffect(() => {
    const controller = new AbortController();
    const byType = new Map<string, Set<string | number>>();
    for (const ref of refs)
      byType.set(ref.objectType, (byType.get(ref.objectType) ?? new Set()).add(ref.primaryKey as string | number));
    void (async () => {
      const found: Record<string, string> = {};
      for (const [objectType, keys] of byType) {
        const type = resources?.find(doc => doc.kind === 'objectType' && doc.apiName === objectType);
        if (!type?.primaryKey || !type.titleProperty) continue;
        const list = [...keys];
        for (let at = 0; at < list.length; at += CHUNK) {
          try {
            const page = await request<{ items: { primaryKey: string | number; title: string | null }[] }>(
              `${prefix(profile)}/objects/${encodeURIComponent(objectType)}/search`,
              token,
              'POST',
              {
                filter: { property: type.primaryKey, op: 'in', value: list.slice(at, at + CHUNK) },
                select: [...new Set([type.primaryKey, type.titleProperty])],
                pageSize: CHUNK,
              },
              controller.signal,
            );
            for (const item of page.data.items)
              if (item.title) found[`${objectType}/${item.primaryKey}`] = String(item.title);
          } catch {
            if (controller.signal.aborted) return;
          }
        }
      }
      if (!controller.signal.aborted) setTitles(found);
    })();
    return () => controller.abort();
    // 引用集合的内容变了才重新查。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, profile, token, resources]);
  return (ref: ObjectRef) => titles[keyOf(ref)];
}
