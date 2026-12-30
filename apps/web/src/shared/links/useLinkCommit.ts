// 链接提交与冲突恢复 Hook：负责幂等提交、同键重试、提交期间新输入保护、412 冲突恢复及旧基线防误覆盖。
import { useQueryClient } from '@tanstack/react-query';
import { type RefObject, useCallback, useRef, useState } from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import type { WritableChangeContext } from '../../app/WorkspaceContext';
import {
  createLinkDraft,
  getLink,
  invalidateLinkQueries,
  type LinkDetail,
  type LinkDraftReceipt,
  saveLinkDraft,
} from '../api/links';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
  type QueryKeyScope,
} from '../api/requests';
import {
  buildLinkDraftFromWizard,
  createInitialLinkWizardState,
  type LinkCommitPlan,
  type LinkWizardState,
  serializeLinkDraftContent,
} from './linkModel';
import { type LinkScopeDescriptor, setScopedLinkWizardState } from './linkStore';
import type { LinkBlockingIssue } from './linkValidation';

export interface LinkConflictState {
  readonly active: boolean;
  readonly loadingLatest: boolean;
  readonly latestDetail: LinkDetail | null;
  readonly latestEtag: string | null;
  readonly error: ParsedProblem | null;
}

export interface LinkWizardCommittedPayload {
  readonly receipt: LinkDraftReceipt;
  readonly etag: string;
  readonly wasNew: boolean;
}

export interface UseLinkCommitOptions {
  readonly scope: LinkScopeDescriptor;
  readonly queryScope: QueryKeyScope;
  readonly domainId: string;
  readonly targetKey: string;
  readonly changeId: string | null;
  readonly writableChange: WritableChangeContext | null;
  readonly ensureDraft: ((pendingId?: string) => Promise<string | null>) | null;
  readonly stateRef: RefObject<LinkWizardState>;
  readonly activeIdentityRef: RefObject<string>;
  readonly mountedRef: RefObject<boolean>;
  readonly inFlightCommitRef: RefObject<{
    readonly identity: string;
    readonly plan: LinkCommitPlan;
  } | null>;
  readonly staleBaseline: boolean;
  readonly getBlockingIssues: () => readonly LinkBlockingIssue[];
  readonly replaceState: (next: LinkWizardState) => void;
  readonly commitState: (updater: (prev: LinkWizardState) => LinkWizardState) => void;
  readonly onCommitted: (payload: LinkWizardCommittedPayload) => void;
  readonly onClearStaleBaseline: () => void;
}

const EMPTY_CONFLICT: LinkConflictState = {
  active: false,
  loadingLatest: false,
  latestDetail: null,
  latestEtag: null,
  error: null,
};

const MAX_FOLLOW_UP_SAVES = 4;

function extractCommitProblem(error: unknown, fallback: string): ParsedProblem {
  if (error instanceof ApiProblemError) {
    return error.problem;
  }
  const base = parseProblem(null);
  return {
    ...base,
    title: fallback,
    detail: error instanceof Error && error.message ? error.message : fallback,
  };
}

function isUncertainWriteError(error: unknown): boolean {
  if (error instanceof ApiProblemError) {
    const { status, code, retryable } = error.problem;
    if (status === 0 || code === 'network_error') {
      return true;
    }
    if (status === 408 || status === 429 || status === 502 || status === 503 || status === 504) {
      return true;
    }
    return retryable && status >= 500;
  }
  return false;
}

/** 封装链接整份提交、在途修改保护（首存与重试均生效）及 412 冲突恢复。 */
export function useLinkCommit({
  scope,
  queryScope,
  domainId,
  targetKey,
  changeId,
  writableChange,
  ensureDraft,
  stateRef,
  activeIdentityRef,
  mountedRef,
  inFlightCommitRef,
  staleBaseline,
  getBlockingIssues,
  replaceState,
  commitState,
  onCommitted,
  onClearStaleBaseline,
}: UseLinkCommitOptions) {
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();

  const [submitting, setSubmitting] = useState(false);
  const [commitError, setCommitError] = useState<ParsedProblem | null>(
    () => stateRef.current.pendingCommitError,
  );
  const [followUpNotice, setFollowUpNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<LinkConflictState>(EMPTY_CONFLICT);
  const conflictRef = useRef(conflict);
  conflictRef.current = conflict;

  const resetCommitUi = useCallback((initialError: ParsedProblem | null) => {
    setSubmitting(false);
    setCommitError(initialError);
    setFollowUpNotice(null);
    setConflict(EMPTY_CONFLICT);
  }, []);

  const reloadLatestOnConflict = useCallback(async () => {
    const stableId = stateRef.current.stableId;
    if (!stableId || !changeId) {
      return;
    }
    setConflict((prev) => ({ ...prev, loadingLatest: true, error: null }));
    try {
      const record = await getLink(requestClient, stableId, { change: changeId });
      if (!mountedRef.current) {
        return;
      }
      setConflict({
        active: true,
        loadingLatest: false,
        latestDetail: record.data,
        latestEtag: record.etag,
        error: null,
      });
    } catch (error: unknown) {
      if (!mountedRef.current || isAbortOrStaleError(error)) {
        return;
      }
      setConflict((prev) => ({
        ...prev,
        loadingLatest: false,
        error: extractCommitProblem(error, '读取最新链接版本失败'),
      }));
    }
  }, [changeId, mountedRef, requestClient, stateRef]);

  const acceptLatestOnConflict = useCallback(() => {
    const latest = conflictRef.current.latestDetail;
    const latestEtag = conflictRef.current.latestEtag;
    if (!latest) {
      return;
    }
    const fresh = createInitialLinkWizardState({
      mode: 'edit',
      domainId,
      existingDetail: latest,
      existingEtag: latestEtag,
    });
    replaceState(fresh);
    setScopedLinkWizardState(scope, targetKey, fresh);
    onClearStaleBaseline();
    setCommitError(null);
    setFollowUpNotice(null);
    setConflict(EMPTY_CONFLICT);
  }, [domainId, onClearStaleBaseline, replaceState, scope, targetKey]);

  const rebaseAndKeepLocalOnConflict = useCallback(() => {
    const latest = conflictRef.current.latestDetail;
    const latestEtag = conflictRef.current.latestEtag;
    if (!latest) {
      return;
    }
    const latestRev = typeof latest.revision === 'number' ? latest.revision : null;
    commitState((prev) => ({
      ...prev,
      baselineRevision: latestRev ?? prev.baselineRevision,
      baselineEtag: latestEtag,
      itemRevision: latestRev ?? prev.itemRevision,
      itemEtag: latestEtag,
      pendingCommitPlan: null,
      pendingCommitError: null,
    }));
    onClearStaleBaseline();
    setCommitError(null);
    setFollowUpNotice(null);
    setConflict(EMPTY_CONFLICT);
  }, [commitState, onClearStaleBaseline]);

  const submitOrRetry = useCallback(async () => {
    if (submitting) {
      return;
    }
    if (!writableChange && !ensureDraft) {
      setCommitError({
        status: 403,
        code: 'no_writable_change',
        title: '当前没有可写入的改动单，请先选择或新建个人改动单。',
        detail: '当前没有可写入的改动单，请先选择或新建个人改动单。',
        requestId: null,
        retryable: false,
        fieldErrors: [],
      });
      return;
    }

    const currentState = stateRef.current;
    const saveTarget = writableChange?.captureSaveTarget();
    const expectedIdentity = activeIdentityRef.current;

    const existingPending = currentState.pendingCommitPlan;
    if (existingPending && changeId && existingPending.changeId !== changeId) {
      setCommitError(extractCommitProblem(null, '保存结果待确认，请返回原改动单后重试。'));
      return;
    }

    // 非待确认重放时，若编辑基线已过期，严禁直接覆盖服务端更新版本
    if (!existingPending && staleBaseline) {
      setCommitError({
        status: 412,
        code: 'stale_baseline',
        title: '该链接草稿已有更新，请先按最新版本重新配置后再保存。',
        detail: '该链接草稿已有更新，请先按最新版本重新配置后再保存。',
        requestId: null,
        retryable: false,
        fieldErrors: [],
      });
      return;
    }

    const currentIssues = getBlockingIssues();
    if (!existingPending && currentIssues.length > 0) {
      setCommitError({
        status: 422,
        code: 'link_validation_failed',
        title: currentIssues[0]?.message ?? '请先修正页面中的问题后再保存。',
        detail: currentIssues.map((i) => i.message).join('；'),
        requestId: null,
        retryable: false,
        fieldErrors: [],
      });
      return;
    }

    const latestPayload = buildLinkDraftFromWizard(currentState);
    if (!existingPending && !latestPayload) {
      return;
    }

    let destination = saveTarget?.changeId;
    if (!destination && ensureDraft) {
      setSubmitting(true);
      try {
        const resolved = await ensureDraft(existingPending?.changeId);
        if (!resolved || !mountedRef.current || activeIdentityRef.current !== expectedIdentity) return;
        destination = resolved;
      } catch (error) {
        if (mountedRef.current && activeIdentityRef.current === expectedIdentity) {
          setCommitError(extractCommitProblem(error, '读取工作草稿失败'));
        }
        return;
      } finally {
        if (mountedRef.current && activeIdentityRef.current === expectedIdentity) setSubmitting(false);
      }
    }
    if (!destination) return;

    const initialPlan: LinkCommitPlan =
      existingPending ??
      (currentState.stableId
        ? {
            kind: 'save',
            changeId: destination,
            stableId: currentState.stableId,
            precondition: currentState.itemEtag
              ? { kind: 'existing-draft', etag: currentState.itemEtag }
              : { kind: 'first-draft' },
            idempotencyKey: createIdempotencyKey(),
            payload: latestPayload!,
          }
        : {
            kind: 'create',
            changeId: destination,
            stableId: null,
            precondition: null,
            idempotencyKey: createIdempotencyKey(),
            payload: latestPayload!,
          });

    let activePlan: LinkCommitPlan = initialPlan;
    let activeSaveTarget = saveTarget;
    inFlightCommitRef.current = { identity: expectedIdentity, plan: activePlan };
    setScopedLinkWizardState(scope, targetKey, {
      ...currentState,
      pendingCommitPlan: activePlan,
      pendingCommitError: null,
    });
    setSubmitting(true);
    setCommitError(null);
    setFollowUpNotice(null);

    try {
      let result =
        activePlan.kind === 'create'
          ? await createLinkDraft(requestClient, activePlan.changeId, activePlan.payload, {
              idempotencyKey: activePlan.idempotencyKey,
            })
          : await saveLinkDraft(
              requestClient,
              activePlan.changeId,
              activePlan.stableId ?? '',
              activePlan.payload,
              {
                precondition: activePlan.precondition ?? { kind: 'first-draft' },
                idempotencyKey: activePlan.idempotencyKey,
              },
            );

      const clearInFlightIfSame = (planToClear: LinkCommitPlan): void => {
        if (
          inFlightCommitRef.current?.identity === expectedIdentity &&
          inFlightCommitRef.current.plan === planToClear
        ) {
          inFlightCommitRef.current = null;
        }
      };

      clearInFlightIfSame(activePlan);
      if (!mountedRef.current || activeIdentityRef.current !== expectedIdentity) {
        return;
      }

      writableChange?.applyChangeReceipt(
        { id: result.receipt.changeId, revision: result.receipt.changeRevision },
        activeSaveTarget,
      );

      // 立即把最新稳定编号与单项 ETag 合入状态，保持原 mode 以便关闭后重开同一入口可继续核实补存计划
      const mergeReceiptIntoState = (
        prev: LinkWizardState,
        receipt: LinkDraftReceipt,
        etag: string,
      ): LinkWizardState => ({
        ...prev,
        stableId: receipt.id,
        status: receipt.document.status,
        baselineRevision: receipt.revision,
        baselineEtag: etag,
        itemRevision: receipt.revision,
        itemEtag: etag,
        pendingCommitPlan: null,
        pendingCommitError: null,
      });

      let mergedState = mergeReceiptIntoState(stateRef.current, result.receipt, result.etag);
      replaceState(mergedState);
      setScopedLinkWizardState(scope, targetKey, mergedState);

      // 检查首存或重试期间用户是否继续修改了内容，避免回执静默丢弃未完成输入
      let followUpCount = 0;
      while (followUpCount < MAX_FOLLOW_UP_SAVES) {
        const liveDraft = buildLinkDraftFromWizard(stateRef.current);
        const liveSerialized = serializeLinkDraftContent(liveDraft);
        const confirmedSerialized = serializeLinkDraftContent(activePlan.payload);
        if (liveSerialized === confirmedSerialized) {
          break;
        }

        // 若用户在途修改导致当前表单暂未完整或存在阻断校验错误，不关闭向导也不丢弃输入
        const remainingIssues = getBlockingIssues();
        if (!liveDraft || remainingIssues.length > 0) {
          setSubmitting(false);
          setFollowUpNotice('前一次保存已确认，你期间的新修改已保留，请完善后再保存。');
          await invalidateLinkQueries(queryClient, queryScope, destination);
          return;
        }

        followUpCount += 1;
        activeSaveTarget = writableChange?.captureSaveTarget();
        const followUpPlan: LinkCommitPlan = {
          kind: 'save',
          changeId: destination,
          stableId: result.receipt.id,
          precondition: { kind: 'existing-draft', etag: result.etag },
          idempotencyKey: createIdempotencyKey(),
          payload: liveDraft,
        };
        activePlan = followUpPlan;
        inFlightCommitRef.current = { identity: expectedIdentity, plan: followUpPlan };
        setScopedLinkWizardState(scope, targetKey, {
          ...stateRef.current,
          pendingCommitPlan: followUpPlan,
          pendingCommitError: null,
        });

        result = await saveLinkDraft(
          requestClient,
          followUpPlan.changeId,
          result.receipt.id,
          followUpPlan.payload,
          {
            precondition: followUpPlan.precondition ?? { kind: 'existing-draft', etag: result.etag },
            idempotencyKey: followUpPlan.idempotencyKey,
          },
        );
        clearInFlightIfSame(followUpPlan);
        if (!mountedRef.current || activeIdentityRef.current !== expectedIdentity) {
          return;
        }
        writableChange?.applyChangeReceipt(
          { id: result.receipt.changeId, revision: result.receipt.changeRevision },
          activeSaveTarget,
        );
        mergedState = mergeReceiptIntoState(stateRef.current, result.receipt, result.etag);
        replaceState(mergedState);
        setScopedLinkWizardState(scope, targetKey, mergedState);
      }

      // 超过上限仍有持续输入时，保持向导打开并保留全部新输入与新 ETag，不静默丢弃
      const finalCheckDraft = buildLinkDraftFromWizard(stateRef.current);
      if (
        serializeLinkDraftContent(finalCheckDraft) !==
        serializeLinkDraftContent(activePlan.payload)
      ) {
        setSubmitting(false);
        setFollowUpNotice('已保存上一版修改，当前新增输入已保留，请再次点击保存。');
        await invalidateLinkQueries(queryClient, queryScope, destination);
        return;
      }

      setScopedLinkWizardState(scope, targetKey, null);
      setSubmitting(false);
      await invalidateLinkQueries(queryClient, queryScope, destination);
      if (!mountedRef.current || activeIdentityRef.current !== expectedIdentity) return;

      onCommitted({
        receipt: result.receipt,
        etag: result.etag,
        wasNew: initialPlan.kind === 'create',
      });
    } catch (error: unknown) {
      if (
        inFlightCommitRef.current?.identity === expectedIdentity &&
        inFlightCommitRef.current.plan === activePlan
      ) {
        inFlightCommitRef.current = null;
      }
      if (!mountedRef.current || activeIdentityRef.current !== expectedIdentity) {
        return;
      }
      setSubmitting(false);
      const problem = extractCommitProblem(error, '保存链接失败');
      setCommitError(problem);

      if (problem.status === 412) {
        commitState((prev) => ({
          ...prev,
          pendingCommitPlan: null,
          pendingCommitError: null,
        }));
        setConflict({
          active: true,
          loadingLatest: false,
          latestDetail: null,
          latestEtag: null,
          error: null,
        });
        return;
      }

      if (isUncertainWriteError(error)) {
        commitState((prev) => ({
          ...prev,
          pendingCommitPlan: activePlan,
          pendingCommitError: problem,
        }));
      } else {
        commitState((prev) => ({
          ...prev,
          pendingCommitPlan: null,
          pendingCommitError: null,
        }));
      }
    }
  }, [
    activeIdentityRef,
    changeId,
    commitState,
    ensureDraft,
    getBlockingIssues,
    inFlightCommitRef,
    mountedRef,
    onCommitted,
    queryClient,
    queryScope,
    replaceState,
    requestClient,
    scope,
    staleBaseline,
    stateRef,
    submitting,
    targetKey,
    writableChange,
  ]);

  return {
    submitting,
    commitError,
    followUpNotice,
    conflict,
    resetCommitUi,
    reloadLatestOnConflict,
    acceptLatestOnConflict,
    rebaseAndKeepLocalOnConflict,
    submitOrRetry,
  };
}
