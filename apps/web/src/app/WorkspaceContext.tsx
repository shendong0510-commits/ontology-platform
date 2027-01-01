// 工作台外壳上下文：管理业务域与当前标签页改动单查询参数、页头槽位、侧栏数量位、右侧信息栏槽位与全局搜索开关。
import { useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useMatch, useSearchParams } from 'react-router';
import { CHANGE_RESOURCES } from '../shared/api/changes';
import type { QueryKeyScope, SessionDomain } from '../shared/api/requests';
import type {
  InspectorFocusField,
  InspectorLayoutMetrics,
  InspectorMode,
} from '../shared/ui';
import { ActiveChangeProvider } from './changeContext';
import { buildExplorePath, EXPLORE_PATH } from './router/explorePath';
import { ALL_DOMAINS_VALUE, type NavItemId } from './router/navigation';
import { useAuthenticatedSession, useSessionState } from './session/SessionContext';
import {
  type ActiveChangeSwitchSnapshot,
  changeIncludesDomain,
  forgetDomainWorkingDraft,
  forgetRememberedChangeById,
  getRememberedDomainWorkingDraft,
  isDomainWritableForWorkbench,
  pruneRememberedDomainWorkingDrafts,
  rememberDomainWorkingDraft,
  resolveDefaultDomainValue,
  resolveDomainSwitchChangeAction,
} from './workspaceDomainSwitch';

export {
  type ActiveChangeContextValue,
  type ActiveChangeStatus,
  type ChangeListViewState,
  type ChangeSaveTarget,
  type LocalChangeDraft,
  type ReceiptExpectedScope,
  useActiveChange,
  useWritableChange,
  type WritableChangeContext,
} from './changeContext';

export interface WorkspaceHeaderSlots {
  title?: string;
  titleSlot?: ReactNode;
  changeSetSlot?: ReactNode;
  primaryActionSlot?: ReactNode;
}

export interface WorkspaceInspectorSlot {
  open: boolean;
  title: string;
  description?: string;
  content: ReactNode;
  footer?: ReactNode;
  mode?: InspectorMode;
  /** 同一选择暂时收起后可从边缘唤回，换选立即显示。 */
  autoHideTarget?: object;
  modal?: boolean;
  focusField?: InspectorFocusField | null;
  onOpenChange?: (open: boolean) => void;
  onLayoutChange?: (metrics: InspectorLayoutMetrics) => void;
}

export interface SelectDomainOptions {
  /** 显式跨组操作需要沿用当前改动单时传 true；普通切组默认按主分组归属自动隔离。 */
  readonly preserveChange?: boolean;
}

export interface WorkspaceContextValue {
  /** 当前下拉选中的域值：域 ID、管理员的 __all__，或无域时的 null。 */
  selectedDomainValue: string | null;
  /** 当前具体业务域对象；选“全部业务域”或无可用域时为 null。 */
  activeDomain: SessionDomain | null;
  isAllDomainsSelected: boolean;
  /** 当前是否存在两个及以上可切换的业务域选项。 */
  canSwitchDomain: boolean;
  selectDomain: (nextValue: string | null, options?: SelectDomainOptions) => void;
  /** 唤起侧栏中的已有业务域选择器（侧栏收起时先自动展开）。 */
  openDomainPicker: () => void;
  registerDomainPickerOpener: (opener: (() => void) | null) => void;
  buildPathWithDomain: (target: string) => string;
  queryScope: QueryKeyScope;
  /** 当前标签页地址栏中的 ?change= 改动单标识，未选单时为 null。 */
  changeSetId: string | null;
  setChangeSetId: (id: string | null, options?: { replace?: boolean }) => void;
  headerSlots: WorkspaceHeaderSlots;
  setHeaderSlots: (slots: WorkspaceHeaderSlots) => void;
  navCounts: Partial<Record<NavItemId, number>>;
  setNavCounts: (counts: Partial<Record<NavItemId, number>>) => void;
  inspector: WorkspaceInspectorSlot | null;
  setInspector: (slot: WorkspaceInspectorSlot | null) => void;
  searchOpen: boolean;
  openSearch: () => void;
  closeSearch: () => void;
  notificationsOpen: boolean;
  openNotifications: () => void;
  closeNotifications: () => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

/** 在已认证会话子树内提供工作台级状态与扩展槽位；切换成员时会随外层 key 彻底重置。 */
export function WorkspaceProvider({ children }: { children: ReactNode }): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const inExplore = useMatch(EXPLORE_PATH) !== null;

  const [headerSlots, setHeaderSlots] = useState<WorkspaceHeaderSlots>({});
  const [navCounts, setNavCounts] = useState<Partial<Record<NavItemId, number>>>({});
  const [inspector, setInspector] = useState<WorkspaceInspectorSlot | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const domainPickerOpenerRef = useRef<(() => void) | null>(null);
  const activeChangeSnapshotRef = useRef<ActiveChangeSwitchSnapshot | null>(null);
  const pendingAutoRestoreRef = useRef<{
    readonly domainId: string;
    readonly changeId: string;
  } | null>(null);
  const [rejectedAutoRestoreChangeId, setRejectedAutoRestoreChangeId] = useState<string | null>(
    null,
  );

  const authDraftScope = useMemo(
    () => ({
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
    }),
    [session.member.id, session.authzGeneration],
  );
  const authDraftScopeRef = useRef(authDraftScope);
  authDraftScopeRef.current = authDraftScope;

  useEffect(() => {
    pruneRememberedDomainWorkingDrafts(authDraftScope);
    pendingAutoRestoreRef.current = null;
    setRejectedAutoRestoreChangeId(null);
  }, [authDraftScope]);

  const urlDomainParam = searchParams.get('domain');
  const changeSetId = searchParams.get('change')?.trim() || null;

  // 严格按当前成员实际可见的业务域解析选中域；普通成员无深链时不落到只读公共分组，优先可写业务分组
  const selectedDomainValue = useMemo<string | null>(
    () =>
      resolveDefaultDomainValue({
        urlDomainParam,
        domains: session.domains,
        isAdmin: session.member.isAdmin,
      }),
    [urlDomainParam, session.domains, session.member.isAdmin],
  );

  const selectedDomainValueRef = useRef(selectedDomainValue);
  selectedDomainValueRef.current = selectedDomainValue;

  const activeDomain = useMemo<SessionDomain | null>(() => {
    if (!selectedDomainValue || selectedDomainValue === ALL_DOMAINS_VALUE) {
      return null;
    }
    return session.domains.find((domain) => domain.id === selectedDomainValue) ?? null;
  }, [selectedDomainValue, session.domains]);

  const isAllDomainsSelected = selectedDomainValue === ALL_DOMAINS_VALUE;
  const canSwitchDomain = (session.member.isAdmin ? 1 : 0) + session.domains.length > 1;

  const evictActiveChangeDetailCache = useCallback(() => {
    queryClient.removeQueries({
      predicate: (query) => query.queryKey[0] === CHANGE_RESOURCES.detail,
    });
  }, [queryClient]);

  const setChangeSetId = useCallback(
    (id: string | null, options?: { replace?: boolean }) => {
      const normalized = id?.trim() || null;
      pendingAutoRestoreRef.current = null;
      setRejectedAutoRestoreChangeId(null);
      if (!normalized && changeSetId) {
        // 只清掉指向本单的记录，历史链接可能与该分组最近编辑的草稿不同。
        forgetRememberedChangeById(authDraftScopeRef.current, changeSetId);
      }
      if (normalized === changeSetId) {
        if (normalized) {
          void queryClient.invalidateQueries({
            predicate: (query) => query.queryKey[0] === CHANGE_RESOURCES.detail,
          });
        }
        return;
      }
      evictActiveChangeDetailCache();
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (normalized) {
            next.set('change', normalized);
          } else {
            next.delete('change');
          }
          return next;
        },
        { replace: options?.replace ?? false },
      );
    },
    [changeSetId, evictActiveChangeDetailCache, queryClient, setSearchParams],
  );

  const handleActiveChangeSnapshot = useCallback((snapshot: ActiveChangeSwitchSnapshot) => {
    activeChangeSnapshotRef.current = snapshot;
    const scope = authDraftScopeRef.current;
    const targetChangeId = snapshot.id ?? snapshot.requestedChangeId ?? null;

    if (snapshot.status === 'ready' && snapshot.id && snapshot.mainDomainId) {
      rememberDomainWorkingDraft(scope, snapshot.mainDomainId, snapshot.id);
      const selected = selectedDomainValueRef.current;
      if (selected && selected !== snapshot.mainDomainId && changeIncludesDomain(snapshot, selected)) {
        rememberDomainWorkingDraft(scope, selected, snapshot.id);
      }
    } else if (
      targetChangeId &&
      (snapshot.status === 'readonly' ||
        snapshot.status === 'forbidden' ||
        snapshot.status === 'not_found')
    ) {
      forgetRememberedChangeById(scope, targetChangeId);
    }

    const pending = pendingAutoRestoreRef.current;
    if (!pending) {
      return;
    }
    if (snapshot.requestedChangeId && snapshot.requestedChangeId !== pending.changeId) {
      pendingAutoRestoreRef.current = null;
      return;
    }
    if (snapshot.status === 'loading') {
      return;
    }
    if (snapshot.status === 'ready' && changeIncludesDomain(snapshot, pending.domainId)) {
      pendingAutoRestoreRef.current = null;
      return;
    }
    // 自动恢复的草稿经服务端核权后已只读、撤权、失效或归属不符：忘记记忆并退回发布版
    forgetDomainWorkingDraft(scope, pending.domainId, pending.changeId);
    forgetRememberedChangeById(scope, pending.changeId);
    pendingAutoRestoreRef.current = null;
    setRejectedAutoRestoreChangeId(pending.changeId);
  }, []);

  useEffect(() => {
    if (!rejectedAutoRestoreChangeId) {
      return;
    }
    const rejected = rejectedAutoRestoreChangeId;
    setRejectedAutoRestoreChangeId(null);
    if (changeSetId !== rejected) {
      return;
    }
    evictActiveChangeDetailCache();
    setSearchParams(
      (prev) => {
        if (prev.get('change')?.trim() !== rejected) {
          return prev;
        }
        const next = new URLSearchParams(prev);
        next.delete('change');
        return next;
      },
      { replace: true },
    );
  }, [changeSetId, evictActiveChangeDetailCache, rejectedAutoRestoreChangeId, setSearchParams]);

  const selectDomain = useCallback(
    (nextValue: string | null, options?: SelectDomainOptions) => {
      if (nextValue === ALL_DOMAINS_VALUE && !session.member.isAdmin) {
        return;
      }
      const nextDomainObj =
        nextValue && nextValue !== ALL_DOMAINS_VALUE
          ? (session.domains.find((domain) => domain.id === nextValue) ?? null)
          : null;
      if (nextValue && nextValue !== ALL_DOMAINS_VALUE && !nextDomainObj) {
        return;
      }
      if (nextValue === selectedDomainValue) {
        return;
      }

      const scope = authDraftScopeRef.current;
      const currentSnapshot = activeChangeSnapshotRef.current;
      if (
        currentSnapshot?.status === 'ready' &&
        currentSnapshot.id &&
        currentSnapshot.mainDomainId
      ) {
        rememberDomainWorkingDraft(scope, currentSnapshot.mainDomainId, currentSnapshot.id);
      }

      // 浏览已发布对象时切组是一条新历史。清空原类型、草稿及其他旧参数，不恢复建模草稿。
      if (inExplore) {
        pendingAutoRestoreRef.current = null;
        setRejectedAutoRestoreChangeId(null);
        evictActiveChangeDetailCache();
        setSearchParams(nextValue ? { domain: nextValue } : {});
        return;
      }

      const nextDomainCanWrite = isDomainWritableForWorkbench(nextDomainObj);
      const rememberedNextChangeId = nextDomainObj
        ? getRememberedDomainWorkingDraft(scope, nextDomainObj.id)
        : null;

      const changeAction = resolveDomainSwitchChangeAction({
        currentDomainValue: selectedDomainValue,
        nextDomainValue: nextValue,
        currentChangeId: changeSetId,
        activeChange: currentSnapshot,
        preserveChange: options?.preserveChange,
        nextDomainCanWrite,
        rememberedNextChangeId,
      });

      if (changeAction.kind === 'restore' && nextValue) {
        pendingAutoRestoreRef.current = {
          domainId: nextValue,
          changeId: changeAction.changeId,
        };
      } else {
        pendingAutoRestoreRef.current = null;
      }
      setRejectedAutoRestoreChangeId(null);

      // 切域前清掉旧域改动单缓存，确保恢复的原组工作草稿重新向服务端核权
      evictActiveChangeDetailCache();
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextValue) {
            next.set('domain', nextValue);
          } else {
            next.delete('domain');
          }
          if (changeAction.kind === 'clear') {
            next.delete('change');
          } else if (changeAction.kind === 'restore') {
            next.set('change', changeAction.changeId);
          }
          return next;
        },
        { replace: true },
      );
    },
    [
      changeSetId,
      evictActiveChangeDetailCache,
      inExplore,
      selectedDomainValue,
      session.domains,
      session.member.isAdmin,
      setSearchParams,
    ],
  );

  const registerDomainPickerOpener = useCallback((opener: (() => void) | null) => {
    domainPickerOpenerRef.current = opener;
  }, []);

  const openDomainPicker = useCallback(() => {
    domainPickerOpenerRef.current?.();
  }, []);

  // 跨页导航时同时保留当前业务域、当前标签页改动单与目标路径自带查询参数
  const buildPathWithDomain = useCallback(
    (target: string): string => {
      const hashIndex = target.indexOf('#');
      const beforeHash = hashIndex >= 0 ? target.slice(0, hashIndex) : target;
      const hashSuffix = hashIndex >= 0 ? target.slice(hashIndex) : '';
      const queryIndex = beforeHash.indexOf('?');
      const pathname = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
      const existingSearch = queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '';
      const query = new URLSearchParams(existingSearch);

      if (pathname === EXPLORE_PATH) {
        return buildExplorePath(query.get('domain') ?? selectedDomainValue, query.get('type'));
      }
      if (selectedDomainValue && !query.has('domain')) {
        query.set('domain', selectedDomainValue);
      }
      if (changeSetId && !query.has('change')) {
        query.set('change', changeSetId);
      }
      const search = query.toString();
      return `${pathname}${search ? `?${search}` : ''}${hashSuffix}`;
    },
    [selectedDomainValue, changeSetId],
  );

  const queryScope = useMemo<QueryKeyScope>(
    () => ({
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainId: activeDomain?.id ?? null,
      release: sessionState.currentRelease,
      changeSetId,
    }),
    [session.member.id, session.authzGeneration, activeDomain?.id, sessionState.currentRelease, changeSetId],
  );

  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openNotifications = useCallback(() => setNotificationsOpen(true), []);
  const closeNotifications = useCallback(() => setNotificationsOpen(false), []);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      selectedDomainValue,
      activeDomain,
      isAllDomainsSelected,
      canSwitchDomain,
      selectDomain,
      openDomainPicker,
      registerDomainPickerOpener,
      buildPathWithDomain,
      queryScope,
      changeSetId,
      setChangeSetId,
      headerSlots,
      setHeaderSlots,
      navCounts,
      setNavCounts,
      inspector,
      setInspector,
      searchOpen,
      openSearch,
      closeSearch,
      notificationsOpen,
      openNotifications,
      closeNotifications,
    }),
    [
      selectedDomainValue,
      activeDomain,
      isAllDomainsSelected,
      canSwitchDomain,
      selectDomain,
      openDomainPicker,
      registerDomainPickerOpener,
      buildPathWithDomain,
      queryScope,
      changeSetId,
      setChangeSetId,
      headerSlots,
      navCounts,
      inspector,
      searchOpen,
      openSearch,
      closeSearch,
      notificationsOpen,
      openNotifications,
      closeNotifications,
    ],
  );

  return (
    <WorkspaceContext.Provider value={value}>
      <ActiveChangeProvider
        requestedChangeId={changeSetId}
        selectedDomainValue={selectedDomainValue}
        queryScope={queryScope}
        onSelectChangeId={setChangeSetId}
        onActiveChangeSnapshot={handleActiveChangeSnapshot}
      >
        {children}
      </ActiveChangeProvider>
    </WorkspaceContext.Provider>
  );
}

/** 读取当前工作台上下文，供页面注册页头操作、侧栏数量、右侧信息栏与缓存作用域。 */
export function useWorkspace(): WorkspaceContextValue {
  const context = useContext(WorkspaceContext);
  if (!context) {
    throw new Error('useWorkspace 必须在 WorkspaceProvider 内使用。');
  }
  return context;
}
