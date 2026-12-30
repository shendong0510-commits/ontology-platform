// 更新基线与合并冲突 API 适配：封装 rebase、读取批次、逐项保存冲突选择、完成合并及对应缓存刷新。
import type { QueryClient } from '@tanstack/react-query';
import { formatRevisionEtag } from './accessApi';
import { CHANGES_API_PREFIX, type ConditionalChangeWriteOptions } from './changes';
import type {
  ChangeReceipt,
  MergeBatch,
  MergeChoice,
  MergeConflict,
  MergeReceipt,
} from './generated';
import {
  buildQueryKey,
  type QueryKeyScope,
  type RequestClient,
  type ScopedQueryKey,
} from './requests';
import { invalidateReviewQueries } from './reviews';

export type { ChangeReceipt, MergeBatch, MergeChoice, MergeConflict, MergeReceipt };

export const MERGE_RESOURCES = {
  batch: 'changes:merge-batch',
} as const;

export interface MergeBatchRecord {
  data: MergeBatch;
  /** 该合并批次自身的强 ETag（用于 PUT 冲突选择与 POST 完成合并的 If-Match）。 */
  etag: string;
}

export interface InvalidateMergeQueriesOptions {
  changeId?: string;
  batchId?: string;
}

/** 生成合并批次详情缓存键：按成员、授权代次、域、当前发布号、改动单与批次号隔离。 */
export function buildMergeBatchQueryKey(
  scope: QueryKeyScope,
  changeId: string,
  batchId: string,
  domainScope?: string | null,
): ScopedQueryKey {
  return buildQueryKey(
    MERGE_RESOURCES.batch,
    {
      memberId: scope.memberId,
      authzGeneration: scope.authzGeneration,
      domainId: domainScope !== undefined ? domainScope : scope.domainId,
      release: scope.release,
      changeSetId: changeId,
    },
    { changeId, batchId },
  );
}

/** 按整单强 ETag 发起更新到最新发布；无冲突时直接返回新修订与新基线，有冲突时返回待处理 mergeBatchId。 */
export async function rebaseChange(
  requestClient: RequestClient,
  changeId: string,
  options: ConditionalChangeWriteOptions,
): Promise<MergeReceipt> {
  const response = await requestClient.post<MergeReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/rebase`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 读取指定合并批次的冲突清单、三份原文与批次强 ETag；保留 base/current/draft 键的存在性语义。 */
export async function getMergeBatch(
  requestClient: RequestClient,
  changeId: string,
  batchId: string,
  signal?: AbortSignal,
): Promise<MergeBatchRecord> {
  const response = await requestClient.get<MergeBatch>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/merges/${encodeURIComponent(batchId)}`,
    { signal },
  );
  const data = response.data;
  const normalized: MergeBatch = {
    ...data,
    conflicts: Array.isArray(data.conflicts) ? data.conflicts : [],
  };
  return {
    data: normalized,
    etag: response.meta.etag ?? formatRevisionEtag(normalized.revision),
  };
}

/**
 * 按批次强 ETag 保存单项冲突选择：
 * 原样传回 pointer，选 draft/current 时省略 value，选 manual 时传递实际字段值；返回批次新修订号。
 */
export async function resolveMergeConflict(
  requestClient: RequestClient,
  changeId: string,
  batchId: string,
  conflictId: string,
  choice: MergeChoice,
  options: ConditionalChangeWriteOptions,
): Promise<ChangeReceipt> {
  const payload: MergeChoice =
    choice.choice === 'manual'
      ? {
          pointer: choice.pointer,
          choice: 'manual',
          value: choice.value,
        }
      : {
          pointer: choice.pointer,
          choice: choice.choice,
        };

  const response = await requestClient.put<ChangeReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/merges/${encodeURIComponent(batchId)}/conflicts/${encodeURIComponent(conflictId)}`,
    payload,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

/** 按批次强 ETag 一次性应用全部自动合并与手选结果，返回更新后的整单修订号与新基线发布号。 */
export async function completeMergeBatch(
  requestClient: RequestClient,
  changeId: string,
  batchId: string,
  options: ConditionalChangeWriteOptions,
): Promise<MergeReceipt> {
  const response = await requestClient.post<MergeReceipt>(
    `${CHANGES_API_PREFIX}/${encodeURIComponent(changeId)}/merges/${encodeURIComponent(batchId)}/complete`,
    undefined,
    {
      idempotencyKey: options.idempotencyKey,
      precondition: { kind: 'existing-resource', etag: options.etag },
      signal: options.signal,
    },
  );
  return response.data;
}

function matchesMemberScope(keyScope: unknown, target: QueryKeyScope): boolean {
  if (!keyScope || typeof keyScope !== 'object') {
    return false;
  }
  const candidate = keyScope as Partial<QueryKeyScope>;
  return (
    candidate.memberId === target.memberId &&
    candidate.authzGeneration === target.authzGeneration
  );
}

/**
 * 合并批次变化或完成后刷新对应改动单详情、列表、影响范围、批次缓存以及本单下已缓存的草稿定义（便于重读新单项 ETag），
 * 绝不影响其他改动单或其他成员缓存。
 */
export async function invalidateMergeQueries(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  options: InvalidateMergeQueriesOptions = {},
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({
      predicate: (query) => {
        const [resource, keyScope, params] = query.queryKey;
        if (!matchesMemberScope(keyScope, scope)) {
          return false;
        }
        if (resource === MERGE_RESOURCES.batch) {
          if (options.changeId && params && typeof params === 'object') {
            const p = params as { changeId?: unknown; batchId?: unknown };
            if (p.changeId !== options.changeId) {
              return false;
            }
            if (options.batchId && p.batchId !== options.batchId) {
              return false;
            }
          }
          return true;
        }
        // 同步使本改动单下已缓存的草稿定义失效，避免合并完成后沿用旧单项 ETag
        if (options.changeId && keyScope && typeof keyScope === 'object') {
          return (keyScope as Partial<QueryKeyScope>).changeSetId === options.changeId;
        }
        return false;
      },
    }),
    invalidateReviewQueries(queryClient, scope, {
      changeId: options.changeId,
      includeList: true,
      includeDetail: true,
      includeSummary: true,
      includeImpact: true,
      includePendingTasks: false,
      includeSubmission: false,
      includeChangeTasks: false,
    }),
  ]);
}

/** 授权失效或单据不可见时立即清除本单合并批次缓存，避免保留受限原文。 */
export function removeMergeBatchCache(
  queryClient: QueryClient,
  scope: QueryKeyScope,
  changeId: string,
  batchId?: string,
): void {
  queryClient.removeQueries({
    predicate: (query) => {
      const [resource, keyScope, params] = query.queryKey;
      if (resource !== MERGE_RESOURCES.batch || !matchesMemberScope(keyScope, scope)) {
        return false;
      }
      if (!params || typeof params !== 'object') {
        return true;
      }
      const p = params as { changeId?: unknown; batchId?: unknown };
      if (p.changeId !== changeId) {
        return false;
      }
      if (batchId && p.batchId !== batchId) {
        return false;
      }
      return true;
    },
  });
}
