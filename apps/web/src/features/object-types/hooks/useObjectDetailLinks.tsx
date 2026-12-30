// 对象详情内的关系协同 Hook：管理关系详情抽屉、原地选单/选域与四步建链向导，确保对象草稿编辑器不被卸载或覆盖。
import { useQuery } from '@tanstack/react-query';
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../../app/session/SessionContext';
import {
  useActiveChange,
  useWorkspace,
  useWritableChange,
} from '../../../app/WorkspaceContext';
import { type ChangeSet, resolveDomainName } from '../../../shared/api/changes';
import {
  canEditDefinitionsForDomainId,
  canReadModelingForDomainId,
} from '../../../shared/api/definitions';
import {
  buildLinkDetailQueryKey,
  getLink,
  type LinkDetail,
  type LinkDetailRecord,
  type LinkSummary,
} from '../../../shared/api/links';
import {
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type SessionDomain,
} from '../../../shared/api/requests';
import {
  buildLinkScopeKey,
  LinkChangePickerDialog,
  LinkDetailContent,
  type LinkDetailReadonlyNotice,
  type LinkScopeDescriptor,
  LinkTargetDomainDialog,
  LinkWizardDialog,
  pruneOtherLinkAuthScopes,
} from '../../../shared/links';
import { Button, ErrorNotice } from '../../../shared/ui';

export interface ObjectDetailLinksCreateChangeRenderProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

export interface UseObjectDetailLinksOptions {
  scope: LinkScopeDescriptor;
  /** 当前选中的对象标识；切换对象或新建对象时自动收起上一对象的链接详情抽屉。 */
  currentObjectId: string | null;
  /** 对象详情当前查看/编辑的改动单 ID；已发布视图时传 null。 */
  changeId: string | null;
  writableDomains: readonly SessionDomain[];
  recommendedWritableDomain: SessionDomain | null;
  canOpenChange: boolean;
  canShowCreateEntry: boolean;
  renderCreateChangeDialog?: (props: ObjectDetailLinksCreateChangeRenderProps) => ReactNode;
  /** 打开链接抽屉前清理对象页其他右侧抽屉，防止重叠。 */
  onClearOtherInspector: () => void;
}

interface PendingObjectLinkCreate {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly fromObjectId: string;
  readonly targetDomainId: string | null;
  readonly waitingForChange: boolean;
}

interface PendingObjectLinkEdit {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly link: LinkSummary;
  readonly domainId: string;
}

interface ObjectLinkWizardLaunch {
  readonly mode: 'create' | 'edit';
  readonly domainId: string;
  readonly initialFromObjectId: string | null;
  readonly existingDetail: LinkDetail | null;
  readonly existingEtag: string | null;
  readonly scopeKey: string;
}

interface ObjectLinkDomainPicker {
  readonly reason: 'all-domains' | 'readonly-domain';
  readonly fromObjectId: string;
  readonly sourceDomainName: string;
}

export interface UseObjectDetailLinksResult {
  inspectedLinkId: string | null;
  /** 向导打开时为 true，供外层按需知晓当前有模态弹窗打开。 */
  isLinkWizardOpen: boolean;
  inspectLink: (link: LinkSummary) => void;
  closeLinkInspector: () => void;
  requestCreateLinkForObject: (objectId: string, objectDomainId: string) => void;
  renderDialogs: () => ReactElement;
}

/** 为对象类型页封装关系检查抽屉与新建/编辑链接向导，不把大量关系状态堆进 ObjectTypesPage。 */
export function useObjectDetailLinks({
  scope,
  currentObjectId,
  changeId,
  writableDomains,
  recommendedWritableDomain,
  canOpenChange,
  canShowCreateEntry,
  renderCreateChangeDialog,
  onClearOtherInspector,
}: UseObjectDetailLinksOptions): UseObjectDetailLinksResult {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const writableChange = useWritableChange();

  const { activeDomain, queryScope, selectedDomainValue, setInspector } = workspace;
  const hasWritableChange = Boolean(writableChange);
  const activeChangeStatus = activeChange.status;
  const activeChangeScopeKey = activeChange.scopeKey;
  const selectChangeIfScopeCurrent = activeChange.selectChangeIfScopeCurrent;

  const linkScopeKey = useMemo(() => buildLinkScopeKey(scope), [scope]);

  const [inspectedLink, setInspectedLink] = useState<LinkSummary | null>(null);
  const [wizardLaunch, setWizardLaunch] = useState<ObjectLinkWizardLaunch | null>(null);
  const [domainPicker, setDomainPicker] = useState<ObjectLinkDomainPicker | null>(null);
  const [pendingCreate, setPendingCreate] = useState<PendingObjectLinkCreate | null>(null);
  const [pendingEdit, setPendingEdit] = useState<PendingObjectLinkEdit | null>(null);
  const [changePickerOpen, setChangePickerOpen] = useState(false);
  const [createChangeOpen, setCreateChangeOpen] = useState(false);

  const hadLinkInspectorRef = useRef(false);
  const pickerActionTakenRef = useRef(false);
  const createdChangeInTurnRef = useRef(false);

  useEffect(() => {
    pruneOtherLinkAuthScopes(session.member.id, session.authzGeneration);
  }, [session.member.id, session.authzGeneration]);

  // 切换选中对象或开启新建对象编辑器时收起上一对象的链接详情抽屉
  const prevObjectIdRef = useRef(currentObjectId);
  useEffect(() => {
    if (prevObjectIdRef.current === currentObjectId) {
      return;
    }
    prevObjectIdRef.current = currentObjectId;
    setInspectedLink(null);
    if (hadLinkInspectorRef.current) {
      hadLinkInspectorRef.current = false;
      setInspector(null);
    }
  }, [currentObjectId, setInspector]);

  // 作用域切换时清理链接抽屉与向导，避免跨人/跨域/跨单残留；若因点击“编辑链接”刚接上改动单则保留当前检查链接
  const prevScopeKeyRef = useRef(linkScopeKey);
  const pendingEditRef = useRef(pendingEdit);
  pendingEditRef.current = pendingEdit;
  useEffect(() => {
    if (prevScopeKeyRef.current === linkScopeKey) {
      return;
    }
    prevScopeKeyRef.current = linkScopeKey;
    setWizardLaunch(null);
    setDomainPicker(null);
    const edit = pendingEditRef.current;
    if (
      edit &&
      edit.memberId === session.member.id &&
      edit.authzGeneration === session.authzGeneration
    ) {
      setInspectedLink(edit.link);
      return;
    }
    setInspectedLink(null);
    if (hadLinkInspectorRef.current) {
      hadLinkInspectorRef.current = false;
      setInspector(null);
    }
  }, [linkScopeKey, session.member.id, session.authzGeneration, setInspector]);

  useEffect(() => {
    if (!hasWritableChange && wizardLaunch) {
      setWizardLaunch(null);
    }
  }, [hasWritableChange, wizardLaunch]);

  // 选单/建单完成后衔接新建链接向导（不切换工作台域，以免卸载对象草稿编辑器）
  useEffect(() => {
    if (!pendingCreate) {
      return;
    }
    if (
      pendingCreate.memberId !== session.member.id ||
      pendingCreate.authzGeneration !== session.authzGeneration
    ) {
      setPendingCreate(null);
      return;
    }
    if (activeChangeStatus === 'loading' || !hasWritableChange) {
      return;
    }
    const { fromObjectId, targetDomainId } = pendingCreate;
    setPendingCreate(null);
    if (targetDomainId && canEditDefinitionsForDomainId(session, targetDomainId)) {
      setWizardLaunch({
        mode: 'create',
        domainId: targetDomainId,
        initialFromObjectId: fromObjectId,
        existingDetail: null,
        existingEtag: null,
        scopeKey: linkScopeKey,
      });
      return;
    }
    if (writableDomains.length > 0) {
      setDomainPicker({
        reason: 'readonly-domain',
        fromObjectId,
        sourceDomainName: workspace.activeDomain?.name ?? '当前分组',
      });
    }
  }, [
    pendingCreate,
    session,
    activeChangeStatus,
    hasWritableChange,
    linkScopeKey,
    writableDomains.length,
    workspace.activeDomain?.name,
  ]);

  const inspectedLinkId = inspectedLink?.id ?? null;

  const inspectedDetailQueryKey = useMemo(
    () =>
      inspectedLinkId
        ? buildLinkDetailQueryKey(queryScope, inspectedLinkId, changeId, {
            domainScope: selectedDomainValue,
          })
        : (['links:detail:object-inspector-idle', linkScopeKey] as const),
    [queryScope, selectedDomainValue, inspectedLinkId, changeId, linkScopeKey],
  );

  const inspectedDetailQuery = useQuery<LinkDetailRecord>({
    queryKey: inspectedDetailQueryKey,
    enabled: Boolean(inspectedLinkId),
    staleTime: 0,
    queryFn: ({ signal }) => {
      if (!inspectedLinkId) {
        return Promise.reject(new Error('缺少链接标识。'));
      }
      return getLink(requestClient, inspectedLinkId, { change: changeId, signal });
    },
  });

  const inspectedErrorProblem = useMemo(() => {
    if (!inspectedDetailQuery.error || isAbortOrStaleError(inspectedDetailQuery.error)) {
      return null;
    }
    return inspectedDetailQuery.error instanceof ApiProblemError
      ? inspectedDetailQuery.error.problem
      : parseProblem(null);
  }, [inspectedDetailQuery.error]);

  // 接通可写改动单后，待当前链接在新改动单视图下的最新详情就绪即直接打开编辑向导
  useEffect(() => {
    if (!pendingEdit) {
      return;
    }
    if (
      pendingEdit.memberId !== session.member.id ||
      pendingEdit.authzGeneration !== session.authzGeneration
    ) {
      setPendingEdit(null);
      return;
    }
    if (activeChangeStatus === 'loading' || !hasWritableChange) {
      return;
    }
    const record = inspectedDetailQuery.data;
    if (
      !record ||
      inspectedDetailQuery.isFetching ||
      record.data.summary.id !== pendingEdit.link.id
    ) {
      return;
    }
    const targetDomainId = pendingEdit.domainId;
    setPendingEdit(null);
    if (!canEditDefinitionsForDomainId(session, targetDomainId)) {
      return;
    }
    setWizardLaunch({
      mode: 'edit',
      domainId: targetDomainId,
      initialFromObjectId: null,
      existingDetail: record.data,
      existingEtag: record.etag,
      scopeKey: linkScopeKey,
    });
  }, [
    pendingEdit,
    session,
    activeChangeStatus,
    hasWritableChange,
    inspectedDetailQuery.data,
    inspectedDetailQuery.isFetching,
    linkScopeKey,
  ]);

  const closeLinkInspector = useCallback(() => {
    setInspectedLink(null);
    if (hadLinkInspectorRef.current) {
      hadLinkInspectorRef.current = false;
      setInspector(null);
    }
  }, [setInspector]);

  const inspectLink = useCallback(
    (link: LinkSummary) => {
      onClearOtherInspector();
      setInspectedLink(link);
    },
    [onClearOtherInspector],
  );

  const requestCreateLinkForObject = useCallback(
    (objectId: string, objectDomainId: string) => {
      if (!canShowCreateEntry || !canReadModelingForDomainId(session, objectDomainId)) {
        return;
      }
      const canEditObjectDomain = canEditDefinitionsForDomainId(session, objectDomainId);
      if (!hasWritableChange) {
        pickerActionTakenRef.current = false;
        setPendingCreate({
          memberId: session.member.id,
          authzGeneration: session.authzGeneration,
          fromObjectId: objectId,
          targetDomainId: canEditObjectDomain ? objectDomainId : null,
          waitingForChange: true,
        });
        setChangePickerOpen(true);
        return;
      }
      if (canEditObjectDomain) {
        setWizardLaunch({
          mode: 'create',
          domainId: objectDomainId,
          initialFromObjectId: objectId,
          existingDetail: null,
          existingEtag: null,
          scopeKey: linkScopeKey,
        });
        return;
      }
      setDomainPicker({
        reason: 'readonly-domain',
        fromObjectId: objectId,
        sourceDomainName: resolveDomainName(session.domains, objectDomainId),
      });
    },
    [canShowCreateEntry, hasWritableChange, linkScopeKey, session],
  );

  // 将链接详情挂载到工作台右侧检查抽屉
  useEffect(() => {
    if (!inspectedLink) {
      if (hadLinkInspectorRef.current) {
        hadLinkInspectorRef.current = false;
        setInspector(null);
      }
      return;
    }

    hadLinkInspectorRef.current = true;
    const record = inspectedDetailQuery.data;
    const linkDomainId = record?.data.summary.domainId ?? inspectedLink.domainId;
    // 跨域链接必须同时具备域建模权与 document.source 才开放建模视图、编辑或进入改动单提示
    const hasDetailSource = Boolean(record?.data.document.source);
    const isModelingView =
      hasDetailSource && canReadModelingForDomainId(session, linkDomainId);
    const canEditThisDomain = canEditDefinitionsForDomainId(session, linkDomainId);
    const canEditNow = isModelingView && canEditThisDomain && hasWritableChange;
    const canStartEdit = canEditNow || (isModelingView && canEditThisDomain && canOpenChange);
    const domainName = resolveDomainName(session.domains, linkDomainId);

    const topBannerCoversReadonlyDomain = Boolean(
      activeDomain?.id === linkDomainId && !canEditThisDomain && recommendedWritableDomain,
    );
    const readonlyNotice: LinkDetailReadonlyNotice | null =
      record && isModelingView && !canStartEdit && !canEditThisDomain && !topBannerCoversReadonlyDomain
        ? {
            message: `归属分组「${domainName}」为只读，无法直接修改。`,
          }
        : null;

    setInspector({
      open: true,
      title: '链接详情',
      description: record?.data.summary.name || inspectedLink.name || '未命名链接',
      mode: 'pinned',
      modal: false,
      onOpenChange: (nextOpen) => {
        if (!nextOpen) {
          setInspectedLink(null);
        }
      },
      content: inspectedDetailQuery.isPending ? (
        <div role="status">正在读取链接详情…</div>
      ) : inspectedErrorProblem ? (
        <ErrorNotice
          message={inspectedErrorProblem.detail || inspectedErrorProblem.title}
          requestId={inspectedErrorProblem.requestId ?? undefined}
          action={
            <Button
              size="sm"
              kind="secondary"
              onClick={() => void inspectedDetailQuery.refetch()}
            >
              重试
            </Button>
          }
        />
      ) : record ? (
        <LinkDetailContent
          detail={record.data}
          domainName={domainName}
          isModelingView={isModelingView}
          changeId={changeId}
          compact
          canEdit={canStartEdit}
          onEdit={() => {
            if (!hasWritableChange) {
              setPendingCreate(null);
              setPendingEdit({
                memberId: session.member.id,
                authzGeneration: session.authzGeneration,
                link: inspectedLink,
                domainId: linkDomainId,
              });
              setChangePickerOpen(true);
              return;
            }
            setWizardLaunch({
              mode: 'edit',
              domainId: linkDomainId,
              initialFromObjectId: null,
              existingDetail: record.data,
              existingEtag: record.etag,
              scopeKey: linkScopeKey,
            });
          }}
          readonlyNotice={readonlyNotice}
        />
      ) : (
        <p>未找到该链接详情，可能已被移除或无权查看。</p>
      ),
    });
  }, [
    activeDomain?.id,
    inspectedLink,
    inspectedDetailQuery.data,
    inspectedDetailQuery.isPending,
    inspectedDetailQuery.refetch,
    inspectedErrorProblem,
    session,
    hasWritableChange,
    canOpenChange,
    recommendedWritableDomain,
    changeId,
    linkScopeKey,
    setInspector,
  ]);

  useEffect(
    () => () => {
      if (hadLinkInspectorRef.current) {
        hadLinkInspectorRef.current = false;
        setInspector(null);
      }
    },
    [setInspector],
  );

  const handleSelectChangeFromDialog = useCallback(
    (change: ChangeSet) => {
      pickerActionTakenRef.current = true;
      selectChangeIfScopeCurrent(change.id, activeChangeScopeKey);
    },
    [selectChangeIfScopeCurrent, activeChangeScopeKey],
  );

  const renderDialogs = (): ReactElement => (
    <>
      <LinkChangePickerDialog
        open={changePickerOpen}
        onOpenChange={(nextOpen) => {
          setChangePickerOpen(nextOpen);
          if (!nextOpen) {
            queueMicrotask(() => {
              const actionTaken = pickerActionTakenRef.current;
              pickerActionTakenRef.current = false;
              if (!actionTaken) {
                setPendingCreate((current) => (current?.waitingForChange ? null : current));
                setPendingEdit(null);
              }
            });
          }
        }}
        canCreateChange={Boolean(canOpenChange && renderCreateChangeDialog)}
        onSelectChange={handleSelectChangeFromDialog}
        onRequestCreateChange={() => {
          pickerActionTakenRef.current = true;
          createdChangeInTurnRef.current = false;
          setCreateChangeOpen(true);
        }}
      />

      {renderCreateChangeDialog?.({
        open: createChangeOpen,
        onOpenChange: (nextOpen) => {
          setCreateChangeOpen(nextOpen);
          if (!nextOpen) {
            queueMicrotask(() => {
              const created = createdChangeInTurnRef.current;
              createdChangeInTurnRef.current = false;
              if (!created) {
                setPendingCreate((current) => (current?.waitingForChange ? null : current));
                setPendingEdit(null);
              }
            });
          }
        },
        onCreated: () => {
          createdChangeInTurnRef.current = true;
        },
      })}

      {domainPicker && (
        <LinkTargetDomainDialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              setDomainPicker(null);
            }
          }}
          reason={domainPicker.reason}
          currentDomainName={domainPicker.sourceDomainName}
          writableDomains={writableDomains}
          preferredDomainId={recommendedWritableDomain?.id ?? null}
          onConfirmInPlace={(targetDomainId) => {
            setWizardLaunch({
              mode: 'create',
              domainId: targetDomainId,
              initialFromObjectId: domainPicker.fromObjectId,
              existingDetail: null,
              existingEtag: null,
              scopeKey: linkScopeKey,
            });
          }}
        />
      )}

      {wizardLaunch && wizardLaunch.scopeKey === linkScopeKey && writableChange && (
        <LinkWizardDialog
          open
          mode={wizardLaunch.mode}
          scope={scope}
          queryScope={queryScope}
          domains={session.domains}
          domainId={wizardLaunch.domainId}
          domainName={resolveDomainName(session.domains, wizardLaunch.domainId)}
          isAdmin={session.member.isAdmin}
          writableChange={writableChange}
          initialFromObjectId={wizardLaunch.initialFromObjectId}
          existingDetail={wizardLaunch.existingDetail}
          existingEtag={wizardLaunch.existingEtag}
          onCommitted={() => {
            setWizardLaunch(null);
          }}
          onClose={() => setWizardLaunch(null)}
        />
      )}
    </>
  );

  return {
    inspectedLinkId,
    isLinkWizardOpen: Boolean(wizardLaunch),
    inspectLink,
    closeLinkInspector,
    requestCreateLinkForObject,
    renderDialogs,
  };
}
