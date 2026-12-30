// 数据资产预选表交接 Hook：一次性消费导航状态、延迟显示核对进度、核验元数据、保护已有草稿与待确认提交。
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { resolveDomainName } from '../../../shared/api/changes';
import {
  buildDataTableDetailQueryKey,
  type DataTableDetailRecord,
} from '../../../shared/api/dataTables';
import { canEditDefinitionsForDomainId } from '../../../shared/api/definitions';
import { isAbortOrStaleError, type QueryKeyScope } from '../../../shared/api/requests';
import type { ObjectTypesScopeDescriptor } from '../model/scopeStore';
import type { MappingWizardState } from './mappingModel';
import {
  buildMappingWizardTargetKey,
  getScopedMappingWizardState,
  hasMeaningfulWizardDraft,
  setScopedMappingWizardState,
} from './mappingStore';
import {
  PreselectedTableDialog,
  type PreselectedTableDialogView,
} from './PreselectedTableDialog';
import {
  type ActiveTableHandoff,
  hasConsumedHandoffToken,
  markHandoffTokenConsumed,
  parsePreselectedTableHandoff,
  verifyPreselectedTableMetadata,
} from './preselectedTableHandoff';

/** 核对超过此阈值才显示轻进度弹窗，避免快速返回时闪现中转对话框。 */
const VERIFY_DIALOG_DELAY_MS = 280;

export interface ReadyPreselectedWizardTarget {
  readonly domainId: string;
  readonly preselectedTable: DataTableDetailRecord | null;
  readonly returnToDataAssets: string | null;
  readonly arrivalChangeSetId: string | null;
}

export interface UsePreselectedTableHandoffOptions {
  readonly scope: ObjectTypesScopeDescriptor;
  readonly queryScope: QueryKeyScope;
  readonly selectedDomainValue: string | null;
  readonly currentChangeSetId: string | null;
  readonly hasWritableChange: boolean;
  readonly onHandoffArrived: (handoff: ActiveTableHandoff) => void;
  readonly onReadyToOpenWizard: (target: ReadyPreselectedWizardTarget) => void;
}

export interface UsePreselectedTableHandoffResult {
  readonly isActive: boolean;
  readonly startVerification: (handoff: ActiveTableHandoff, targetDomainId: string) => void;
  readonly showBlocked: (handoff: ActiveTableHandoff, title: string, message: string) => void;
  readonly returnToDataAssets: (returnTo: string, arrivalChangeSetId: string | null) => void;
  readonly renderHandoffDialog: () => ReactNode;
}

type HandoffStage =
  | {
      readonly kind: 'verifying';
      readonly handoff: ActiveTableHandoff;
      readonly expectedDomainScope: string | null;
      readonly expectedChangeSetId: string | null;
      readonly targetDomainId: string;
      readonly attempt: number;
    }
  | {
      readonly kind: 'blocked';
      readonly handoff: ActiveTableHandoff;
      readonly expectedDomainScope: string | null;
      readonly expectedChangeSetId: string | null;
      readonly targetDomainId: string | null;
      readonly title: string;
      readonly message: string;
      readonly requestId: string | null;
      readonly retryable: boolean;
      readonly watchScope: boolean;
    }
  | {
      readonly kind: 'confirm-version';
      readonly handoff: ActiveTableHandoff;
      readonly expectedDomainScope: string | null;
      readonly expectedChangeSetId: string | null;
      readonly targetDomainId: string;
      readonly detailRecord: DataTableDetailRecord;
      readonly revisionChanged: boolean;
    }
  | {
      readonly kind: 'confirm-draft';
      readonly handoff: ActiveTableHandoff;
      readonly expectedDomainScope: string | null;
      readonly expectedChangeSetId: string | null;
      readonly targetDomainId: string;
      readonly detailRecord: DataTableDetailRecord;
      readonly existingState: MappingWizardState;
      readonly hasPendingCommit: boolean;
    };

/** 协调预选表核验与冲突保护；域与改动单前置选择统一交由对象页主流程处理。 */
export function usePreselectedTableHandoff({
  scope,
  queryScope,
  selectedDomainValue,
  currentChangeSetId,
  hasWritableChange,
  onHandoffArrived,
  onReadyToOpenWizard,
}: UsePreselectedTableHandoffOptions): UsePreselectedTableHandoffResult {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();

  const [stage, setStage] = useState<HandoffStage | null>(null);
  const [showVerifyProgress, setShowVerifyProgress] = useState(false);
  const activeTokenRef = useRef<string | null>(null);
  const onHandoffArrivedRef = useRef(onHandoffArrived);
  onHandoffArrivedRef.current = onHandoffArrived;

  const returnToDataAssets = useCallback(
    (returnTo: string, arrivalChangeSetId: string | null) => {
      const historyIdx =
        typeof window !== 'undefined' &&
        window.history.state &&
        typeof (window.history.state as { idx?: unknown }).idx === 'number'
          ? (window.history.state as { idx: number }).idx
          : 0;
      if (currentChangeSetId === arrivalChangeSetId && historyIdx > 0) {
        navigate(-1);
        return;
      }
      navigate(returnTo, { replace: true });
    },
    [currentChangeSetId, navigate],
  );

  const showBlocked = useCallback(
    (handoff: ActiveTableHandoff, title: string, message: string) => {
      setStage({
        kind: 'blocked',
        handoff,
        expectedDomainScope: selectedDomainValue,
        expectedChangeSetId: currentChangeSetId,
        targetDomainId: null,
        title,
        message,
        requestId: null,
        retryable: false,
        watchScope: false,
      });
    },
    [currentChangeSetId, selectedDomainValue],
  );

  const startVerification = useCallback(
    (handoff: ActiveTableHandoff, targetDomainId: string) => {
      setShowVerifyProgress(false);
      setStage({
        kind: 'verifying',
        handoff,
        expectedDomainScope: selectedDomainValue,
        expectedChangeSetId: currentChangeSetId,
        targetDomainId,
        attempt: 0,
      });
    },
    [currentChangeSetId, selectedDomainValue],
  );

  // 1. 一次性消费来自数据资产的最小路由状态，消费后立即清除 history state
  useEffect(() => {
    const parsed = parsePreselectedTableHandoff(location.state);
    if (!parsed) {
      return;
    }
    if (activeTokenRef.current === parsed.token) {
      return;
    }
    if (hasConsumedHandoffToken(parsed.token)) {
      navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
      return;
    }

    markHandoffTokenConsumed(parsed.token);
    activeTokenRef.current = parsed.token;
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });

    if (parsed.memberId !== session.member.id) {
      return;
    }
    const active: ActiveTableHandoff = {
      payload: parsed,
      arrivalChangeSetId: currentChangeSetId,
    };
    if (parsed.authzGeneration !== session.authzGeneration) {
      showBlocked(
        active,
        '权限已更新',
        '当前权限已更新，请返回数据资产重新核对表状态后再创建对象。',
      );
      return;
    }
    onHandoffArrivedRef.current(active);
  }, [
    currentChangeSetId,
    location.pathname,
    location.search,
    location.state,
    navigate,
    session.authzGeneration,
    session.member.id,
    showBlocked,
  ]);

  // 2. 核验超过阈值才显示轻进度框，避免正常快速返回时闪现中转弹窗
  useEffect(() => {
    if (stage?.kind !== 'verifying') {
      setShowVerifyProgress(false);
      return;
    }
    setShowVerifyProgress(false);
    const timer = window.setTimeout(() => {
      setShowVerifyProgress(true);
    }, VERIFY_DIALOG_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [stage]);

  // 3. 核验或确认期间成员、授权代次、工作区域或改动单被切换时立即隔离中止
  useEffect(() => {
    if (!stage) {
      return;
    }
    if (stage.handoff.payload.memberId !== session.member.id) {
      setStage(null);
      return;
    }
    if (stage.handoff.payload.authzGeneration !== session.authzGeneration) {
      if (stage.kind !== 'blocked' || stage.title !== '权限已更新') {
        showBlocked(
          stage.handoff,
          '权限已更新',
          '当前权限已更新，请返回数据资产重新核对表状态后再创建对象。',
        );
      }
      return;
    }
    const shouldWatchScope = stage.kind !== 'blocked' || stage.watchScope;
    if (
      shouldWatchScope &&
      (selectedDomainValue !== stage.expectedDomainScope ||
        currentChangeSetId !== stage.expectedChangeSetId)
    ) {
      setStage(null);
    }
  }, [
    currentChangeSetId,
    selectedDomainValue,
    session.authzGeneration,
    session.member.id,
    showBlocked,
    stage,
  ]);

  const openOrProtectExistingDraft = useCallback(
    (
      handoff: ActiveTableHandoff,
      expectedDomainScope: string | null,
      expectedChangeSetId: string | null,
      targetDomainId: string,
      detailRecord: DataTableDetailRecord,
    ) => {
      const targetKey = buildMappingWizardTargetKey('create', targetDomainId, null);
      const existingState = getScopedMappingWizardState(scope, targetKey);
      const hasPendingCommit = Boolean(existingState?.pendingCommitPlan);
      const hasOtherTableDraft = Boolean(
        existingState &&
          hasMeaningfulWizardDraft(existingState) &&
          existingState.mainTableBinding?.tableId !== detailRecord.data.table.id,
      );

      if (existingState && (hasPendingCommit || hasOtherTableDraft)) {
        setStage({
          kind: 'confirm-draft',
          handoff,
          expectedDomainScope,
          expectedChangeSetId,
          targetDomainId,
          detailRecord,
          existingState,
          hasPendingCommit,
        });
        return;
      }

      setStage(null);
      onReadyToOpenWizard({
        domainId: targetDomainId,
        preselectedTable: detailRecord,
        returnToDataAssets: handoff.payload.returnTo,
        arrivalChangeSetId: handoff.arrivalChangeSetId,
      });
    },
    [onReadyToOpenWizard, scope],
  );

  // 4. 在目标可写域下向服务端重取表元数据与使用状态
  useEffect(() => {
    if (!stage || stage.kind !== 'verifying') {
      return;
    }
    if (!hasWritableChange || !canEditDefinitionsForDomainId(session, stage.targetDomainId)) {
      setStage({
        kind: 'blocked',
        handoff: stage.handoff,
        expectedDomainScope: stage.expectedDomainScope,
        expectedChangeSetId: stage.expectedChangeSetId,
        targetDomainId: stage.targetDomainId,
        title: '无法从此表新建对象',
        message: !hasWritableChange
          ? '当前改动单已不可编辑，请重新选择可写改动单后再试。'
          : '当前账号对所选分组没有对象建模编辑权限。',
        requestId: null,
        retryable: false,
        watchScope: true,
      });
      return;
    }

    const controller = new AbortController();
    const { handoff, expectedDomainScope, expectedChangeSetId, targetDomainId } = stage;

    void verifyPreselectedTableMetadata({
      requestClient,
      tableId: handoff.payload.tableId,
      expectedRevision: handoff.payload.expectedRevision,
      expectedRelease: handoff.payload.release,
      currentRelease: sessionState.currentRelease,
      domainId: targetDomainId,
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted) {
          return;
        }
        if (result.kind === 'blocked') {
          setStage({
            kind: 'blocked',
            handoff,
            expectedDomainScope,
            expectedChangeSetId,
            targetDomainId,
            title: result.title,
            message: result.message,
            requestId: result.requestId,
            retryable: result.retryable,
            watchScope: true,
          });
          return;
        }

        queryClient.setQueryData(
          buildDataTableDetailQueryKey(queryScope, result.detailRecord.data.table.id, targetDomainId),
          result.detailRecord,
        );

        if (result.revisionChanged || result.releaseChanged) {
          setStage({
            kind: 'confirm-version',
            handoff,
            expectedDomainScope,
            expectedChangeSetId,
            targetDomainId,
            detailRecord: result.detailRecord,
            revisionChanged: result.revisionChanged,
          });
          return;
        }

        openOrProtectExistingDraft(
          handoff,
          expectedDomainScope,
          expectedChangeSetId,
          targetDomainId,
          result.detailRecord,
        );
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || isAbortOrStaleError(error)) {
          return;
        }
        setStage({
          kind: 'blocked',
          handoff,
          expectedDomainScope,
          expectedChangeSetId,
          targetDomainId,
          title: '核对数据表失败',
          message: '读取数据表信息失败，请稍后重试。',
          requestId: null,
          retryable: true,
          watchScope: true,
        });
      });

    return () => {
      controller.abort();
    };
  }, [
    hasWritableChange,
    openOrProtectExistingDraft,
    queryClient,
    queryScope,
    requestClient,
    session,
    sessionState.currentRelease,
    stage,
  ]);

  const dialogView: PreselectedTableDialogView | null = (() => {
    if (!stage) {
      return null;
    }
    if (stage.kind === 'verifying') {
      return showVerifyProgress ? { kind: 'verifying' } : null;
    }
    if (stage.kind === 'blocked') {
      return {
        kind: 'blocked',
        title: stage.title,
        message: stage.message,
        requestId: stage.requestId,
        retryable: stage.retryable && Boolean(stage.targetDomainId),
      };
    }
    if (stage.kind === 'confirm-version') {
      return {
        kind: 'confirm-version',
        tableName: stage.detailRecord.data.table.name,
        revisionChanged: stage.revisionChanged,
      };
    }
    return {
      kind: 'confirm-draft',
      targetDomainName: resolveDomainName(session.domains, stage.targetDomainId),
      existingTableName: stage.existingState.mainTableBinding?.name ?? '未选定表',
      nextTableName: stage.detailRecord.data.table.name,
      hasPendingCommit: stage.hasPendingCommit,
    };
  })();

  const handleReturnFromDialog = useCallback(() => {
    if (!stage) {
      return;
    }
    const { handoff } = stage;
    setStage(null);
    returnToDataAssets(handoff.payload.returnTo, handoff.arrivalChangeSetId);
  }, [returnToDataAssets, stage]);

  const handleRetryFromDialog = useCallback(() => {
    if (!stage || stage.kind !== 'blocked' || !stage.targetDomainId) {
      return;
    }
    setStage({
      kind: 'verifying',
      handoff: stage.handoff,
      expectedDomainScope: stage.expectedDomainScope,
      expectedChangeSetId: stage.expectedChangeSetId,
      targetDomainId: stage.targetDomainId,
      attempt: Date.now(),
    });
  }, [stage]);

  const handleConfirmVersionFromDialog = useCallback(() => {
    if (!stage || stage.kind !== 'confirm-version') {
      return;
    }
    openOrProtectExistingDraft(
      stage.handoff,
      stage.expectedDomainScope,
      stage.expectedChangeSetId,
      stage.targetDomainId,
      stage.detailRecord,
    );
  }, [openOrProtectExistingDraft, stage]);

  const handleReplaceDraftFromDialog = useCallback(() => {
    if (!stage || stage.kind !== 'confirm-draft' || stage.hasPendingCommit) {
      return;
    }
    const targetKey = buildMappingWizardTargetKey('create', stage.targetDomainId, null);
    setScopedMappingWizardState(scope, targetKey, null);
    const { handoff, targetDomainId, detailRecord } = stage;
    setStage(null);
    onReadyToOpenWizard({
      domainId: targetDomainId,
      preselectedTable: detailRecord,
      returnToDataAssets: handoff.payload.returnTo,
      arrivalChangeSetId: handoff.arrivalChangeSetId,
    });
  }, [onReadyToOpenWizard, scope, stage]);

  const handleResumeExistingFromDialog = useCallback(() => {
    if (!stage || stage.kind !== 'confirm-draft') {
      return;
    }
    const { targetDomainId } = stage;
    setStage(null);
    onReadyToOpenWizard({
      domainId: targetDomainId,
      preselectedTable: null,
      returnToDataAssets: null,
      arrivalChangeSetId: null,
    });
  }, [onReadyToOpenWizard, stage]);

  const renderHandoffDialog = (): ReactNode => (
    <PreselectedTableDialog
      view={dialogView}
      onReturnToAssets={handleReturnFromDialog}
      onStay={() => setStage(null)}
      onRetry={handleRetryFromDialog}
      onConfirmVersion={handleConfirmVersionFromDialog}
      onReplaceDraft={handleReplaceDraftFromDialog}
      onResumeExistingDraft={handleResumeExistingFromDialog}
    />
  );

  return {
    isActive: stage !== null,
    startVerification,
    showBlocked,
    returnToDataAssets,
    renderHandoffDialog,
  };
}
