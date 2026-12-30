// 工作台当前改动单上下文：按标签页 URL ?change= 维护选单，切单/恢复/切域后重读权限并向建模组暴露受控可写上下文。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { formatRevisionEtag, shouldIgnoreReadError } from '../shared/api/accessApi';
import {
  buildChangeDetailQueryKey,
  canAccessChanges,
  type ChangeDetailRecord,
  type ChangeReadonlyReason,
  type ChangeReceipt,
  type ChangeSet,
  type ChangeStatus,
  formatChangeStatusLabel,
  getChange,
  getChangeReadonlyReason,
  isChangeWritableByMember,
} from '../shared/api/changes';
import {
  ApiProblemError,
  type ParsedProblem,
  parseProblem,
  type QueryKeyScope,
  type ScopedQueryKey,
} from '../shared/api/requests';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from './session/SessionContext';

export type ActiveChangeStatus =
  | 'none'
  | 'loading'
  | 'ready'
  | 'readonly'
  | 'forbidden'
  | 'not_found'
  | 'error';

/** 保存回执核验作用域，确保旧域或旧会话的回执不能修改当前上下文。 */
export interface ReceiptExpectedScope {
  readonly changeId?: string;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly currentRelease: number | null;
}

/** 保存开始时捕获的改动单目标快照，与具体业务定义单项 ETag 分开记录完整上下文。 */
export interface ChangeSaveTarget extends ReceiptExpectedScope {
  readonly changeId: string;
  /** 整单修订号，与具体业务定义单项的 ETag 分开维护。 */
  readonly changeRevision: number;
  /** 整单强 ETag（"rN"），仅用于改动单自身条件写入。 */
  readonly changeEtag: string;
  readonly baseRelease: number;
  readonly authorId: string;
}

/** 供后续建模组与工作台共用的可写改动单上下文（仅作者草稿且含 edit 权限时非空）。 */
export interface WritableChangeContext {
  readonly change: ChangeSet;
  readonly id: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly baseRelease: number;
  readonly status: ChangeStatus;
  /** 整单修订号，与单项定义 ETag 严格分开。 */
  readonly revision: number;
  /** 整单强 ETag（"rN"），仅用于改动单自身写入，不可混作单项 ETag。 */
  readonly changeEtag: string;
  /** 捕获开始保存时的完整目标快照（含单 ID、整单修订、域、作者、授权代次与基线）。 */
  readonly captureSaveTarget: () => ChangeSaveTarget;
  /** 校验开始保存时捕获的目标是否仍与当前激活上下文一致；组件卸载后立即返回 false。 */
  readonly isSaveTargetCurrent: (target: ChangeSaveTarget) => boolean;
  /** 仅接收仍指向同一域、会话与激活单的回执并推进整单修订号，不覆盖新输入或改变选单。 */
  readonly applyChangeReceipt: (
    receipt: ChangeReceipt,
    expectedScope?: ReceiptExpectedScope,
  ) => boolean;
  /** 强制重读当前改动单详情与权限。 */
  readonly refresh: () => Promise<ChangeDetailRecord | null>;
}

/** 同一授权范围（身份、代次、域、发布与草稿）下可恢复的本地未保存标题与说明输入。 */
export interface LocalChangeDraft {
  readonly changeId: string;
  readonly baseRevision: number;
  readonly title: string;
  readonly description: string;
}

/** 同一授权范围下改动单列表的任务位置快照（检索词、状态、归属范围与游标页）。 */
export interface ChangeListViewState {
  readonly scope: 'mine' | 'all';
  readonly status: ChangeStatus;
  readonly search: string;
  readonly cursorStack: ReadonlyArray<string | undefined>;
  readonly pageIndex: number;
}

export interface ActiveChangeContextValue {
  /** 完整上下文隔离键（身份 + 授权代次 + 当前选中域 + 发布号）。 */
  readonly scopeKey: string;
  readonly domainScope: string | null;
  /** 地址栏 ?change= 请求的改动单 ID，未选单时为 null。 */
  readonly requestedChangeId: string | null;
  readonly status: ActiveChangeStatus;
  /** 当前标签页是否有权访问改动单能力（仅凭 change.open 判定）。 */
  readonly canAccessChanges: boolean;
  /** 已由服务端核验读取的改动单详情；未选单、加载中或出错时为 null。 */
  readonly change: ChangeSet | null;
  /** 仅在服务端核验通过（ready 或 readonly）后返回单据 ID，不以地址栏参数代替。 */
  readonly id: string | null;
  readonly authorId: string | null;
  readonly authorName: string | null;
  readonly baseRelease: number | null;
  readonly changeStatus: ChangeStatus | null;
  /** 只有草稿能叠加到发布版上。送审后的内容由审阅页读取。 */
  readonly draftReadBlock: {
    readonly kind: 'blocked';
    readonly message: string;
    readonly actionLabel: string;
    readonly onAction: () => void;
  } | null;
  /** 整单修订号，与具体建模单项 ETag 分开。 */
  readonly revision: number | null;
  /** 整单强 ETag（"rN"），仅供单据自身条件写入使用。 */
  readonly changeEtag: string | null;
  readonly readonlyReason: ChangeReadonlyReason | null;
  /** 仅当为当前作者草稿且服务端 operations 含 edit 时暴露；其他状态一律为 null。 */
  readonly writable: WritableChangeContext | null;
  readonly isWritable: boolean;
  readonly isFetching: boolean;
  readonly error: ParsedProblem | null;
  /** 切换当前标签页选中的改动单（仅写入本标签页 URL ?change=），传 null 回到发布版。 */
  readonly selectChange: (id: string | null, options?: { replace?: boolean }) => void;
  /** 仅在当前上下文仍与发起时 scopeKey 一致时切换选单，防止异步完成误切新页面。 */
  readonly selectChangeIfScopeCurrent: (
    id: string | null,
    expectedScopeKey: string,
    options?: { replace?: boolean },
  ) => boolean;
  /** 退出当前改动单并返回发布版视图。 */
  readonly leaveChange: () => void;
  /** 仅当本标签页仍停留在目标单与原上下文时清理 ?change=，避免异步回调误清新选单。 */
  readonly leaveChangeIfCurrent: (changeId: string, expectedScopeKey?: string) => boolean;
  /** 校验发起异步操作时捕获的 scopeKey 是否仍然有效。 */
  readonly isScopeCurrent: (expectedScopeKey: string) => boolean;
  /** 重新从服务端读取当前改动单与权限。 */
  readonly refresh: () => Promise<ChangeDetailRecord | null>;
  /** 仅当回执指向当前有效域与激活单时推进整单修订号，不改变选单。 */
  readonly applyChangeReceipt: (
    receipt: ChangeReceipt,
    expectedScope?: ReceiptExpectedScope,
  ) => boolean;
  /** 按显式作用域键读取本地未保存输入，避免切换上下文后串写。 */
  readonly getLocalDraft: (targetScopeKey: string, changeId: string) => LocalChangeDraft | null;
  /** 按显式作用域键写入或清理本地未保存输入。 */
  readonly setLocalDraft: (
    targetScopeKey: string,
    changeId: string,
    draft: LocalChangeDraft | null,
  ) => void;
  /** 按显式作用域键读取指定列表视图的任务位置。 */
  readonly getListViewState: (
    targetScopeKey: string,
    viewId: string,
  ) => ChangeListViewState | null;
  /** 按显式作用域键记录指定列表视图的任务位置。 */
  readonly setListViewState: (
    targetScopeKey: string,
    viewId: string,
    state: ChangeListViewState,
  ) => void;
}

import type { ActiveChangeSwitchSnapshot } from './workspaceDomainSwitch';

interface ActiveChangeProviderProps {
  children: ReactNode;
  requestedChangeId: string | null;
  selectedDomainValue: string | null;
  queryScope: QueryKeyScope;
  onSelectChangeId: (id: string | null, options?: { replace?: boolean }) => void;
  onActiveChangeSnapshot?: (snapshot: ActiveChangeSwitchSnapshot) => void;
}

interface LiveActiveSnapshot {
  scopeKey: string;
  requestedChangeId: string | null;
  id: string | null;
  revision: number | null;
  baseRelease: number | null;
  authorId: string | null;
  memberId: string;
  authzGeneration: number;
  domainScope: string | null;
  currentRelease: number | null;
  isWritable: boolean;
}

const ActiveChangeContext = createContext<ActiveChangeContextValue | null>(null);

/** 在工作台会话子树内挂载当前标签页的改动单状态与建模可写上下文。 */
export function ActiveChangeProvider({
  children,
  requestedChangeId,
  selectedDomainValue,
  queryScope,
  onSelectChangeId,
  onActiveChangeSnapshot,
}: ActiveChangeProviderProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();

  const eligible = useMemo(() => canAccessChanges(session), [session]);

  const scopeKey = `${session.member.id}:${session.authzGeneration}:${selectedDomainValue ?? 'none'}:${sessionState.currentRelease ?? 'none'}`;
  const [localDrafts, setLocalDrafts] = useState<Record<string, LocalChangeDraft>>({});
  const [listViews, setListViews] = useState<Record<string, ChangeListViewState>>({});

  const detailQueryKey = useMemo<ScopedQueryKey | readonly [string, string]>(
    () =>
      requestedChangeId
        ? buildChangeDetailQueryKey(queryScope, requestedChangeId, selectedDomainValue)
        : (['changes:detail:idle', scopeKey] as const),
    [queryScope, requestedChangeId, selectedDomainValue, scopeKey],
  );

  // 每次切单、恢复及切域均通过 staleTime: 0 与 gcTime: 0 强制向服务端重读单据和最新权限
  const detailQuery = useQuery<ChangeDetailRecord>({
    queryKey: detailQueryKey,
    enabled: Boolean(requestedChangeId) && eligible,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    queryFn: ({ signal }) => {
      if (!requestedChangeId) {
        return Promise.reject(new Error('缺少目标改动单标识。'));
      }
      return getChange(requestClient, requestedChangeId, signal);
    },
  });

  const resolvedRecord =
    requestedChangeId &&
    eligible &&
    !detailQuery.isPending &&
    !detailQuery.isError &&
    detailQuery.data &&
    detailQuery.data.data.id === requestedChangeId
      ? detailQuery.data
      : null;

  // 旧链接、浏览器后退或其他标签页发布时，不向下游暴露已经结束的草稿。
  const publishedChangeId = resolvedRecord?.data.status === 'published' ? resolvedRecord.data.id : null;
  const resolvedChange = publishedChangeId ? null : resolvedRecord?.data ?? null;
  const resolvedEtag = resolvedChange ? resolvedRecord?.etag ?? null : null;

  const isWritable = Boolean(
    resolvedChange && isChangeWritableByMember(resolvedChange, session.member.id),
  );
  const readonlyReason = resolvedChange
    ? getChangeReadonlyReason(resolvedChange, session.member.id)
    : null;

  const { status, error } = useMemo<{
    status: ActiveChangeStatus;
    error: ParsedProblem | null;
  }>(() => {
    if (!requestedChangeId) {
      return { status: 'none', error: null };
    }
    if (!eligible) {
      return {
        status: 'forbidden',
        error: {
          status: 403,
          code: 'forbidden',
          title: '无权访问改动单',
          detail: '',
          requestId: null,
          retryable: false,
          fieldErrors: [],
        },
      };
    }
    if (detailQuery.isPending) {
      return { status: 'loading', error: null };
    }
    if (detailQuery.isError) {
      if (shouldIgnoreReadError(detailQuery.error)) {
        return { status: 'loading', error: null };
      }
      if (detailQuery.error instanceof ApiProblemError) {
        // 403/404 统一使用安全短文案，避免向提示条、弹层或页面透出未核验的原始错误文本
        if (detailQuery.error.problem.status === 403) {
          return {
            status: 'forbidden',
            error: {
              ...detailQuery.error.problem,
              title: '无权访问改动单',
              detail: '无权访问改动单。',
            },
          };
        }
        if (detailQuery.error.problem.status === 404) {
          return {
            status: 'not_found',
            error: {
              ...detailQuery.error.problem,
              title: '未找到改动单',
              detail: '未找到改动单',
            },
          };
        }
        return { status: 'error', error: detailQuery.error.problem };
      }
      return { status: 'error', error: parseProblem(null) };
    }
    if (!resolvedChange) {
      return { status: 'loading', error: null };
    }
    if (isWritable) {
      return { status: 'ready', error: null };
    }
    return { status: 'readonly', error: null };
  }, [
    requestedChangeId,
    eligible,
    detailQuery.isPending,
    detailQuery.isError,
    detailQuery.error,
    resolvedChange,
    isWritable,
  ]);

  const isProviderMountedRef = useRef(true);
  const liveDetailQueryKeyRef = useRef<ScopedQueryKey | readonly [string, string]>(detailQueryKey);
  const liveSnapshotRef = useRef<LiveActiveSnapshot>({
    scopeKey,
    requestedChangeId,
    id: null,
    revision: null,
    baseRelease: null,
    authorId: null,
    memberId: session.member.id,
    authzGeneration: session.authzGeneration,
    domainScope: selectedDomainValue,
    currentRelease: sessionState.currentRelease,
    isWritable: false,
  });

  useLayoutEffect(() => {
    isProviderMountedRef.current = true;
    return () => {
      isProviderMountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    liveDetailQueryKeyRef.current = detailQueryKey;
    liveSnapshotRef.current = {
      scopeKey,
      requestedChangeId,
      id: resolvedChange?.id ?? null,
      revision: resolvedChange?.revision ?? null,
      baseRelease: resolvedChange?.baseRelease ?? null,
      authorId: resolvedChange?.authorId ?? null,
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: selectedDomainValue,
      currentRelease: sessionState.currentRelease,
      isWritable,
    };
    onActiveChangeSnapshot?.({
      id: resolvedChange?.id ?? null,
      requestedChangeId,
      mainDomainId: resolvedChange?.mainDomainId ?? null,
      itemDomainIds: resolvedChange?.itemDomainIds,
      status,
    });
  }, [
    detailQueryKey,
    scopeKey,
    requestedChangeId,
    resolvedChange?.id,
    resolvedChange?.mainDomainId,
    resolvedChange?.itemDomainIds,
    resolvedChange?.revision,
    resolvedChange?.baseRelease,
    resolvedChange?.authorId,
    session.member.id,
    session.authzGeneration,
    selectedDomainValue,
    sessionState.currentRelease,
    isWritable,
    status,
    onActiveChangeSnapshot,
  ]);

  const isScopeCurrent = useCallback((expectedScopeKey: string): boolean => {
    return isProviderMountedRef.current && liveSnapshotRef.current.scopeKey === expectedScopeKey;
  }, []);

  const selectChange = useCallback(
    (id: string | null, options?: { replace?: boolean }) => {
      onSelectChangeId(id, options);
    },
    [onSelectChangeId],
  );

  const selectChangeIfScopeCurrent = useCallback(
    (id: string | null, expectedScopeKey: string, options?: { replace?: boolean }): boolean => {
      if (!isProviderMountedRef.current || liveSnapshotRef.current.scopeKey !== expectedScopeKey) {
        return false;
      }
      onSelectChangeId(id, options);
      return true;
    },
    [onSelectChangeId],
  );

  const leaveChange = useCallback(() => {
    onSelectChangeId(null, { replace: true });
  }, [onSelectChangeId]);

  const changeStatus = resolvedChange?.status;
  const draftReadBlock = useMemo<ActiveChangeContextValue['draftReadBlock']>(() => {
    if (!changeStatus || changeStatus === 'draft') return null;
    return {
      kind: 'blocked',
      message: changeStatus === 'abandoned'
        ? '当前改动单已放弃，无法继续查看或编辑。'
        : `当前改动单${formatChangeStatusLabel(changeStatus)}，请在“发布与历史”中查看送审内容。`,
      actionLabel: '回到发布版',
      onAction: leaveChange,
    };
  }, [changeStatus, leaveChange]);

  const leaveChangeIfCurrent = useCallback(
    (changeId: string, expectedScopeKey?: string): boolean => {
      if (!isProviderMountedRef.current) {
        return false;
      }
      const live = liveSnapshotRef.current;
      if (live.requestedChangeId !== changeId) {
        return false;
      }
      if (expectedScopeKey && live.scopeKey !== expectedScopeKey) {
        return false;
      }
      onSelectChangeId(null, { replace: true });
      return true;
    },
    [onSelectChangeId],
  );

  useEffect(() => {
    if (publishedChangeId) leaveChangeIfCurrent(publishedChangeId, scopeKey);
  }, [publishedChangeId, scopeKey, leaveChangeIfCurrent]);

  const refresh = useCallback(async (): Promise<ChangeDetailRecord | null> => {
    if (!requestedChangeId || !eligible) {
      return null;
    }
    const result = await detailQuery.refetch();
    return result.data ?? null;
  }, [detailQuery, eligible, requestedChangeId]);

  const applyChangeReceipt = useCallback(
    (receipt: ChangeReceipt, expectedScope?: ReceiptExpectedScope): boolean => {
      if (!isProviderMountedRef.current) {
        return false;
      }
      const live = liveSnapshotRef.current;
      if (!live.id || live.id !== receipt.id) {
        return false;
      }
      if (expectedScope) {
        if (
          (expectedScope.changeId && expectedScope.changeId !== live.id) ||
          expectedScope.memberId !== live.memberId ||
          expectedScope.authzGeneration !== live.authzGeneration ||
          expectedScope.domainScope !== live.domainScope ||
          expectedScope.currentRelease !== live.currentRelease
        ) {
          return false;
        }
      }
      if (live.revision !== null && receipt.revision < live.revision) {
        return false;
      }
      let updated = false;
      queryClient.setQueryData<ChangeDetailRecord>(liveDetailQueryKeyRef.current, (prev) => {
        if (!prev || prev.data.id !== receipt.id) {
          return prev;
        }
        if (receipt.revision < prev.data.revision) {
          return prev;
        }
        updated = true;
        const data = { ...prev.data, revision: receipt.revision };
        // 回执只确认修订，直接改动数和涉及的分组都要按新修订重读。
        if (receipt.revision > prev.data.revision) {
          delete data.itemCount;
          delete data.itemDomainIds;
        }
        return {
          data,
          etag: formatRevisionEtag(receipt.revision),
        };
      });
      if (updated) {
        if (live.revision !== receipt.revision) {
          void queryClient.invalidateQueries({ queryKey: liveDetailQueryKeyRef.current, exact: true });
        }
        liveSnapshotRef.current = {
          ...live,
          revision: receipt.revision,
        };
      }
      return updated;
    },
    [queryClient],
  );

  const isSaveTargetCurrent = useCallback((target: ChangeSaveTarget): boolean => {
    if (!isProviderMountedRef.current) {
      return false;
    }
    const live = liveSnapshotRef.current;
    return (
      live.isWritable &&
      live.id === target.changeId &&
      live.revision === target.changeRevision &&
      live.baseRelease === target.baseRelease &&
      live.authorId === target.authorId &&
      live.memberId === target.memberId &&
      live.authzGeneration === target.authzGeneration &&
      live.domainScope === target.domainScope &&
      live.currentRelease === target.currentRelease
    );
  }, []);

  const writable = useMemo<WritableChangeContext | null>(() => {
    if (!isWritable || !resolvedChange || !resolvedEtag) {
      return null;
    }
    const snapshotTarget: ChangeSaveTarget = {
      changeId: resolvedChange.id,
      changeRevision: resolvedChange.revision,
      changeEtag: resolvedEtag,
      baseRelease: resolvedChange.baseRelease,
      authorId: resolvedChange.authorId,
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: selectedDomainValue,
      currentRelease: sessionState.currentRelease,
    };

    return {
      change: resolvedChange,
      id: resolvedChange.id,
      authorId: resolvedChange.authorId,
      authorName: resolvedChange.authorName,
      baseRelease: resolvedChange.baseRelease,
      status: resolvedChange.status,
      revision: resolvedChange.revision,
      changeEtag: resolvedEtag,
      captureSaveTarget: () => ({ ...snapshotTarget }),
      isSaveTargetCurrent,
      applyChangeReceipt: (receipt, expectedScope) =>
        applyChangeReceipt(receipt, expectedScope ?? snapshotTarget),
      refresh,
    };
  }, [
    isWritable,
    resolvedChange,
    resolvedEtag,
    session.member.id,
    session.authzGeneration,
    selectedDomainValue,
    sessionState.currentRelease,
    isSaveTargetCurrent,
    applyChangeReceipt,
    refresh,
  ]);

  const getLocalDraft = useCallback(
    (targetScopeKey: string, changeId: string): LocalChangeDraft | null => {
      return localDrafts[`${targetScopeKey}:${changeId}`] ?? null;
    },
    [localDrafts],
  );

  const setLocalDraft = useCallback(
    (targetScopeKey: string, changeId: string, draft: LocalChangeDraft | null) => {
      const storageKey = `${targetScopeKey}:${changeId}`;
      setLocalDrafts((prev) => {
        if (!draft) {
          if (!(storageKey in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[storageKey];
          return next;
        }
        const existing = prev[storageKey];
        if (
          existing &&
          existing.baseRevision === draft.baseRevision &&
          existing.title === draft.title &&
          existing.description === draft.description
        ) {
          return prev;
        }
        return { ...prev, [storageKey]: draft };
      });
    },
    [],
  );

  const getListViewState = useCallback(
    (targetScopeKey: string, viewId: string): ChangeListViewState | null => {
      return listViews[`${targetScopeKey}:${viewId}`] ?? null;
    },
    [listViews],
  );

  const setListViewState = useCallback(
    (targetScopeKey: string, viewId: string, state: ChangeListViewState) => {
      const storageKey = `${targetScopeKey}:${viewId}`;
      setListViews((prev) => {
        const existing = prev[storageKey];
        if (
          existing &&
          existing.scope === state.scope &&
          existing.status === state.status &&
          existing.search === state.search &&
          existing.pageIndex === state.pageIndex &&
          existing.cursorStack.length === state.cursorStack.length &&
          existing.cursorStack.every((cursor, idx) => cursor === state.cursorStack[idx])
        ) {
          return prev;
        }
        return {
          ...prev,
          [storageKey]: state,
        };
      });
    },
    [],
  );

  const value = useMemo<ActiveChangeContextValue>(
    () => ({
      scopeKey,
      domainScope: selectedDomainValue,
      requestedChangeId,
      status,
      canAccessChanges: eligible,
      change: resolvedChange,
      id: resolvedChange?.id ?? null,
      authorId: resolvedChange?.authorId ?? null,
      authorName: resolvedChange?.authorName ?? null,
      baseRelease: resolvedChange?.baseRelease ?? null,
      changeStatus: resolvedChange?.status ?? null,
      draftReadBlock,
      revision: resolvedChange?.revision ?? null,
      changeEtag: resolvedEtag,
      readonlyReason,
      writable,
      isWritable,
      isFetching: Boolean(requestedChangeId) && eligible && detailQuery.isFetching,
      error,
      selectChange,
      selectChangeIfScopeCurrent,
      leaveChange,
      leaveChangeIfCurrent,
      isScopeCurrent,
      refresh,
      applyChangeReceipt,
      getLocalDraft,
      setLocalDraft,
      getListViewState,
      setListViewState,
    }),
    [
      scopeKey,
      selectedDomainValue,
      requestedChangeId,
      status,
      eligible,
      resolvedChange,
      resolvedEtag,
      draftReadBlock,
      readonlyReason,
      writable,
      isWritable,
      detailQuery.isFetching,
      error,
      selectChange,
      selectChangeIfScopeCurrent,
      leaveChange,
      leaveChangeIfCurrent,
      isScopeCurrent,
      refresh,
      applyChangeReceipt,
      getLocalDraft,
      setLocalDraft,
      getListViewState,
      setListViewState,
    ],
  );

  return <ActiveChangeContext.Provider value={value}>{children}</ActiveChangeContext.Provider>;
}

/** 读取当前标签页的改动单上下文（含加载、无权、只读、失败与可写状态）。 */
export function useActiveChange(): ActiveChangeContextValue {
  const context = useContext(ActiveChangeContext);
  if (!context) {
    throw new Error('useActiveChange 必须在 WorkspaceProvider 内使用。');
  }
  return context;
}

/** 读取当前可写改动单上下文；非本人可编辑草稿时返回 null，调用组件卸载后 isSaveTargetCurrent 立即失效。 */
export function useWritableChange(): WritableChangeContext | null {
  const activeChange = useActiveChange();
  const consumerMountedRef = useRef(true);

  useEffect(() => {
    consumerMountedRef.current = true;
    return () => {
      consumerMountedRef.current = false;
    };
  }, []);

  const baseWritable = activeChange.writable;
  return useMemo<WritableChangeContext | null>(() => {
    if (!baseWritable) {
      return null;
    }
    return {
      ...baseWritable,
      isSaveTargetCurrent: (target: ChangeSaveTarget) =>
        consumerMountedRef.current && baseWritable.isSaveTargetCurrent(target),
    };
  }, [baseWritable]);
}
