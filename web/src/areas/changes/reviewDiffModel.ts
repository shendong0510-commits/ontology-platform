import type { Difference } from '@/lib/model/types';
import { keepWhole } from '@/areas/kinetics/kineticReadable';

export function expandDifference(diff: Difference): Difference[] {
  const value = diff.after ?? diff.before;
  if (keepWhole(diff.path)) return [diff];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.keys(value).flatMap(key =>
      expandDifference({
        resourceRid: diff.resourceRid,
        path: (diff.path === '/' ? '' : diff.path) + '/' + key,
        before:
          diff.before && typeof diff.before === 'object'
            ? ((diff.before as Record<string, unknown>)[key] ?? null)
            : null,
        after:
          diff.after && typeof diff.after === 'object' ? ((diff.after as Record<string, unknown>)[key] ?? null) : null,
      }),
    );
  }
  if (Array.isArray(value) && value.every(item => item && typeof item === 'object' && 'rid' in item))
    return value.flatMap(item =>
      expandDifference({
        resourceRid: diff.resourceRid,
        path: diff.path + '/' + item.rid,
        before: Array.isArray(diff.before) ? (diff.before.find(p => p.rid === item.rid) ?? null) : null,
        after: Array.isArray(diff.after) ? (diff.after.find(p => p.rid === item.rid) ?? null) : null,
      }),
    );
  return [diff];
}

/** 给人看的字段差异：展开整份新增，略过资源身份和内部修订号。 */
export function readableRows(differences: Difference[], rid: string): Difference[] {
  return differences
    .filter(item => item.resourceRid === rid)
    .flatMap(expandDifference)
    .filter(
      item =>
        !/\/(rid|kind|protected|capabilities|implements)$/.test(item.path) &&
        (!item.path.endsWith('/version') || item.path.endsWith('/valueType/version')) &&
        (!/\/(sharedPropertyType|valueType)$/.test(item.path) || item.before !== item.after),
    );
}

/**
 * 恢复预览的字段行：整个属性被删除时收成一行（写明是哪个属性），其余照常展开；
 * 与审阅页一样略过资源身份、种类、受保护标记和内部修订号。
 */
export function restoreRows(differences: Difference[]): Difference[] {
  return differences
    .flatMap(diff => {
      if (
        /^\/properties\/[^/]+$/.test(diff.path) &&
        diff.before &&
        typeof diff.before === 'object' &&
        (diff.after === null || diff.after === undefined)
      ) {
        const doc = diff.before as { displayName?: string; apiName?: string };
        return [{ ...diff, before: `${doc.displayName ?? ''}（${doc.apiName ?? ''}）`, after: null }];
      }
      return expandDifference(diff);
    })
    .filter(
      item =>
        !/\/(rid|kind|protected|capabilities|implements)$/.test(item.path) &&
        (!item.path.endsWith('/version') || item.path.endsWith('/valueType/version')),
    );
}
