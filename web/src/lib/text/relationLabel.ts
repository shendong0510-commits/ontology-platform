import { resourceLabel } from './displayLabels';
import type { Resource } from '@/lib/model/types';

/** 关系路径说成“链接侧名称 · 属性名称”，名称取当前定义。 */
export function relationLabel(all: Resource[]) {
  return (path: { linkType: string; side: string; targetType: string }[], property?: string) => {
    const sides = path.map(step => {
      const link = all.find(doc => doc.kind === 'linkType' && doc.apiName === step.linkType);
      const side =
        link?.sourceToTarget?.apiName === step.side
          ? link.sourceToTarget
          : link?.targetToSource?.apiName === step.side
            ? link.targetToSource
            : undefined;
      return side?.displayName || step.side;
    });
    const terminal = path.at(-1)?.targetType;
    const prop = property
      ? all
          .find(doc => doc.kind === 'objectType' && doc.apiName === terminal)
          ?.properties?.find(item => item.apiName === property)
      : undefined;
    return [...sides, ...(property ? [prop ? resourceLabel(prop) : property] : [])].join(' · ');
  };
}
