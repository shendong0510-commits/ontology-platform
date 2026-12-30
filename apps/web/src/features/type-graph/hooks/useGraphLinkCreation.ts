// 类型图建链编排 Hook：统一承接拖线与键盘“新建关系”入口，按权校验、原地选单/开单、确认归属域并复用 LinkWizardDialog。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useAuthenticatedSession,
  useSessionState,
} from '../../../app/session/SessionContext';
import {
  useActiveChange,
  useWorkspace,
  useWritableChange,
} from '../../../app/WorkspaceContext';
import {
  canAccessChanges,
  type ChangeSet,
  getEditableChangeDomains,
  resolveDomainName,
} from '../../../shared/api/changes';
import {
  canEditDefinitionsForDomainId,
  canEditDefinitionsInDomain,
  canReadModelingForDomainId,
  getWritableDefinitionDomains,
} from '../../../shared/api/definitions';
import type { SessionDomain } from '../../../shared/api/requests';
import type { DefinitionHit } from '../../../shared/api/typeGraph';
import {
  buildLinkScopeKey,
  type LinkScopeDescriptor,
  type LinkWizardCommittedPayload,
  pruneOtherLinkAuthScopes,
} from '../../../shared/links';
import { useToast } from '../../../shared/ui';
import type { BorderAnchor } from '../geometry/edgeRouting';
import { rememberAnchor } from '../model/borderAnchors';
import {
  type GraphLinkTargetDomainResolution,
  resolveGraphLinkTargetDomain,
} from '../model/linkTargetDomain';

export interface GraphLinkWizardLaunch {
  readonly domainId: string;
  readonly fromObjectId: string;
  readonly toObjectId: string | null;
  readonly scopeKey: string;
}

interface PendingGraphLinkIntent {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly fromObjectId: string;
  readonly toObjectId: string | null;
  readonly targetDomainId: string | null;
  readonly preferredDomainId: string | null;
  readonly candidateDomainIds: readonly string[];
  readonly requireExplicitChoice: boolean;
  readonly originDomainScope: string | null;
  readonly waitingForChange: boolean;
}

export interface UseGraphLinkCreationParams {
  readonly visibleNodes: readonly DefinitionHit[];
  readonly onLinkCommitted: (linkId: string, changeId: string) => void;
}

/** 管理类型图拖线建链与键盘新建关系的完整权限、选单、开单与域确认状态机。 */
export function useGraphLinkCreation({
  visibleNodes,
  onLinkCommitted,
}: UseGraphLinkCreationParams) {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();
  const { show: showToast } = useToast();

  const {
    activeDomain,
    isAllDomainsSelected,
    selectDomain,
    selectedDomainValue,
  } = workspace;
  const activeDomainId = activeDomain?.id ?? null;
  const hasWritableChange = Boolean(writableChange);
  const activeChangeStatus = activeChange.status;
  const activeChangeRequestedId = activeChange.requestedChangeId;
  const activeChangeScopeKey = activeChange.scopeKey;
  const activeChangeMainDomainId = activeChange.change?.mainDomainId ?? null;
  const selectChangeIfScopeCurrent = activeChange.selectChangeIfScopeCurrent;

  const linkScope = useMemo<LinkScopeDescriptor>(
    () => ({
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: selectedDomainValue,
      release: sessionState.currentRelease,
      changeSetId: activeChangeRequestedId,
    }),
    [
      session.member.id,
      session.authzGeneration,
      selectedDomainValue,
      sessionState.currentRelease,
      activeChangeRequestedId,
    ],
  );
  const linkScopeKey = useMemo(() => buildLinkScopeKey(linkScope), [linkScope]);

  useEffect(() => {
    pruneOtherLinkAuthScopes(session.member.id, session.authzGeneration);
  }, [session.member.id, session.authzGeneration]);

  const writableDomains = useMemo<SessionDomain[]>(
    () => getWritableDefinitionDomains(session),
    [session],
  );
  const editableChangeDomains = useMemo<SessionDomain[]>(
    () => getEditableChangeDomains(session),
    [session],
  );
  const canOpenChange = canAccessChanges(session) && editableChangeDomains.length > 0;
  const canEditActiveDomain = Boolean(activeDomain && canEditDefinitionsInDomain(activeDomain));
  const canCreateLink = writableDomains.length > 0 && (canOpenChange || hasWritableChange);

  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);
  const [domainPickerState, setDomainPickerState] = useState<{
    readonly reason: 'all-domains' | 'readonly-domain';
    readonly fromObjectId: string;
    readonly toObjectId: string | null;
    readonly preferredDomainId: string | null;
    readonly candidateDomainIds: readonly string[];
    readonly requireExplicitChoice: boolean;
  } | null>(null);
  const [pendingIntent, setPendingIntent] = useState<PendingGraphLinkIntent | null>(null);
  const [wizardLaunch, setWizardLaunch] = useState<GraphLinkWizardLaunch | null>(null);

  const dragAnchor = useRef<BorderAnchor | undefined>(undefined);
  const pickerActionTakenRef = useRef(false);
  const createdChangeInTurnRef = useRef(false);

  const visibleNodesRef = useRef(visibleNodes);
  visibleNodesRef.current = visibleNodes;

  // 失去写权限或切换作用域时关闭建链向导，避免串单或越权写入
  const prevScopeKeyRef = useRef(linkScopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current !== linkScopeKey) {
      prevScopeKeyRef.current = linkScopeKey;
      setWizardLaunch(null);
      setDomainPickerState(null);
    }
  }, [linkScopeKey]);

  useEffect(() => {
    if (!hasWritableChange && wizardLaunch) {
      setWizardLaunch(null);
    }
  }, [hasWritableChange, wizardLaunch]);

  const resolveLinkTarget = useCallback(
    (fromObjectId: string, toObjectId: string | null): GraphLinkTargetDomainResolution => {
      const nodes = visibleNodesRef.current;
      const fromNode = nodes.find((n) => n.id === fromObjectId);
      const toNode = toObjectId ? nodes.find((n) => n.id === toObjectId) : undefined;
      return resolveGraphLinkTargetDomain({
        activeDomain,
        canEditActiveDomain,
        isAllDomainsSelected,
        fromNodeDomainId: fromNode?.domainId ?? '',
        toNodeDomainId: toNode?.domainId ?? null,
        writableDomains,
        activeChangeMainDomainId,
      });
    },
    [
      activeChangeMainDomainId,
      activeDomain,
      canEditActiveDomain,
      isAllDomainsSelected,
      writableDomains,
    ],
  );

  const openWizard = useCallback(
    (domainId: string, fromObjectId: string, toObjectId: string | null) => {
      setWizardLaunch({
        domainId,
        fromObjectId,
        toObjectId,
        scopeKey: linkScopeKey,
      });
    },
    [linkScopeKey],
  );

  // 选单或切域完成后自动衔接新建链接向导
  useEffect(() => {
    if (!pendingIntent) {
      return;
    }
    if (
      pendingIntent.memberId !== session.member.id ||
      pendingIntent.authzGeneration !== session.authzGeneration ||
      !canCreateLink
    ) {
      setPendingIntent(null);
      return;
    }
    if (activeChangeStatus === 'loading') {
      return;
    }
    if (pendingIntent.waitingForChange) {
      if (selectedDomainValue !== pendingIntent.originDomainScope) {
        setPendingIntent(null);
        return;
      }
      if (!hasWritableChange) {
        if (!changePickerOpen && !createChangeOpen && activeChangeStatus !== 'none') {
          setPendingIntent(null);
        }
        return;
      }
      const { fromObjectId, toObjectId, targetDomainId } = pendingIntent;
      if (targetDomainId && canEditDefinitionsForDomainId(session, targetDomainId)) {
        if (!activeDomainId || activeDomainId === targetDomainId) {
          setPendingIntent(null);
          openWizard(targetDomainId, fromObjectId, toObjectId);
          return;
        }
      }
      const resolution = resolveLinkTarget(fromObjectId, toObjectId);
      setPendingIntent(null);
      if (resolution.kind === 'direct') {
        openWizard(resolution.domainId, fromObjectId, toObjectId);
        return;
      }
      if (resolution.kind === 'prompt') {
        setDomainPickerState({
          reason: resolution.reason,
          fromObjectId,
          toObjectId,
          preferredDomainId: resolution.preferredDomainId,
          candidateDomainIds: resolution.candidateDomainIds,
          requireExplicitChoice: resolution.requireExplicitChoice,
        });
      }
      return;
    }

    if (
      pendingIntent.targetDomainId &&
      activeDomainId === pendingIntent.targetDomainId &&
      canEditActiveDomain
    ) {
      const { targetDomainId, fromObjectId, toObjectId } = pendingIntent;
      if (hasWritableChange) {
        setPendingIntent(null);
        openWizard(targetDomainId, fromObjectId, toObjectId);
        return;
      }
      // 切到无关分组时旧组改动单已自动清理：若当前无选单则自动准备目标组工作草稿，若为只读单则绝不自动替换
      if (activeChangeStatus === 'none' && canOpenChange) {
        pickerActionTakenRef.current = false;
        setPendingIntent({
          ...pendingIntent,
          originDomainScope: selectedDomainValue,
          waitingForChange: true,
        });
        setChangePickerOpen(true);
      } else {
        setPendingIntent(null);
      }
    }
  }, [
    activeChangeStatus,
    activeDomainId,
    canCreateLink,
    canEditActiveDomain,
    canOpenChange,
    changePickerOpen,
    createChangeOpen,
    hasWritableChange,
    openWizard,
    pendingIntent,
    resolveLinkTarget,
    selectedDomainValue,
    session,
  ]);

  const isNodeLinkable = useCallback(
    (node: DefinitionHit | undefined): node is DefinitionHit =>
      Boolean(node && node.model && canReadModelingForDomainId(session, node.domainId)),
    [session],
  );

  const describeUnlinkableReason = useCallback(
    (node: DefinitionHit | undefined): string => {
      if (!node) {
        return '所选对象不在当前可见范围，无法新建关系。';
      }
      const targetDomain = session.domains.find((d) => d.id === node.domainId);
      const domainLabel = targetDomain?.isPublic
        ? '公共分组'
        : `「${resolveDomainName(session.domains, node.domainId)}」`;
      return `当前缺少${domainLabel}的建模读取权限，无法以「${node.name}」为端点新建关系。`;
    },
    [session.domains],
  );

  const requestCreateLink = useCallback(
    (fromObjectId: string, toObjectId: string | null = null, anchor?: BorderAnchor) => {
      dragAnchor.current = anchor;
      if (!canCreateLink) {
        return;
      }
      const nodes = visibleNodesRef.current;
      const fromNode = nodes.find((n) => n.id === fromObjectId);
      if (!isNodeLinkable(fromNode)) {
        showToast({ title: describeUnlinkableReason(fromNode), tone: 'info' });
        return;
      }
      if (toObjectId) {
        const toNode = nodes.find((n) => n.id === toObjectId);
        if (!isNodeLinkable(toNode)) {
          showToast({ title: describeUnlinkableReason(toNode), tone: 'info' });
          return;
        }
      }

      const resolution = resolveLinkTarget(fromObjectId, toObjectId);
      if (resolution.kind === 'none') {
        return;
      }

      if (!hasWritableChange) {
        pickerActionTakenRef.current = false;
        setPendingIntent({
          memberId: session.member.id,
          authzGeneration: session.authzGeneration,
          fromObjectId,
          toObjectId,
          targetDomainId: resolution.kind === 'direct' ? resolution.domainId : null,
          preferredDomainId:
            resolution.kind === 'prompt' ? resolution.preferredDomainId : resolution.domainId,
          candidateDomainIds:
            resolution.kind === 'prompt' ? resolution.candidateDomainIds : [resolution.domainId],
          requireExplicitChoice:
            resolution.kind === 'prompt' ? resolution.requireExplicitChoice : false,
          originDomainScope: selectedDomainValue,
          waitingForChange: true,
        });
        setChangePickerOpen(true);
        return;
      }

      if (resolution.kind === 'direct') {
        openWizard(resolution.domainId, fromObjectId, toObjectId);
        return;
      }

      setDomainPickerState({
        reason: resolution.reason,
        fromObjectId,
        toObjectId,
        preferredDomainId: resolution.preferredDomainId,
        candidateDomainIds: resolution.candidateDomainIds,
        requireExplicitChoice: resolution.requireExplicitChoice,
      });
    },
    [
      canCreateLink,
      describeUnlinkableReason,
      hasWritableChange,
      isNodeLinkable,
      openWizard,
      resolveLinkTarget,
      selectedDomainValue,
      session.authzGeneration,
      session.member.id,
      showToast,
    ],
  );

  const handleSelectChange = useCallback(
    (change: ChangeSet) => {
      pickerActionTakenRef.current = true;
      selectChangeIfScopeCurrent(change.id, activeChangeScopeKey);
    },
    [activeChangeScopeKey, selectChangeIfScopeCurrent],
  );

  const handleChangePickerOpenChange = useCallback((nextOpen: boolean) => {
    setChangePickerOpen(nextOpen);
    if (!nextOpen) {
      queueMicrotask(() => {
        const actionTaken = pickerActionTakenRef.current;
        pickerActionTakenRef.current = false;
        if (!actionTaken) {
          setPendingIntent((current) => (current?.waitingForChange ? null : current));
        }
      });
    }
  }, []);

  const handleRequestCreateChangeFromPicker = useCallback(() => {
    pickerActionTakenRef.current = true;
    createdChangeInTurnRef.current = false;
    setCreateChangeOpen(true);
  }, []);

  const handleCreateChangeOpenChange = useCallback((nextOpen: boolean) => {
    setCreateChangeOpen(nextOpen);
    if (!nextOpen) {
      queueMicrotask(() => {
        const created = createdChangeInTurnRef.current;
        createdChangeInTurnRef.current = false;
        if (!created) {
          setPendingIntent((current) => (current?.waitingForChange ? null : current));
        }
      });
    }
  }, []);

  const handleChangeCreated = useCallback(
    (newChangeId: string) => {
      createdChangeInTurnRef.current = true;
      selectChangeIfScopeCurrent(newChangeId, activeChangeScopeKey);
    },
    [activeChangeScopeKey, selectChangeIfScopeCurrent],
  );

  const handleConfirmDomainInPlace = useCallback(
    (domainId: string) => {
      if (!domainPickerState) {
        return;
      }
      const { fromObjectId, toObjectId } = domainPickerState;
      setDomainPickerState(null);
      openWizard(domainId, fromObjectId, toObjectId);
    },
    [domainPickerState, openWizard],
  );

  const handleConfirmDomainSwitch = useCallback(
    (domainId: string) => {
      if (!domainPickerState) {
        return;
      }
      const { fromObjectId, toObjectId } = domainPickerState;
      setDomainPickerState(null);
      setPendingIntent({
        memberId: session.member.id,
        authzGeneration: session.authzGeneration,
        fromObjectId,
        toObjectId,
        targetDomainId: domainId,
        preferredDomainId: domainId,
        candidateDomainIds: [domainId],
        requireExplicitChoice: false,
        originDomainScope: selectedDomainValue,
        waitingForChange: false,
      });
      selectDomain(domainId);
    },
    [
      domainPickerState,
      selectDomain,
      selectedDomainValue,
      session.authzGeneration,
      session.member.id,
    ],
  );

  const handleWizardCommitted = useCallback(
    (payload: LinkWizardCommittedPayload) => {
      setWizardLaunch(null);
      const anchor = dragAnchor.current;
      const { id, document, changeId } = payload.receipt;
      if (anchor && payload.wasNew && (anchor.nodeId === document.from || anchor.nodeId === document.to)) {
        rememberAnchor(session.member.id, selectedDomainValue, id, anchor);
      }
      dragAnchor.current = undefined;
      onLinkCommitted(id, changeId);
    },
    [onLinkCommitted, session.member.id, selectedDomainValue],
  );

  const handleWizardClose = useCallback(() => {
    dragAnchor.current = undefined;
    setWizardLaunch(null);
  }, []);

  return {
    canCreateLink,
    canOpenChange,
    isNodeLinkable,
    writableDomains,
    writableChange,
    linkScope,
    linkScopeKey,
    changePickerOpen,
    pickerPreferredDomainId: pendingIntent?.preferredDomainId ?? null,
    pickerCandidateDomainIds: pendingIntent?.candidateDomainIds ?? [],
    pickerRequireExplicitChoice: pendingIntent?.requireExplicitChoice ?? false,
    createChangeOpen,
    domainPickerState,
    wizardLaunch,
    requestCreateLink,
    handleSelectChange,
    handleChangePickerOpenChange,
    handleRequestCreateChangeFromPicker,
    handleCreateChangeOpenChange,
    handleChangeCreated,
    setDomainPickerState,
    handleConfirmDomainInPlace,
    handleConfirmDomainSwitch,
    handleWizardCommitted,
    handleWizardClose,
  };
}
