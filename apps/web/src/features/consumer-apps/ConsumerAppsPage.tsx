// 消费应用治理页面：全宽列表进全宽详情，覆盖开放范围、客户端、接入与工具、变更记录与管理员调用情况。
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'react-router';
import { useWorkspace } from '../../app/WorkspaceContext';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import {
  getVersionConflictInfo,
  shouldIgnoreReadError,
  toUiError,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../shared/api/accessApi';
import {
  buildConsumerClientsQueryKey,
  buildConsumerDetailQueryKey,
  buildConsumerGrantsQueryKey,
  buildConsumersListQueryKey,
  canManageConsumers,
  canViewConsumers,
  clearConsumerChangesCache,
  clearConsumerPreviewCache,
  type Consumer,
  disableConsumer,
  enableConsumer,
  getConsumer,
  invalidateConsumerQueries,
  listConsumerClients,
  listConsumerGrants,
  listConsumers,
} from '../../shared/api/consumers';
import { isAbortOrStaleError, StaleSessionResponseError } from '../../shared/api/requests';
import {
  Button,
  Dialog,
  EmptyState,
  ErrorNotice,
  GApp,
  GSearch,
  IconPlus,
  IconRefresh,
  Input,
  StatusDot,
  type TabItem,
  Tabs,
  useToast,
} from '../../shared/ui';
import { ConsumerCallsPanel } from './components/ConsumerCallsPanel';
import { ConsumerChangesPanel } from './components/ConsumerChangesPanel';
import { ConsumerClientsPanel } from './components/ConsumerClientsPanel';
import { ConsumerConnectionPanel } from './components/ConsumerConnectionPanel';
import { ConsumerFormDialog } from './components/ConsumerFormDialog';
import { ConsumerGrantsPanel } from './components/ConsumerGrantsPanel';
import { ConsumerPreviewPanel } from './components/ConsumerPreviewPanel';
import type { SelectedMemberSummary } from './components/MemberPicker';
import { flattenUniqueByKey, resolveLatestConsumerEtag } from './model/consumerValidation';
import {
  clearPreviewSelection,
  readPreviewSelection,
  writePreviewSelection,
} from './model/previewSelectionStore';
import styles from './ConsumerAppsPage.module.css';

type ConsumerDetailTab = 'grants' | 'tools' | 'clients' | 'changes' | 'calls';

const CONSUMERS_PAGE_SIZE = 50;
const GRANTS_PAGE_SIZE = 100;
const CLIENTS_PAGE_SIZE = 50;

function parseTabParam(raw: string | null, canManage: boolean): ConsumerDetailTab {
  if (raw === 'grants' || raw === 'scope') {
    return 'grants';
  }
  if (raw === 'tools' || raw === 'connection') {
    return 'tools';
  }
  if (raw === 'preview') {
    return canManage ? 'tools' : 'grants';
  }
  if (raw === 'clients' || raw === 'changes') {
    return raw;
  }
  if (raw === 'calls' && canManage) {
    return 'calls';
  }
  return 'grants';
}

/** 消费应用主页面入口：管理员支持全量管理、成员预览与调用情况，域负责人只读查看不含调用情况。 */
export function ConsumerAppsPage(): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const { queryScope, setHeaderSlots } = useWorkspace();
  const [searchParams, setSearchParams] = useSearchParams();
  const { show: showToast } = useToast();
  const showConflictToast = useVersionConflictToast();
  const statusToggleKey = useIdempotentKey();
  const sectionHeadingPrefix = useId();
  const connectionHeadingId = `${sectionHeadingPrefix}-connection`;
  const previewHeadingId = `${sectionHeadingPrefix}-preview`;

  const canManage = canManageConsumers(session);
  const canView = canViewConsumers(session);

  const selectedAppId = searchParams.get('app')?.trim() || null;
  const rawTabParam = searchParams.get('tab');
  const activeTab = parseTabParam(rawTabParam, canManage);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const previewSectionRef = useRef<HTMLElement | null>(null);
  const lastOpenedAppIdRef = useRef<string | null>(selectedAppId);
  const shouldRestoreRowFocusRef = useRef(false);

  const [formDialogState, setFormDialogState] = useState<{
    open: boolean;
    mode: 'create' | 'edit';
    baseEtag: string | null;
  }>({ open: false, mode: 'create', baseEtag: null });

  const [disableConfirmState, setDisableConfirmState] = useState<{
    open: boolean;
    baseEtag: string | null;
  }>({ open: false, baseEtag: null });
  const [statusError, setStatusError] = useState<{
    message: string;
    requestId: string | null;
    isConflict: boolean;
  } | null>(null);
  const [statusStaleNotice, setStatusStaleNotice] = useState<string | null>(null);
  const [togglingStatus, setTogglingStatus] = useState(false);

  // 仅从进程内存恢复同一登录者在同一应用下的最小选择标识，不缓存预览结果或个人展示文本
  const [previewSelection, setPreviewSelection] = useState<{
    actorMemberId: string;
    appId: string | null;
    memberId: string;
    memberSummary: SelectedMemberSummary | null;
    clientId: string;
  }>(() => {
    const restored =
      canManage && selectedAppId ? readPreviewSelection(session.member.id, selectedAppId) : null;
    return {
      actorMemberId: session.member.id,
      appId: selectedAppId,
      memberId: restored?.previewMemberId ?? '',
      memberSummary: null,
      clientId: restored?.previewClientId ?? '',
    };
  });
  const [ackedRevision, setAckedRevision] = useState<{
    appId: string;
    revision: number;
    etag: string;
  } | null>(null);

  const prevScopeRef = useRef<{ actorMemberId: string; appId: string | null }>({
    actorMemberId: session.member.id,
    appId: selectedAppId,
  });

  const isPreviewSelectionForCurrentScope =
    canManage &&
    Boolean(selectedAppId) &&
    previewSelection.actorMemberId === session.member.id &&
    previewSelection.appId === selectedAppId;
  const effectivePreviewMemberId = isPreviewSelectionForCurrentScope
    ? previewSelection.memberId
    : '';
  const effectivePreviewMemberSummary = isPreviewSelectionForCurrentScope
    ? previewSelection.memberSummary
    : null;
  const effectivePreviewClientId = isPreviewSelectionForCurrentScope
    ? previewSelection.clientId
    : '';

  useEffect(() => {
    setHeaderSlots({ title: '消费应用' });
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots]);

  useEffect(() => {
    if (selectedAppId) {
      lastOpenedAppIdRef.current = selectedAppId;
    }
  }, [selectedAppId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 180);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchInput]);

  // 切换应用、切换身份或失去管理权限时立即清空预览与变更缓存；同登录者同应用重挂保留有效选择
  useEffect(() => {
    const prev = prevScopeRef.current;
    const scopeChanged =
      prev.actorMemberId !== session.member.id || prev.appId !== selectedAppId;
    prevScopeRef.current = {
      actorMemberId: session.member.id,
      appId: selectedAppId,
    };

    if (!canManage || !selectedAppId || scopeChanged) {
      clearPreviewSelection();
      setPreviewSelection({
        actorMemberId: session.member.id,
        appId: selectedAppId,
        memberId: '',
        memberSummary: null,
        clientId: '',
      });
      clearConsumerPreviewCache(queryClient);
    }

    if (scopeChanged) {
      clearConsumerChangesCache(queryClient);
      setDisableConfirmState({ open: false, baseEtag: null });
      setStatusError(null);
      setStatusStaleNotice(null);
      setAckedRevision(null);
      statusToggleKey.resetKey();
    }
  }, [canManage, queryClient, selectedAppId, session.member.id, statusToggleKey]);

  const updatePageParams = useCallback(
    (patch: { app?: string | null; tab?: ConsumerDetailTab | 'preview' | null }, replace = false) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (patch.app !== undefined) {
            if (patch.app) {
              next.set('app', patch.app);
            } else {
              next.delete('app');
            }
          }
          if (patch.tab !== undefined) {
            if (patch.tab && patch.tab !== 'grants') {
              next.set('tab', patch.tab);
            } else {
              next.delete('tab');
            }
          }
          return next;
        },
        { replace },
      );
    },
    [setSearchParams],
  );

  const handleSelectApp = useCallback(
    (appId: string) => {
      if (appId === selectedAppId) {
        return;
      }
      lastOpenedAppIdRef.current = appId;
      clearPreviewSelection();
      clearConsumerPreviewCache(queryClient);
      clearConsumerChangesCache(queryClient);
      updatePageParams({ app: appId, tab: null });
    },
    [queryClient, selectedAppId, updatePageParams],
  );

  const handleBackToList = useCallback(() => {
    shouldRestoreRowFocusRef.current = true;
    clearPreviewSelection();
    clearConsumerPreviewCache(queryClient);
    clearConsumerChangesCache(queryClient);
    updatePageParams({ app: null, tab: null });
  }, [queryClient, updatePageParams]);

  const handleSelectTab = useCallback(
    (nextTab: string) => {
      const resolved = parseTabParam(nextTab, canManage);
      updatePageParams({ tab: resolved }, true);
    },
    [canManage, updatePageParams],
  );

  const listQuery = useInfiniteQuery({
    queryKey: buildConsumersListQueryKey(queryScope, {
      q: debouncedSearch,
      pageSize: CONSUMERS_PAGE_SIZE,
    }),
    enabled: canView && !selectedAppId,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listConsumers(
        requestClient,
        {
          q: debouncedSearch,
          pageSize: CONSUMERS_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next,
  });

  const detailQuery = useQuery({
    queryKey: buildConsumerDetailQueryKey(queryScope, selectedAppId ?? ''),
    enabled: canView && Boolean(selectedAppId),
    queryFn: ({ signal }) => getConsumer(requestClient, selectedAppId ?? '', signal),
  });

  const grantsQuery = useInfiniteQuery({
    queryKey: buildConsumerGrantsQueryKey(queryScope, selectedAppId ?? '', GRANTS_PAGE_SIZE),
    enabled: canView && Boolean(selectedAppId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listConsumerGrants(
        requestClient,
        selectedAppId ?? '',
        {
          pageSize: GRANTS_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.data.next,
  });

  const needsClientsData =
    canView &&
    Boolean(selectedAppId) &&
    (activeTab === 'clients' || (canManage && activeTab === 'tools'));

  const clientsQuery = useInfiniteQuery({
    queryKey: buildConsumerClientsQueryKey(queryScope, selectedAppId ?? '', CLIENTS_PAGE_SIZE),
    enabled: needsClientsData,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listConsumerClients(
        requestClient,
        selectedAppId ?? '',
        {
          pageSize: CLIENTS_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.data.next,
  });

  const { fetchNextPage: fetchNextClientsPage } = clientsQuery;
  const handleLoadMoreClients = useCallback(() => {
    void fetchNextClientsPage();
  }, [fetchNextClientsPage]);

  const consumers = useMemo<Consumer[]>(
    () =>
      flattenUniqueByKey(
        listQuery.data?.pages.map((page) => page.items),
        (item) => item.id,
      ),
    [listQuery.data],
  );

  const grants = useMemo(
    () =>
      flattenUniqueByKey(
        grantsQuery.data?.pages.map((page) => page.data.items),
        (item) => item.resource,
      ),
    [grantsQuery.data],
  );

  const clients = useMemo(
    () =>
      flattenUniqueByKey(
        clientsQuery.data?.pages.map((page) => page.data.items),
        (item) => item.id,
      ),
    [clientsQuery.data],
  );

  const activeDetail =
    selectedAppId &&
    detailQuery.isSuccess &&
    !detailQuery.isError &&
    detailQuery.data.data.id === selectedAppId
      ? detailQuery.data.data
      : null;

  // 返回列表后恢复最近查看应用行的滚动位置与焦点
  useEffect(() => {
    if (selectedAppId || !shouldRestoreRowFocusRef.current || consumers.length === 0) {
      return;
    }
    const targetId = lastOpenedAppIdRef.current;
    if (!targetId || !listContainerRef.current) {
      shouldRestoreRowFocusRef.current = false;
      return;
    }
    const buttons = listContainerRef.current.querySelectorAll<HTMLButtonElement>('button[data-app-id]');
    for (const button of buttons) {
      if (button.dataset.appId === targetId) {
        button.scrollIntoView({ block: 'nearest' });
        button.focus({ preventScroll: true });
        break;
      }
    }
    shouldRestoreRowFocusRef.current = false;
  }, [consumers.length, selectedAppId]);

  // 默认页的工具入口和旧版预览链接都定位到管理员的成员选择区。
  useEffect(() => {
    if (rawTabParam === 'preview' && canManage && activeTab === 'tools' && activeDetail) {
      previewSectionRef.current?.focus({ preventScroll: true });
      previewSectionRef.current?.scrollIntoView({ block: 'start' });
    }
  }, [activeDetail, activeTab, canManage, rawTabParam]);

  // 停用应用立即清空预览选择，避免后续发出无效预览请求
  useEffect(() => {
    if (
      detailQuery.isSuccess &&
      detailQuery.data.data.id === selectedAppId &&
      detailQuery.data.data.status !== 'active'
    ) {
      clearPreviewSelection();
      setPreviewSelection({
        actorMemberId: session.member.id,
        appId: selectedAppId,
        memberId: '',
        memberSummary: null,
        clientId: '',
      });
      clearConsumerPreviewCache(queryClient);
    }
  }, [detailQuery.data, detailQuery.isSuccess, queryClient, selectedAppId, session.member.id]);

  // 客户端全部加载完毕后，若先前选中的预览客户端已不存在，自动清空以防请求已移除编号
  useEffect(() => {
    if (
      effectivePreviewClientId &&
      clientsQuery.isSuccess &&
      !clientsQuery.isFetching &&
      !clientsQuery.hasNextPage &&
      !clients.some((client) => client.id === effectivePreviewClientId)
    ) {
      setPreviewSelection((prev) =>
        prev.appId === selectedAppId && prev.actorMemberId === session.member.id && prev.clientId
          ? { ...prev, clientId: '' }
          : prev,
      );
      clearConsumerPreviewCache(queryClient);
    }
  }, [
    clients,
    clientsQuery.hasNextPage,
    clientsQuery.isFetching,
    clientsQuery.isSuccess,
    effectivePreviewClientId,
    queryClient,
    selectedAppId,
    session.member.id,
  ]);

  // 应用在用且客户端列表完整加载后恰好只有一个客户端时自动选中，避免重复手选
  useEffect(() => {
    if (
      !canManage ||
      !selectedAppId ||
      activeTab !== 'tools' ||
      effectivePreviewClientId ||
      !activeDetail ||
      activeDetail.status !== 'active' ||
      !clientsQuery.isSuccess ||
      clientsQuery.isFetching ||
      clientsQuery.hasNextPage ||
      clients.length !== 1
    ) {
      return;
    }
    const onlyClientId = clients[0].id;
    setPreviewSelection((prev) => {
      const sameScope =
        prev.actorMemberId === session.member.id && prev.appId === selectedAppId;
      if (sameScope && prev.clientId === onlyClientId) {
        return prev;
      }
      return {
        actorMemberId: session.member.id,
        appId: selectedAppId,
        memberId: sameScope ? prev.memberId : '',
        memberSummary: sameScope ? prev.memberSummary : null,
        clientId: onlyClientId,
      };
    });
  }, [
    activeDetail,
    activeTab,
    canManage,
    clients,
    clientsQuery.hasNextPage,
    clientsQuery.isFetching,
    clientsQuery.isSuccess,
    effectivePreviewClientId,
    selectedAppId,
    session.member.id,
  ]);

  // 将当前有效选择编号同步到进程内存（仅保存成员编号与客户端登记编号，不存预览结果或展示文本）
  useEffect(() => {
    const appDisabled =
      detailQuery.isSuccess &&
      detailQuery.data.data.id === selectedAppId &&
      detailQuery.data.data.status !== 'active';
    if (!isPreviewSelectionForCurrentScope || !selectedAppId || appDisabled) {
      clearPreviewSelection();
      return;
    }
    writePreviewSelection(session.member.id, selectedAppId, {
      previewMemberId: effectivePreviewMemberId,
      previewClientId: effectivePreviewClientId,
    });
  }, [
    detailQuery.data,
    detailQuery.isSuccess,
    effectivePreviewClientId,
    effectivePreviewMemberId,
    isPreviewSelectionForCurrentScope,
    selectedAppId,
    session.member.id,
  ]);

  const latestEtag = useMemo(() => {
    const candidates: Array<{ revision: number; etag: string }> = [];
    if (ackedRevision && ackedRevision.appId === selectedAppId) {
      candidates.push({
        revision: ackedRevision.revision,
        etag: ackedRevision.etag,
      });
    }
    if (detailQuery.isSuccess && detailQuery.data) {
      candidates.push({
        revision: detailQuery.data.data.revision,
        etag: detailQuery.data.etag,
      });
    }
    const lastGrantPage = grantsQuery.data?.pages[grantsQuery.data.pages.length - 1];
    if (grantsQuery.isSuccess && lastGrantPage) {
      candidates.push({
        revision: lastGrantPage.data.revision,
        etag: lastGrantPage.etag,
      });
    }
    const lastClientPage = clientsQuery.data?.pages[clientsQuery.data.pages.length - 1];
    if (clientsQuery.isSuccess && lastClientPage) {
      candidates.push({
        revision: lastClientPage.data.revision,
        etag: lastClientPage.etag,
      });
    }
    return resolveLatestConsumerEtag(candidates);
  }, [
    ackedRevision,
    clientsQuery.data,
    clientsQuery.isSuccess,
    detailQuery.data,
    detailQuery.isSuccess,
    grantsQuery.data,
    grantsQuery.isSuccess,
    selectedAppId,
  ]);

  const handleRefreshAll = useCallback(() => {
    setAckedRevision(null);
    void invalidateConsumerQueries(queryClient, selectedAppId ?? undefined);
  }, [queryClient, selectedAppId]);

  const handleAppMutated = useCallback(
    (options?: { removedClientId?: string; ack?: { revision: number; etag: string } }) => {
      if (options?.removedClientId) {
        const removedId = options.removedClientId;
        setPreviewSelection((prev) =>
          prev.clientId === removedId ? { ...prev, clientId: '' } : prev,
        );
        clearConsumerPreviewCache(queryClient);
      }
      if (options?.ack && selectedAppId) {
        const nextAck = options.ack;
        setAckedRevision((prev) =>
          prev && prev.appId === selectedAppId && prev.revision > nextAck.revision
            ? prev
            : { appId: selectedAppId, revision: nextAck.revision, etag: nextAck.etag },
        );
      }
      void invalidateConsumerQueries(queryClient, selectedAppId ?? undefined);
    },
    [queryClient, selectedAppId],
  );

  const handleSelectPreviewMember = useCallback(
    (member: SelectedMemberSummary) => {
      clearConsumerPreviewCache(queryClient);
      setPreviewSelection((prev) => ({
        actorMemberId: session.member.id,
        appId: selectedAppId,
        memberId: member.id,
        memberSummary: member,
        clientId:
          prev.actorMemberId === session.member.id && prev.appId === selectedAppId
            ? prev.clientId
            : '',
      }));
    },
    [queryClient, selectedAppId, session.member.id],
  );

  const handleHydratePreviewMember = useCallback(
    (member: SelectedMemberSummary) => {
      setPreviewSelection((prev) => {
        if (
          prev.actorMemberId !== session.member.id ||
          prev.appId !== selectedAppId ||
          prev.memberId !== member.id
        ) {
          return prev;
        }
        if (
          prev.memberSummary &&
          prev.memberSummary.id === member.id &&
          prev.memberSummary.name === member.name &&
          prev.memberSummary.email === member.email
        ) {
          return prev;
        }
        return { ...prev, memberSummary: member };
      });
    },
    [selectedAppId, session.member.id],
  );

  const handleInvalidPreviewMember = useCallback(() => {
    clearConsumerPreviewCache(queryClient);
    setPreviewSelection((prev) =>
      prev.actorMemberId === session.member.id &&
      prev.appId === selectedAppId &&
      (prev.memberId || prev.memberSummary)
        ? { ...prev, memberId: '', memberSummary: null }
        : prev,
    );
  }, [queryClient, selectedAppId, session.member.id]);

  const handleSelectPreviewClient = useCallback(
    (nextClientId: string) => {
      clearConsumerPreviewCache(queryClient);
      setPreviewSelection((prev) => {
        const sameScope =
          prev.actorMemberId === session.member.id && prev.appId === selectedAppId;
        return {
          actorMemberId: session.member.id,
          appId: selectedAppId,
          memberId: sameScope ? prev.memberId : '',
          memberSummary: sameScope ? prev.memberSummary : null,
          clientId: nextClientId,
        };
      });
    },
    [queryClient, selectedAppId, session.member.id],
  );

  async function handleStatusChange(
    nextAction: 'disable' | 'enable',
    baseEtag: string | null,
  ): Promise<void> {
    if (!selectedAppId || !detailQuery.data || togglingStatus) {
      return;
    }
    if (!baseEtag) {
      setStatusError({
        message: '应用修订尚未就绪，请重新载入后再操作。',
        requestId: null,
        isConflict: true,
      });
      return;
    }

    setStatusError(null);
    setStatusStaleNotice(null);
    setTogglingStatus(true);
    const appName = detailQuery.data.data.name;

    try {
      const key = statusToggleKey.resolveKey(
        JSON.stringify({ appId: selectedAppId, etag: baseEtag, nextAction }),
      );
      const result =
        nextAction === 'disable'
          ? await disableConsumer(requestClient, selectedAppId, {
              etag: baseEtag,
              idempotencyKey: key,
            })
          : await enableConsumer(requestClient, selectedAppId, {
              etag: baseEtag,
              idempotencyKey: key,
            });
      statusToggleKey.resetKey();
      setDisableConfirmState({ open: false, baseEtag: null });
      if (nextAction === 'disable') {
        clearPreviewSelection();
        setPreviewSelection({
          actorMemberId: session.member.id,
          appId: selectedAppId,
          memberId: '',
          memberSummary: null,
          clientId: '',
        });
        clearConsumerPreviewCache(queryClient);
      }
      showToast({
        title: nextAction === 'disable' ? `已停用「${appName}」` : `已恢复启用「${appName}」`,
        tone: 'ok',
      });
      handleAppMutated({ ack: { revision: result.receipt.revision, etag: result.etag } });
    } catch (err: unknown) {
      const conflict = getVersionConflictInfo(err);
      if (conflict) {
        showConflictToast(conflict, handleRefreshAll);
        setStatusError({
          message: conflict.message,
          requestId: conflict.requestId,
          isConflict: true,
        });
        return;
      }

      if (err instanceof StaleSessionResponseError) {
        setStatusStaleNotice('会话或权限已刷新，正在重新读取应用状态，请核对当前结果。');
        handleRefreshAll();
        return;
      }

      if (isAbortOrStaleError(err)) {
        return;
      }

      const parsed = toUiError(
        err,
        nextAction === 'disable' ? '停用应用失败。' : '恢复启用应用失败。',
      );
      setStatusError({
        message: parsed.message,
        requestId: parsed.requestId,
        isConflict: false,
      });
    } finally {
      setTogglingStatus(false);
    }
  }

  if (!canView) {
    return <EmptyState icon={GApp} message="无权查看消费应用。" />;
  }

  const showListError = listQuery.isError && !shouldIgnoreReadError(listQuery.error);
  const listErrorInfo = showListError ? toUiError(listQuery.error, '消费应用列表加载失败。') : null;

  const showDetailError =
    Boolean(selectedAppId) && detailQuery.isError && !shouldIgnoreReadError(detailQuery.error);
  const detailErrorInfo = showDetailError
    ? toUiError(detailQuery.error, '消费应用详情加载失败。')
    : null;

  const hasSearch = Boolean(searchInput.trim() || debouncedSearch);
  const isUnfilteredEmptyOrInitial =
    !selectedAppId &&
    !hasSearch &&
    (consumers.length === 0 || listQuery.isPending || listQuery.isError);

  const grantsTabCount =
    grantsQuery.isSuccess && !grantsQuery.isError && !grantsQuery.hasNextPage
      ? grants.length
      : undefined;

  const detailTabs: TabItem[] = activeDetail
    ? [
        {
          id: 'grants',
          label: '开放范围',
          count: grantsTabCount,
          content: (
            <ConsumerGrantsPanel
              app={activeDetail}
              canManage={canManage}
              grants={grants}
              isLoading={
                grantsQuery.isPending ||
                (grantsQuery.isError && shouldIgnoreReadError(grantsQuery.error))
              }
              isError={grantsQuery.isError && !shouldIgnoreReadError(grantsQuery.error)}
              error={grantsQuery.error}
              hasNextPage={Boolean(grantsQuery.hasNextPage)}
              isFetchingNextPage={grantsQuery.isFetchingNextPage}
              latestEtag={latestEtag}
              completeGrantsEtag={
                grantsQuery.isFetching
                  ? undefined
                  : activeDetail.status === 'active' &&
                      grantsQuery.isSuccess &&
                      !grantsQuery.hasNextPage &&
                      grantsQuery.data.pages.every((page) => page.etag === latestEtag)
                    ? latestEtag
                    : null
              }
              onRetry={() => {
                void grantsQuery.refetch();
              }}
              onLoadMore={() => {
                void grantsQuery.fetchNextPage();
              }}
              onMutated={(ack) => handleAppMutated({ ack })}
              onReloadConflict={handleRefreshAll}
            />
          ),
        },
        {
          id: 'clients',
          label: '客户端',
          count: activeDetail.clientCount,
          content:
            activeTab === 'clients' ? (
              <ConsumerClientsPanel
                app={activeDetail}
                canManage={canManage}
                clients={clients}
                isLoading={
                  clientsQuery.isPending ||
                  (clientsQuery.isError && shouldIgnoreReadError(clientsQuery.error))
                }
                isError={clientsQuery.isError && !shouldIgnoreReadError(clientsQuery.error)}
                error={clientsQuery.error}
                hasNextPage={Boolean(clientsQuery.hasNextPage)}
                isFetchingNextPage={clientsQuery.isFetchingNextPage}
                latestEtag={latestEtag}
                onRetry={() => {
                  void clientsQuery.refetch();
                }}
                onLoadMore={handleLoadMoreClients}
                onMutated={handleAppMutated}
                onReloadConflict={handleRefreshAll}
              />
            ) : null,
        },
        {
          id: 'tools',
          label: '接入与工具',
          content:
            activeTab === 'tools' ? (
              <div className={styles.toolsTabStack}>
                <section className={styles.toolsSection} aria-labelledby={connectionHeadingId}>
                  <h3 id={connectionHeadingId} className={styles.toolsSectionTitle}>
                    接入信息
                  </h3>
                  <ConsumerConnectionPanel appId={activeDetail.id} />
                </section>

                {canManage && (
                  <section
                    ref={previewSectionRef}
                    tabIndex={-1}
                    className={styles.toolsSection}
                    aria-labelledby={previewHeadingId}
                  >
                    <h3 id={previewHeadingId} className={styles.toolsSectionTitle}>
                      成员预览
                    </h3>
                    <ConsumerPreviewPanel
                      app={activeDetail}
                      clients={clients}
                      clientsLoading={
                        clientsQuery.isPending ||
                        (clientsQuery.isError && shouldIgnoreReadError(clientsQuery.error))
                      }
                      clientsError={
                        clientsQuery.isError && !shouldIgnoreReadError(clientsQuery.error)
                      }
                      clientsErrorObj={clientsQuery.error}
                      clientsHasNextPage={Boolean(clientsQuery.hasNextPage)}
                      clientsFetchingNextPage={clientsQuery.isFetchingNextPage}
                      onRetryClients={() => {
                        void clientsQuery.refetch();
                      }}
                      onLoadMoreClients={handleLoadMoreClients}
                      onGoToClients={() => handleSelectTab('clients')}
                      selectedMemberId={effectivePreviewMemberId}
                      selectedMemberSummary={effectivePreviewMemberSummary}
                      selectedClientId={effectivePreviewClientId}
                      onSelectMember={handleSelectPreviewMember}
                      onHydrateMember={handleHydratePreviewMember}
                      onInvalidMember={handleInvalidPreviewMember}
                      onSelectClientId={handleSelectPreviewClient}
                    />
                  </section>
                )}
              </div>
            ) : null,
        },
        {
          id: 'changes',
          label: '变更记录',
          content: activeTab === 'changes' ? <ConsumerChangesPanel appId={activeDetail.id} /> : null,
        },
        ...(canManage
          ? [
              {
                id: 'calls',
                label: '调用情况',
                content:
                  canManage && activeTab === 'calls' ? (
                    <ConsumerCallsPanel appId={activeDetail.id} canManage={canManage} />
                  ) : null,
              },
            ]
          : []),
      ]
    : [];

  return (
    <>
      {selectedAppId ? (
        <section className={styles.pageSurface} aria-label="消费应用详情">
          <div className={styles.detailInner}>
            <div className={styles.detailTopBar}>
              <Button size="sm" kind="ghost" onClick={handleBackToList}>
                ← 消费应用
              </Button>
            </div>

            {showDetailError && detailErrorInfo ? (
              <ErrorNotice
                message={detailErrorInfo.message}
                requestId={detailErrorInfo.requestId ?? undefined}
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      void detailQuery.refetch();
                    }}
                  >
                    重试
                  </Button>
                }
              />
            ) : detailQuery.isPending || !activeDetail ? (
              <div role="status" className={styles.loadingState}>
                正在加载应用详情…
              </div>
            ) : (
              <>
                <header className={styles.detailHeader}>
                  <div className={styles.detailLead}>
                    <span className={styles.detailAppIcon} aria-hidden="true">
                      <GApp size={18} />
                    </span>
                    <div className={styles.detailTitleBlock}>
                      <div className={styles.detailTitleRow}>
                        <h2 className={styles.detailTitle}>{activeDetail.name}</h2>
                        <StatusDot
                          tone={activeDetail.status === 'active' ? 'ok' : 'idle'}
                          label={activeDetail.status === 'active' ? '在用' : '已停用'}
                        />
                      </div>
                      <div className={styles.detailMetaRow}>
                        <code className={styles.monoMuted}>{activeDetail.apiName}</code>
                        <span className={styles.metaSep} aria-hidden="true">
                          ·
                        </span>
                        <span>负责人：{activeDetail.ownerName}</span>
                        {activeDetail.runUrlTemplate && (
                          <>
                            <span className={styles.metaSep} aria-hidden="true">
                              ·
                            </span>
                            <span className={styles.templateMeta}>
                              运行地址模板：
                              <code className={styles.monoWrap}>{activeDetail.runUrlTemplate}</code>
                            </span>
                          </>
                        )}
                      </div>
                      {activeDetail.description && (
                        <p className={styles.detailDescription}>{activeDetail.description}</p>
                      )}
                    </div>
                  </div>

                  <div className={styles.detailActions}>
                    <Button
                      size="sm"
                      kind="secondary"
                      icon={IconRefresh}
                      aria-label="刷新应用详情"
                      loading={detailQuery.isFetching}
                      onClick={handleRefreshAll}
                    />
                    {canManage && (
                      <>
                        <Button
                          size="sm"
                          kind="secondary"
                          onClick={() =>
                            setFormDialogState({
                              open: true,
                              mode: 'edit',
                              baseEtag: latestEtag,
                            })
                          }
                        >
                          编辑
                        </Button>
                        {activeDetail.status === 'active' ? (
                          <Button
                            size="sm"
                            kind="secondary"
                            onClick={() => {
                              setStatusError(null);
                              setStatusStaleNotice(null);
                              statusToggleKey.resetKey();
                              setDisableConfirmState({ open: true, baseEtag: latestEtag });
                            }}
                          >
                            停用
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            kind="primary"
                            loading={togglingStatus}
                            onClick={() => {
                              void handleStatusChange('enable', latestEtag);
                            }}
                          >
                            恢复启用
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </header>

                {statusStaleNotice && !disableConfirmState.open && (
                  <div role="status" className={styles.staleNotice}>
                    <span>{statusStaleNotice}</span>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        setStatusStaleNotice(null);
                        handleRefreshAll();
                      }}
                    >
                      重新载入
                    </Button>
                  </div>
                )}

                {statusError && !disableConfirmState.open && (
                  <ErrorNotice
                    message={statusError.message}
                    requestId={statusError.requestId ?? undefined}
                    action={
                      statusError.isConflict ? (
                        <Button size="sm" onClick={handleRefreshAll}>
                          重新载入
                        </Button>
                      ) : undefined
                    }
                  />
                )}

                {activeTab === 'grants' && (
                  <ConsumerConnectionPanel
                    key={activeDetail.id}
                    appId={activeDetail.id}
                    summaryAction={
                      canManage && activeDetail.status === 'active' ? (
                        <Button size="sm" onClick={() => updatePageParams({ tab: 'preview' })}>
                          预览可用工具
                        </Button>
                      ) : (
                        <Button size="sm" onClick={() => handleSelectTab('tools')}>
                          查看接入信息
                        </Button>
                      )
                    }
                  />
                )}

                <Tabs
                  items={detailTabs}
                  value={activeTab}
                  onValueChange={handleSelectTab}
                  aria-label="消费应用配置分区"
                  className={styles.detailTabs}
                />
              </>
            )}
          </div>
        </section>
      ) : isUnfilteredEmptyOrInitial ? (
        <div className={styles.emptyWorkspace}>
          {showListError && listErrorInfo ? (
            <ErrorNotice
              message={listErrorInfo.message}
              requestId={listErrorInfo.requestId ?? undefined}
              action={
                <Button
                  size="sm"
                  onClick={() => {
                    void listQuery.refetch();
                  }}
                >
                  重试
                </Button>
              }
            />
          ) : listQuery.isPending || listQuery.isError ? (
            <div role="status" className={styles.loadingState}>
              正在加载消费应用…
            </div>
          ) : (
            <EmptyState
              icon={GApp}
              message="尚未登记消费应用。"
              action={
                canManage ? (
                  <Button
                    kind="primary"
                    size="sm"
                    icon={IconPlus}
                    onClick={() =>
                      setFormDialogState({ open: true, mode: 'create', baseEtag: null })
                    }
                  >
                    登记应用
                  </Button>
                ) : undefined
              }
            />
          )}
        </div>
      ) : (
        <section ref={listContainerRef} className={styles.pageSurface} aria-label="消费应用列表">
          <div className={styles.listInner}>
            <div className={styles.listHeaderBar}>
              <Input
                size="sm"
                leadingIcon={GSearch}
                value={searchInput}
                placeholder="按名称或 API 名搜索"
                aria-label="搜索消费应用"
                wrapperClassName={styles.listSearchInput}
                onChange={(event) => setSearchInput(event.target.value)}
              />
              <div className={styles.listToolbarActions}>
                <Button
                  size="sm"
                  kind="secondary"
                  icon={IconRefresh}
                  aria-label="刷新消费应用列表"
                  loading={listQuery.isFetching && !listQuery.isFetchingNextPage}
                  onClick={handleRefreshAll}
                />
                {canManage && (
                  <Button
                    size="sm"
                    kind="primary"
                    icon={IconPlus}
                    onClick={() =>
                      setFormDialogState({ open: true, mode: 'create', baseEtag: null })
                    }
                  >
                    登记应用
                  </Button>
                )}
              </div>
            </div>

            {showListError && listErrorInfo ? (
              <ErrorNotice
                message={listErrorInfo.message}
                requestId={listErrorInfo.requestId ?? undefined}
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      void listQuery.refetch();
                    }}
                  >
                    重试
                  </Button>
                }
              />
            ) : listQuery.isPending || listQuery.isError ? (
              <div role="status" className={styles.loadingState}>
                正在加载消费应用…
              </div>
            ) : consumers.length === 0 ? (
              <EmptyState
                icon={GApp}
                message="没有匹配的消费应用。"
                action={
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      setSearchInput('');
                      setDebouncedSearch('');
                    }}
                  >
                    清空搜索
                  </Button>
                }
              />
            ) : (
              <>
                <div className={styles.tableWrap}>
                  <table className={styles.appsTable}>
                    <thead>
                      <tr>
                        <th scope="col">应用</th>
                        <th scope="col">负责人</th>
                        <th scope="col" className={styles.numCol}>
                          客户端
                        </th>
                        <th scope="col">状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {consumers.map((item) => (
                        <tr
                          key={item.id}
                          className={styles.appsTableRow}
                          onClick={() => handleSelectApp(item.id)}
                        >
                          <td>
                            <div className={styles.appCell}>
                              <span className={styles.appCellIcon} aria-hidden="true">
                                <GApp size={15} />
                              </span>
                              <div className={styles.appCellText}>
                                <div className={styles.appCellTitleRow}>
                                  <button
                                    type="button"
                                    data-app-id={item.id}
                                    className={styles.appRowLink}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      handleSelectApp(item.id);
                                    }}
                                  >
                                    {item.name}
                                  </button>
                                  <code className={styles.monoMuted}>{item.apiName}</code>
                                </div>
                                {item.description && (
                                  <span className={styles.appCellDesc}>{item.description}</span>
                                )}
                              </div>
                            </div>
                          </td>
                          <td>{item.ownerName}</td>
                          <td className={styles.numCell}>{item.clientCount}</td>
                          <td>
                            <StatusDot
                              tone={item.status === 'active' ? 'ok' : 'idle'}
                              label={item.status === 'active' ? '在用' : '已停用'}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {listQuery.hasNextPage && (
                  <div className={styles.loadMoreBar}>
                    <Button
                      size="sm"
                      kind="secondary"
                      loading={listQuery.isFetchingNextPage}
                      onClick={() => {
                        void listQuery.fetchNextPage();
                      }}
                    >
                      加载更多应用
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </section>
      )}

      {canManage && (
        <>
          <ConsumerFormDialog
            open={formDialogState.open}
            mode={formDialogState.mode}
            consumer={formDialogState.mode === 'edit' ? activeDetail : null}
            etag={formDialogState.mode === 'edit' ? formDialogState.baseEtag : null}
            defaultOwner={{ id: session.member.id, name: session.member.name }}
            onOpenChange={(nextOpen) =>
              setFormDialogState((prev) => ({
                ...prev,
                open: nextOpen,
                baseEtag: nextOpen ? prev.baseEtag : null,
              }))
            }
            onCreated={(newId) => {
              void invalidateConsumerQueries(queryClient);
              lastOpenedAppIdRef.current = newId;
              updatePageParams({ app: newId, tab: 'grants' });
            }}
            onUpdated={(ack) => handleAppMutated({ ack })}
            onReloadConflict={handleRefreshAll}
          />

          <Dialog
            open={disableConfirmState.open}
            onOpenChange={(nextOpen) => {
              if (!togglingStatus) {
                setDisableConfirmState((prev) => ({
                  open: nextOpen,
                  baseEtag: nextOpen ? prev.baseEtag : null,
                }));
                if (!nextOpen) {
                  setStatusError(null);
                  setStatusStaleNotice(null);
                  statusToggleKey.resetKey();
                }
              }
            }}
            title="确认停用消费应用"
            size="sm"
            footer={
              <>
                <Button
                  kind="secondary"
                  disabled={togglingStatus}
                  onClick={() => {
                    setDisableConfirmState({ open: false, baseEtag: null });
                    setStatusError(null);
                    setStatusStaleNotice(null);
                  }}
                >
                  取消
                </Button>
                <Button
                  kind="danger"
                  loading={togglingStatus}
                  onClick={() => {
                    void handleStatusChange('disable', disableConfirmState.baseEtag);
                  }}
                >
                  确认停用
                </Button>
              </>
            }
          >
            {activeDetail && (
              <div className={styles.confirmBody}>
                {statusStaleNotice && (
                  <div role="status" className={styles.staleNotice}>
                    <span>{statusStaleNotice}</span>
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        handleRefreshAll();
                        setDisableConfirmState({ open: false, baseEtag: null });
                        setStatusStaleNotice(null);
                      }}
                    >
                      关闭并核对
                    </Button>
                  </div>
                )}
                {statusError && (
                  <ErrorNotice
                    message={statusError.message}
                    requestId={statusError.requestId ?? undefined}
                    action={
                      statusError.isConflict ? (
                        <Button
                          size="sm"
                          onClick={() => {
                            handleRefreshAll();
                            setDisableConfirmState({ open: false, baseEtag: null });
                            setStatusError(null);
                          }}
                        >
                          重新载入
                        </Button>
                      ) : undefined
                    }
                  />
                )}
                <dl className={styles.confirmMeta}>
                  <div>
                    <dt>消费应用</dt>
                    <dd>
                      <span>{activeDetail.name}</span>
                      <code className={styles.monoMuted}> {activeDetail.apiName}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>已登记客户端</dt>
                    <dd>{activeDetail.clientCount} 个</dd>
                  </div>
                </dl>
                <p className={styles.confirmConsequence}>
                  停用后该应用所有客户端的 API 与 MCP 调用都将被拒绝；恢复启用后沿用当前配置。
                </p>
              </div>
            )}
          </Dialog>
        </>
      )}
    </>
  );
}
