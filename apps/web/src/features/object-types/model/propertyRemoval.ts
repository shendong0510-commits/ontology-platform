// 属性删除/移除前的单属性影响分类模型：仅对有权且已保存属性核对 /uses，严格区分历史引用与核对失败，绝不以失败兜底为无引用。
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../../../shared/api/requests';
import type { DefinitionHit, DefinitionHits } from '../../../shared/api/reusable';

export type PropertyUsesImpactState =
  | { readonly status: 'unsaved' }
  | { readonly status: 'unauthorized' }
  | { readonly status: 'loading' }
  | {
      readonly status: 'error';
      readonly message: string;
      readonly requestId: string | null;
      readonly canRetry: boolean;
    }
  | {
      readonly status: 'ready';
      readonly activeItems: readonly DefinitionHit[];
      readonly previousOnlyItems: readonly DefinitionHit[];
      readonly hasMore: boolean;
    };

/** 仅已保存（具备 stableId）的属性需要发起单属性影响核对；未保存新属性直接删除不多拦一步。 */
export function shouldCheckPropertyRemovalImpact(property: {
  readonly stableId?: string | null;
}): boolean {
  return Boolean(property.stableId?.trim());
}

/** 归类 GET /definitions/{property.stableId}/uses?view=impact 响应，排除所属对象自身后区分当前影响、历史解除项与核对失败。 */
export function classifyPropertyUsesImpact(params: {
  readonly hasStableId: boolean;
  readonly canReadModeling: boolean;
  readonly isPending: boolean;
  readonly error: unknown;
  readonly data: DefinitionHits | undefined;
  readonly ownerObjectId?: string | null;
}): PropertyUsesImpactState {
  const { hasStableId, canReadModeling, isPending, error, data, ownerObjectId } = params;

  if (!hasStableId) {
    return { status: 'unsaved' };
  }
  if (!canReadModeling) {
    return { status: 'unauthorized' };
  }
  if (isPending) {
    return { status: 'loading' };
  }
  if (error && !isAbortOrStaleError(error)) {
    if (error instanceof ApiProblemError) {
      if (error.problem.status === 403) {
        return {
          status: 'error',
          message: '当前无权核对其他定义的引用影响，请勿据此视为无人使用。',
          requestId: error.problem.requestId,
          canRetry: false,
        };
      }
      const detail = error.problem.detail || error.problem.title || '读取属性影响范围失败';
      return {
        status: 'error',
        message: `${detail}（未完成核对，请勿视为无人使用）`,
        requestId: error.problem.requestId,
        canRetry: true,
      };
    }
    const parsed = parseProblem(null);
    return {
      status: 'error',
      message: `${parsed.title || '读取属性影响范围失败'}（未完成核对，请勿视为无人使用）`,
      requestId: parsed.requestId,
      canRetry: true,
    };
  }
  if (!data) {
    return {
      status: 'error',
      message: '未能获取属性影响范围，请勿据此视为无人使用。',
      requestId: null,
      canRetry: true,
    };
  }

  const normalizedOwnerId = ownerObjectId?.trim() || null;
  const activeItems: DefinitionHit[] = [];
  const previousOnlyItems: DefinitionHit[] = [];
  for (const item of data.items) {
    if (normalizedOwnerId && item.kind === 'objectType' && item.id === normalizedOwnerId) {
      continue;
    }
    if (item.previousOnly) {
      previousOnlyItems.push(item);
    } else {
      activeItems.push(item);
    }
  }

  return {
    status: 'ready',
    activeItems,
    previousOnlyItems,
    hasMore: Boolean(data.next),
  };
}
