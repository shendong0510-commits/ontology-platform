// 专用工作草稿复用 Hook：按需调用 POST /api/v1/changes/working-draft 并读回详情核实作者、可写性与主分组，防重复发起与过期回执串写。
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import {
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
} from '../shared/api/accessApi';
import {
  canOpenChangeInDomain,
  type ChangeSet,
  ensureWorkingDraft,
  getChange,
  invalidateChangeQueries,
  verifyWorkingDraftDetail,
  type WorkingDraftVerifyFailureReason,
} from '../shared/api/changes';
import { ApiProblemError } from '../shared/api/requests';
import { useActiveChange } from './changeContext';
import { useAuthenticatedSession, useRequestClient } from './session/SessionContext';
import { useWorkspace } from './WorkspaceContext';

export type WorkingDraftResolution =
  | { readonly status: 'ready'; readonly change: ChangeSet; readonly etag: string }
  | { readonly status: 'stale' }
  | { readonly status: 'error'; readonly error: UiErrorInfo };

export interface UseWorkingDraftResult {
  readonly isPending: boolean;
  readonly error: UiErrorInfo | null;
  readonly resolveWorkingDraft: (mainDomainId: string) => Promise<WorkingDraftResolution>;
  readonly cancel: () => void;
  readonly clearError: () => void;
}

interface InFlightRequest {
  readonly seq: number;
  readonly mainDomainId: string;
  readonly scopeKey: string;
  readonly routeSnapshot: string;
  readonly controller: AbortController;
  readonly promise: Promise<WorkingDraftResolution>;
}

/** 将工作草稿读回核验失败原因转为清晰的可操作提示，不暴露内部技术细节。 */
export function formatWorkingDraftVerifyError(reason: WorkingDraftVerifyFailureReason): string {
  if (reason === 'not_author') {
    return '返回的草稿不属于当前成员，请改选已有改动单或手动新建。';
  }
  if (reason === 'domain_mismatch') {
    return '返回的草稿主分组与所选目标不一致，请改选已有改动单或手动新建。';
  }
  return '返回的草稿当前不可编辑，请改选已有改动单或手动新建。';
}

/** 按需获取或创建当前成员在指定主分组的专用工作草稿，并核实读回详情后才返回可用单据。 */
export function useWorkingDraft(): UseWorkingDraftResult {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const location = useLocation();
  const idempotentKey = useIdempotentKey();

  // 以当前业务路径、查询串与锚点判定页面位置，允许同页同查询仅清空 history.state 的 replace，不误取消在途草稿请求
  const routeSnapshot = `${location.pathname}${location.search}${location.hash}`;
  const { scopeKey, isScopeCurrent } = activeChange;

  const [isPending, setIsPending] = useState(false);
  const [error, setError] = useState<UiErrorInfo | null>(null);

  const isMountedRef = useRef(true);
  const latestScopeKeyRef = useRef(scopeKey);
  const latestRouteSnapshotRef = useRef(routeSnapshot);
  const prevContextRef = useRef<{ scopeKey: string; routeSnapshot: string }>({
    scopeKey,
    routeSnapshot,
  });
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef<InFlightRequest | null>(null);

  const abortInFlight = useCallback(() => {
    requestSeqRef.current += 1;
    const current = inFlightRef.current;
    inFlightRef.current = null;
    if (current) {
      current.controller.abort();
    }
  }, []);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortInFlight();
    };
  }, [abortInFlight]);

  // 切换身份、授权代次、分组、发布号或路由变化时立即作废在途工作草稿请求，防止过期回执回写新上下文
  useLayoutEffect(() => {
    latestScopeKeyRef.current = scopeKey;
    latestRouteSnapshotRef.current = routeSnapshot;
    if (
      prevContextRef.current.scopeKey !== scopeKey ||
      prevContextRef.current.routeSnapshot !== routeSnapshot
    ) {
      prevContextRef.current = { scopeKey, routeSnapshot };
      abortInFlight();
      idempotentKey.resetKey();
      setIsPending(false);
      setError(null);
    }
  }, [scopeKey, routeSnapshot, abortInFlight, idempotentKey]);

  const cancel = useCallback(() => {
    abortInFlight();
    if (isMountedRef.current) {
      setIsPending(false);
    }
  }, [abortInFlight]);

  const clearError = useCallback(() => {
    setError(null);
  }, []);

  const resolveWorkingDraft = useCallback(
    (rawMainDomainId: string): Promise<WorkingDraftResolution> => {
      const targetMainDomainId = rawMainDomainId.trim();
      const capturedScopeKey = latestScopeKeyRef.current;
      const capturedRouteSnapshot = latestRouteSnapshotRef.current;
      const capturedMemberId = session.member.id;
      const capturedQueryScope = workspace.queryScope;

      const existing = inFlightRef.current;
      if (
        existing &&
        existing.mainDomainId === targetMainDomainId &&
        existing.scopeKey === capturedScopeKey &&
        existing.routeSnapshot === capturedRouteSnapshot &&
        !existing.controller.signal.aborted
      ) {
        return existing.promise;
      }

      const targetDomain = session.domains.find((domain) => domain.id === targetMainDomainId);
      if (!targetDomain || !canOpenChangeInDomain(targetDomain)) {
        const permissionError: UiErrorInfo = {
          message: '当前分组没有创建草稿改动单的权限。',
          requestId: null,
          isConflict: false,
          fieldErrors: {},
        };
        if (isMountedRef.current) {
          setError(permissionError);
        }
        return Promise.resolve({ status: 'error', error: permissionError });
      }

      abortInFlight();
      const seq = requestSeqRef.current;
      const controller = new AbortController();
      const key = idempotentKey.resolveKey(`${capturedScopeKey}|${targetMainDomainId}`);

      const isStillCurrent = (): boolean =>
        isMountedRef.current &&
        requestSeqRef.current === seq &&
        !controller.signal.aborted &&
        latestRouteSnapshotRef.current === capturedRouteSnapshot &&
        latestScopeKeyRef.current === capturedScopeKey &&
        isScopeCurrent(capturedScopeKey);

      if (isMountedRef.current) {
        setIsPending(true);
        setError(null);
      }

      const promise = (async (): Promise<WorkingDraftResolution> => {
        try {
          const receipt = await ensureWorkingDraft(
            requestClient,
            { mainDomainId: targetMainDomainId },
            {
              idempotencyKey: key,
              signal: controller.signal,
            },
          );

          idempotentKey.resetKey();
          void invalidateChangeQueries(queryClient, capturedQueryScope, {
            includeList: true,
            includeDetail: false,
            includeTransferCandidates: false,
          });

          if (!isStillCurrent()) {
            return { status: 'stale' };
          }

          const receiptId = receipt?.id?.trim();
          if (!receiptId) {
            const invalidReceiptError: UiErrorInfo = {
              message: '未获取到可用的工作草稿，请重试或改选已有改动单。',
              requestId: null,
              isConflict: false,
              fieldErrors: {},
            };
            setError(invalidReceiptError);
            return { status: 'error', error: invalidReceiptError };
          }

          // 必须按单 ID 读回服务端最新详情，核实本人、可写草稿态与主分组一致后才交回调用方
          const detail = await getChange(requestClient, receiptId, controller.signal);

          if (!isStillCurrent()) {
            return { status: 'stale' };
          }

          const verification = verifyWorkingDraftDetail(
            detail.data,
            capturedMemberId,
            targetMainDomainId,
          );
          if (!verification.ok) {
            const verifyError: UiErrorInfo = {
              message: formatWorkingDraftVerifyError(verification.reason),
              requestId: null,
              isConflict: false,
              fieldErrors: {},
            };
            setError(verifyError);
            return { status: 'error', error: verifyError };
          }

          return {
            status: 'ready',
            change: verification.change,
            etag: detail.etag,
          };
        } catch (caught: unknown) {
          if (shouldIgnoreWriteError(caught) || !isStillCurrent()) {
            return { status: 'stale' };
          }
          if (
            caught instanceof ApiProblemError &&
            !caught.problem.retryable &&
            caught.problem.status >= 400 &&
            caught.problem.status < 500
          ) {
            idempotentKey.resetKey();
          }
          const uiError = toUiError(caught, '准备当前分组的工作草稿失败，请重试或改选已有改动单。');
          setError(uiError);
          return { status: 'error', error: uiError };
        } finally {
          if (inFlightRef.current?.seq === seq) {
            inFlightRef.current = null;
          }
          if (isMountedRef.current && requestSeqRef.current === seq) {
            setIsPending(false);
          }
        }
      })();

      inFlightRef.current = {
        seq,
        mainDomainId: targetMainDomainId,
        scopeKey: capturedScopeKey,
        routeSnapshot: capturedRouteSnapshot,
        controller,
        promise,
      };

      return promise;
    },
    [
      abortInFlight,
      idempotentKey,
      isScopeCurrent,
      queryClient,
      requestClient,
      session.domains,
      session.member.id,
      workspace.queryScope,
    ],
  );

  return {
    isPending,
    error,
    resolveWorkingDraft,
    cancel,
    clearError,
  };
}
