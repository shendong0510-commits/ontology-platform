import type { Resource, Side } from './types';

/** 关系形式由两端基数决定；外键和关联表分别对应一端唯一、两端都不唯一。 */
export type RelationForm = 'oneToOne' | 'oneToMany' | 'manyToOne' | 'manyToMany';

type Ends = { sourceToTarget?: Pick<Side, 'cardinality'>; targetToSource?: Pick<Side, 'cardinality'> };

export function relationForm(link: Ends): RelationForm {
  const toMany = link.sourceToTarget?.cardinality === 'MANY',
    fromMany = link.targetToSource?.cardinality === 'MANY';
  return toMany ? (fromMany ? 'manyToMany' : 'oneToMany') : fromMany ? 'manyToOne' : 'oneToOne';
}

export function withRelationForm(link: Resource, form: RelationForm): Partial<Resource> {
  const side = (many: boolean) => (many ? 'MANY' : 'ONE');
  return {
    sourceToTarget: { ...link.sourceToTarget!, cardinality: side(form === 'oneToMany' || form === 'manyToMany') },
    targetToSource: { ...link.targetToSource!, cardinality: side(form === 'manyToOne' || form === 'manyToMany') },
  };
}

/** 外键落在“多”的一端；一对一按起点存放。 */
export const foreignKeyEnd = (form: RelationForm) => (form === 'oneToMany' ? 'target' : 'source');
