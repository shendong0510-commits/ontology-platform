import type { Resource } from '@/lib/model/types';

export interface Backing {
  objectType: string;
  sourceLink: string;
  targetLink: string;
}

/** 中间对象的一条腿：从中间类型以多对一指向端点的链接。 */
export function legsTo(all: Resource[], middle: string, end?: string): Resource[] {
  return all.filter(
    link =>
      link.kind === 'linkType' &&
      !link.objectBacking &&
      ((link.source === middle &&
        link.target === end &&
        link.sourceToTarget?.cardinality === 'ONE' &&
        link.targetToSource?.cardinality === 'MANY') ||
        (link.target === middle &&
          link.source === end &&
          link.targetToSource?.cardinality === 'ONE' &&
          link.sourceToTarget?.cardinality === 'MANY')),
  );
}

/** 能承载这条关系的类型：不是两端本身，并且对两端各有一条多对一链接。 */
export function middleTypes(all: Resource[], source?: string, target?: string): Resource[] {
  return all.filter(
    doc =>
      doc.kind === 'objectType' &&
      doc.apiName !== source &&
      doc.apiName !== target &&
      legsTo(all, doc.apiName, source).length > 0 &&
      legsTo(all, doc.apiName, target).length > 0,
  );
}

export function defaultBacking(all: Resource[], middle: string, source?: string, target?: string): Backing {
  const sourceLink = legsTo(all, middle, source)[0]?.apiName ?? '';
  return {
    objectType: middle,
    sourceLink,
    targetLink: legsTo(all, middle, target).find(link => link.apiName !== sourceLink)?.apiName ?? '',
  };
}
