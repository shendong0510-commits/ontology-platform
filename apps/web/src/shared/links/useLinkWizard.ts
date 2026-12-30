// 链接四步向导主 Hook：管理建模可读的对象候选与翻页、两端及中间对象详情、经中间对象多页外键路径、实时核重，并组合抽样与提交事务。
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../app/session/SessionContext';
import type { WritableChangeContext } from '../../app/WorkspaceContext';
import {
  buildDataTableDetailQueryKey,
  getDataTable,
} from '../api/dataTables';
import {
  buildDefinitionDetailQueryKey,
  buildDefinitionsListQueryKey,
  canReadModelingForDomainId,
  type DefinitionDetail,
  type DefinitionDetailRecord,
  type DefinitionSummary,
  getDefinition,
  listDefinitions,
  type SourceColumn,
} from '../api/definitions';
import {
  buildObjectLinksQueryKey,
  checkLinkName,
  type LinkCardinality,
  type LinkDetail,
  type LinkSummary,
  listLinks,
} from '../api/links';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
  type QueryKeyScope,
} from '../api/requests';
import type { TableSelectionPayload } from '../data-assets';
import { suggestApiName } from '../reusable';
import { useLinkAttribution } from './linkAttribution';
import {
  applySuggestedLinkNames,
  buildJoinColumnBinding,
  buildJoinTableBinding,
  createInitialLinkWizardState,
  getAllowedCardinalities,
  getDefaultCardinalityForSource,
  inferForeignKeyDirectionAndProperty,
  type LinkCommitPlan,
  type LinkSourceKind,
  type LinkWizardMode,
  type LinkWizardState,
  type LinkWizardStepId,
  swapLinkWizardDirection,
} from './linkModel';
import {
  buildLinkScopeKey,
  getScopedLinkWizardState,
  type LinkScopeDescriptor,
  setScopedLinkWizardState,
} from './linkStore';
import {
  evaluateForeignKeyAdvisory,
  evaluateForeignKeyIssue,
  evaluateJoinTableIssues,
  type LinkBlockingIssue,
  validateLinkApiNameFormat,
  validateLinkEndApiNameFormat,
  validateLinkWizard,
} from './linkValidation';
import {
  type LinkConflictState,
  type LinkWizardCommittedPayload,
  useLinkCommit,
} from './useLinkCommit';
import { useLinkSampling } from './useLinkSampling';
import { useObjectWizardDraft } from './useObjectWizardDraft';

export type { LinkConflictState, LinkWizardCommittedPayload };

export type NameCheckStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'invalid'
  | 'taken'
  | 'otherDraft'
  | 'error';

export interface NameCheckFeedback {
  readonly status: NameCheckStatus;
  readonly message: string | null;
}

export interface UseLinkWizardOptions {
  open: boolean;
  mode: LinkWizardMode;
  scope: LinkScopeDescriptor;
  queryScope: QueryKeyScope;
  domainId: string;
  writableChange: WritableChangeContext | null;
  initialFromObjectId?: string | null;
  initialToObjectId?: string | null;
  initialEditStep?: 'naming' | 'keys';
  existingDetail?: LinkDetail | null;
  existingEtag?: string | null;
  onCommitted: (payload: LinkWizardCommittedPayload) => void;
  onClose: () => void;
}

interface ExtraPageCursorState {
  readonly fetchedAny: boolean;
  readonly nextCursor: string | null;
}

const INITIAL_EXTRA_PAGE_STATE: ExtraPageCursorState = {
  fetchedAny: false,
  nextCursor: null,
};

function extractProblem(error: unknown, fallback: string): ParsedProblem {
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

function buildTargetKey(
  mode: LinkWizardMode,
  existingDetail?: LinkDetail | null,
  initialFromObjectId?: string | null,
  initialToObjectId?: string | null,
): string {
  if (mode === 'edit' && existingDetail) {
    return `edit:${existingDetail.document.stableId ?? existingDetail.summary.id}`;
  }
  if (initialToObjectId) {
    return `create:${initialFromObjectId ?? 'none'}-->${initialToObjectId}`;
  }
  return `create:${initialFromObjectId ?? 'global'}`;
}

function isRestoredBaselineStale(
  restored: LinkWizardState,
  existingDetail: LinkDetail | null | undefined,
  existingEtag: string | null | undefined,
): boolean {
  if (restored.mode !== 'edit' || !existingDetail || restored.pendingCommitPlan) {
    return false;
  }
  const latestRev = typeof existingDetail.revision === 'number' ? existingDetail.revision : null;
  const latestEtag = existingEtag ?? null;
  if (latestRev !== restored.baselineRevision) {
    return true;
  }
  if (latestEtag !== restored.baselineEtag) {
    return true;
  }
  return false;
}

function useDebouncedNameCheck(params: {
  enabled: boolean;
  changeId: string | null;
  apiName: string;
  formatError: string | null;
  stableId: string | null;
  objectType: string | null;
  kindLabel: string;
}): NameCheckFeedback {
  const { enabled, changeId, apiName, formatError, stableId, objectType, kindLabel } = params;
  const requestClient = useRequestClient();
  const [feedback, setFeedback] = useState<NameCheckFeedback>({ status: 'idle', message: null });

  const trimmed = apiName.trim();

  useEffect(() => {
    if (!enabled || !changeId || !trimmed) {
      setFeedback({ status: 'idle', message: null });
      return;
    }
    if (formatError) {
      setFeedback({ status: 'invalid', message: formatError });
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setFeedback({ status: 'checking', message: '正在检查名称…' });
      void checkLinkName(
        requestClient,
        {
          change: changeId,
          apiName: trimmed,
          stableId: stableId ?? undefined,
          objectType: objectType ?? undefined,
        },
        controller.signal,
      )
        .then((res) => {
          if (controller.signal.aborted) {
            return;
          }
          if (res.result === 'available') {
            setFeedback({ status: 'available', message: null });
          } else if (res.result === 'otherDraft') {
            setFeedback({
              status: 'otherDraft',
              message: `其他改动单也使用了该${kindLabel}。`,
            });
          } else if (res.result === 'taken') {
            setFeedback({
              status: 'taken',
              message: `该${kindLabel}已被占用（不区分大小写），请更换名称。`,
            });
          } else {
            setFeedback({
              status: 'invalid',
              message: `${kindLabel}格式不符合要求。`,
            });
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || isAbortOrStaleError(error)) {
            return;
          }
          setFeedback({ status: 'error', message: null });
        });
    }, 300);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [changeId, enabled, formatError, kindLabel, objectType, requestClient, stableId, trimmed]);

  return feedback;
}

/** 驱动建立与编辑有方向链接的 4 步向导全部状态、查询、校验、抽样与提交事务。 */
export function useLinkWizard({
  open,
  mode,
  scope,
  queryScope,
  domainId,
  writableChange,
  initialFromObjectId = null,
  initialToObjectId = null,
  initialEditStep,
  existingDetail = null,
  existingEtag = null,
  onCommitted,
  onClose,
}: UseLinkWizardOptions) {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();

  const objectDraft = useObjectWizardDraft(domainId, open && mode === 'create' && !scope.changeSetId);
  const changeId = writableChange?.id ?? scope.changeSetId ?? objectDraft.selected?.id ?? null;
  const changeRevision = writableChange?.revision ?? objectDraft.selected?.revision ?? null;
  const scopeKey = buildLinkScopeKey(scope);
  const targetKey = buildTargetKey(mode, existingDetail, initialFromObjectId, initialToObjectId);
  const instanceIdentity = `${scopeKey}::${mode}::${domainId}::${targetKey}`;

  const resolveInitial = useCallback((): {
    readonly state: LinkWizardState;
    readonly staleBaseline: boolean;
  } => {
    const restored = getScopedLinkWizardState(scope, targetKey);
    if (restored && restored.mode === mode && restored.domainId === domainId) {
      // 重开编辑时绝不偷换 restored.baselineEtag / itemEtag，仅标注基线已变化供用户决定
      return {
        state: restored,
        staleBaseline: isRestoredBaselineStale(restored, existingDetail, existingEtag),
      };
    }
    return {
      state: createInitialLinkWizardState({
        mode,
        domainId,
        initialFromObjectId,
        initialToObjectId,
        initialEditStep,
        existingDetail,
        existingEtag,
      }),
      staleBaseline: false,
    };
  }, [
    domainId,
    existingDetail,
    existingEtag,
    initialEditStep,
    initialFromObjectId,
    initialToObjectId,
    mode,
    scope,
    targetKey,
  ]);

  const initialResolvedRef = useRef(resolveInitial());
  const [state, setState] = useState<LinkWizardState>(() => initialResolvedRef.current.state);
  const [staleBaseline, setStaleBaseline] = useState<boolean>(
    () => initialResolvedRef.current.staleBaseline,
  );
  const stateRef = useRef<LinkWizardState>(state);
  stateRef.current = state;

  const prevIdentityRef = useRef(instanceIdentity);
  const prevOpenRef = useRef(open);
  const activeIdentityRef = useRef(instanceIdentity);
  activeIdentityRef.current = instanceIdentity;
  const mountedRef = useRef(true);

  const inFlightCommitRef = useRef<{
    readonly identity: string;
    readonly plan: LinkCommitPlan;
  } | null>(null);

  // 对象列表续页、跨组搜索与经中间对象路径续页均带独立中止控制与已读末页区分
  const [extraObjects, setExtraObjects] = useState<DefinitionSummary[]>([]);
  const [objectsPageState, setObjectsPageState] =
    useState<ExtraPageCursorState>(INITIAL_EXTRA_PAGE_STATE);
  const [loadingMoreObjects, setLoadingMoreObjects] = useState(false);
  const objectsMoreAbortRef = useRef<AbortController | null>(null);
  const [objectSearch, setObjectSearch] = useState('');
  const [debouncedObjectSearch, setDebouncedObjectSearch] = useState('');
  const autoInferredPairKeyRef = useRef<string | null>(null);
  const manualDirectionOrFkRef = useRef(false);

  useEffect(() => {
    const trimmed = objectSearch.trim();
    if (!trimmed) {
      setDebouncedObjectSearch('');
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedObjectSearch(trimmed);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [objectSearch]);

  const [extraViaLinks, setExtraViaLinks] = useState<LinkSummary[]>([]);
  const [viaPageState, setViaPageState] =
    useState<ExtraPageCursorState>(INITIAL_EXTRA_PAGE_STATE);
  const [loadingMoreViaLinks, setLoadingMoreViaLinks] = useState(false);
  const viaMoreAbortRef = useRef<AbortController | null>(null);
  const [attributionPanelOpen, setAttributionPanelOpen] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      objectsMoreAbortRef.current?.abort();
      viaMoreAbortRef.current?.abort();
    };
  }, []);

  const replaceState = useCallback((next: LinkWizardState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const commitState = useCallback(
    (updater: (prev: LinkWizardState) => LinkWizardState) => {
      setState((prev) => {
        const next = updater(prev);
        if (next === prev) {
          return prev;
        }
        stateRef.current = next;
        const inFlight = inFlightCommitRef.current;
        const persisted =
          inFlight &&
          inFlight.identity === activeIdentityRef.current &&
          !next.pendingCommitPlan
            ? { ...next, pendingCommitPlan: inFlight.plan }
            : next;
        setScopedLinkWizardState(scope, targetKey, persisted);
        return next;
      });
    },
    [scope, targetKey],
  );

  // ── 可选对象列表（仅含具备建模读权限的域）与安全续页 ──

  const objectsQuery = useQuery({
    queryKey: buildDefinitionsListQueryKey(
      queryScope,
      {
        mode: changeId ? 'workspace' : 'published',
        changeId,
        domainId: null,
        q: '',
        cursor: null,
        pageSize: 200,
      },
      { domainScope: '__all__' },
    ),
    enabled: open,
    staleTime: 10_000,
    refetchOnWindowFocus: 'always',
    queryFn: ({ signal }) =>
      listDefinitions(requestClient, { change: changeId, pageSize: 200 }, signal),
  });

  // 主动跨组搜索有权建模的对象端点（含未连过且不在首页的其他组对象）
  const searchObjectsQuery = useQuery({
    queryKey: buildDefinitionsListQueryKey(
      queryScope,
      {
        mode: changeId ? 'workspace' : 'published',
        changeId,
        domainId: null,
        q: debouncedObjectSearch,
        cursor: null,
        pageSize: 100,
      },
      { domainScope: '__all__' },
    ),
    enabled: open && debouncedObjectSearch.length > 0,
    staleTime: 10_000,
    refetchOnWindowFocus: 'always',
    queryFn: ({ signal }) =>
      listDefinitions(
        requestClient,
        { change: changeId, q: debouncedObjectSearch, pageSize: 100 },
        signal,
      ),
  });

  // 仅保留当前身份具备 definition.read_model 建模读权限的对象作为可选键端
  const modelingObjectSummaries = useMemo<DefinitionSummary[]>(() => {
    const firstItems = objectsQuery.data?.items ?? [];
    const searchItems = debouncedObjectSearch ? (searchObjectsQuery.data?.items ?? []) : [];
    const merged: DefinitionSummary[] = [];
    const seen = new Set<string>();
    const appendItems = (items: readonly DefinitionSummary[]): void => {
      for (const item of items) {
        if (!seen.has(item.id) && canReadModelingForDomainId(session, item.domainId)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
    };
    if (debouncedObjectSearch) {
      appendItems(searchItems);
    }
    appendItems(firstItems);
    appendItems(extraObjects);
    return merged;
  }, [
    debouncedObjectSearch,
    extraObjects,
    objectsQuery.data?.items,
    searchObjectsQuery.data?.items,
    session,
  ]);

  useEffect(() => {
    objectsMoreAbortRef.current?.abort();
    objectsMoreAbortRef.current = null;
    setLoadingMoreObjects(false);
    setExtraObjects([]);
    setObjectsPageState(INITIAL_EXTRA_PAGE_STATE);
    autoInferredPairKeyRef.current = null;
  }, [changeId]);

  // 区分“尚未翻过页”与“已翻到末页”，避免末页 next=null 回退到首页 next
  const nextObjectsCursor = objectsPageState.fetchedAny
    ? objectsPageState.nextCursor
    : (objectsQuery.data?.next?.trim() || null);

  const loadMoreObjects = useCallback(async () => {
    if (!nextObjectsCursor || loadingMoreObjects) {
      return;
    }
    objectsMoreAbortRef.current?.abort();
    const controller = new AbortController();
    objectsMoreAbortRef.current = controller;
    const expectedIdentity = activeIdentityRef.current;
    const expectedChangeId = changeId;

    setLoadingMoreObjects(true);
    try {
      const page = await listDefinitions(
        requestClient,
        {
          change: expectedChangeId,
          cursor: nextObjectsCursor,
          pageSize: 200,
        },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        activeIdentityRef.current !== expectedIdentity
      ) {
        return;
      }
      setExtraObjects((prev) => [...prev, ...page.items]);
      setObjectsPageState({
        fetchedAny: true,
        nextCursor: page.next?.trim() || null,
      });
    } catch (error: unknown) {
      if (controller.signal.aborted || isAbortOrStaleError(error)) {
        return;
      }
    } finally {
      if (objectsMoreAbortRef.current === controller) {
        objectsMoreAbortRef.current = null;
        if (mountedRef.current) {
          setLoadingMoreObjects(false);
        }
      }
    }
  }, [changeId, loadingMoreObjects, nextObjectsCursor, requestClient]);

  // ── 起点、终点与已选中间对象详情（同时保证未落入首页的已选 ID 仍按真实名称显示） ──

  const fromDetailQuery = useQuery<DefinitionDetailRecord>({
    queryKey: buildDefinitionDetailQueryKey(
      queryScope,
      state.fromObjectId ?? '__none__',
      changeId,
      { domainScope: scope.domainScope },
    ),
    enabled: Boolean(open && state.fromObjectId),
    staleTime: 10_000,
    refetchOnWindowFocus: 'always',
    queryFn: ({ signal }) =>
      getDefinition(requestClient, state.fromObjectId ?? '', { change: changeId, signal }),
  });

  const toDetailQuery = useQuery<DefinitionDetailRecord>({
    queryKey: buildDefinitionDetailQueryKey(
      queryScope,
      state.toObjectId ?? '__none__',
      changeId,
      { domainScope: scope.domainScope },
    ),
    enabled: Boolean(open && state.toObjectId),
    staleTime: 10_000,
    refetchOnWindowFocus: 'always',
    queryFn: ({ signal }) =>
      getDefinition(requestClient, state.toObjectId ?? '', { change: changeId, signal }),
  });

  const attributionCandidatesOpen = attributionPanelOpen && state.step === 'naming';
  const needViaObjectDetail = Boolean(
    open &&
      state.sourceKind === 'via' &&
      state.viaObjectId &&
      (attributionCandidatesOpen ||
        !modelingObjectSummaries.some((o) => o.id === state.viaObjectId)),
  );
  const viaObjectDetailQuery = useQuery<DefinitionDetailRecord>({
    queryKey: buildDefinitionDetailQueryKey(
      queryScope,
      state.viaObjectId ?? '__none__',
      changeId,
      { domainScope: scope.domainScope },
    ),
    enabled: needViaObjectDetail,
    staleTime: 10_000,
    refetchOnWindowFocus: 'always',
    queryFn: ({ signal }) =>
      getDefinition(requestClient, state.viaObjectId ?? '', { change: changeId, signal }),
  });

  const fromDetail: DefinitionDetail | null =
    state.fromObjectId && fromDetailQuery.data?.data.document.stableId === state.fromObjectId
      ? fromDetailQuery.data.data
      : null;
  const toDetail: DefinitionDetail | null =
    state.toObjectId && toDetailQuery.data?.data.document.stableId === state.toObjectId
      ? toDetailQuery.data.data
      : null;
  const viaObjectDetail: DefinitionDetail | null =
    state.viaObjectId && viaObjectDetailQuery.data?.data.document.stableId === state.viaObjectId
      ? viaObjectDetailQuery.data.data
      : null;

  // 若已选对象不在当前已加载页中，按详情或已有链接摘要补齐选项展示，绝不露出裸 ID 或空白
  const objectSummaries = useMemo<DefinitionSummary[]>(() => {
    const result = [...modelingObjectSummaries];
    const seen = new Set(result.map((o) => o.id));

    const appendFromDetail = (detail: DefinitionDetail | null): void => {
      const doc = detail?.document;
      if (!doc?.stableId || seen.has(doc.stableId)) {
        return;
      }
      if (!canReadModelingForDomainId(session, doc.domainId)) {
        return;
      }
      seen.add(doc.stableId);
      result.unshift({
        id: doc.stableId,
        domainId: doc.domainId,
        icon: doc.icon,
        colorHue: doc.colorHue,
        name: doc.name?.trim() || '未命名对象',
        status: doc.status ?? 'trial',
        apiName: doc.apiName?.trim() || undefined,
      });
    };

    appendFromDetail(fromDetail);
    appendFromDetail(toDetail);
    appendFromDetail(viaObjectDetail);

    if (existingDetail) {
      const s = existingDetail.summary;
      if (state.fromObjectId === s.from && !seen.has(s.from)) {
        seen.add(s.from);
        result.unshift({
          id: s.from,
          domainId: s.fromDomainId ?? s.domainId,
          icon: s.fromIcon,
          colorHue: s.fromColorHue,
          name: s.fromName,
          status: s.status,
          apiName: s.fromApiName,
        });
      }
      if (state.toObjectId === s.to && !seen.has(s.to)) {
        seen.add(s.to);
        result.unshift({
          id: s.to,
          domainId: s.toDomainId ?? s.domainId,
          icon: s.toIcon,
          colorHue: s.toColorHue,
          name: s.toName,
          status: s.status,
          apiName: s.toApiName,
        });
      }
    }

    return result;
  }, [
    existingDetail,
    fromDetail,
    modelingObjectSummaries,
    session,
    state.fromObjectId,
    state.toObjectId,
    toDetail,
    viaObjectDetail,
  ]);

  // ── 关联表结构复核 ──

  const reviewJoinTableId =
    open && state.sourceKind === 'joinTable' && state.joinTable && !state.joinTableDetail
      ? state.joinTable.tableId
      : null;

  const joinTableReviewQuery = useQuery({
    queryKey: buildDataTableDetailQueryKey(
      queryScope,
      reviewJoinTableId ?? '__none__',
      domainId || null,
    ),
    enabled: Boolean(reviewJoinTableId),
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      getDataTable(requestClient, reviewJoinTableId ?? '', {
        domain: domainId || null,
        signal,
      }),
  });

  useEffect(() => {
    const rec = joinTableReviewQuery.data;
    if (!open || !rec) {
      return;
    }
    commitState((prev) => {
      if (prev.joinTable?.tableId !== rec.data.table.id || prev.joinTableDetail) {
        return prev;
      }
      return {
        ...prev,
        joinTable: buildJoinTableBinding(rec.data),
        joinTableDetail: rec.data,
      };
    });
  }, [commitState, joinTableReviewQuery.data, open]);

  // ── 经中间对象模式：首批 + 可续页读取中间对象外键路径 ──

  const viaQueryScopeKey = `${instanceIdentity}::${changeId ?? ''}::${state.viaObjectId ?? ''}`;
  const prevViaScopeRef = useRef(viaQueryScopeKey);
  useEffect(() => {
    if (prevViaScopeRef.current === viaQueryScopeKey) {
      return;
    }
    prevViaScopeRef.current = viaQueryScopeKey;
    viaMoreAbortRef.current?.abort();
    viaMoreAbortRef.current = null;
    setExtraViaLinks([]);
    setViaPageState(INITIAL_EXTRA_PAGE_STATE);
    setLoadingMoreViaLinks(false);
  }, [viaQueryScopeKey]);

  const viaLinksQuery = useQuery({
    queryKey: buildObjectLinksQueryKey(
      queryScope,
      {
        objectType: state.viaObjectId ?? '__none__',
        changeId,
        cursor: null,
        pageSize: 200,
      },
      { domainScope: scope.domainScope },
    ),
    enabled: Boolean(open && state.sourceKind === 'via' && state.viaObjectId),
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      listLinks(
        requestClient,
        {
          change: changeId,
          objectType: state.viaObjectId ?? '',
          pageSize: 200,
        },
        signal,
      ),
  });

  const nextViaLinksCursor = viaPageState.fetchedAny
    ? viaPageState.nextCursor
    : (viaLinksQuery.data?.next?.trim() || null);

  const loadMoreViaLinks = useCallback(async () => {
    if (!nextViaLinksCursor || loadingMoreViaLinks || !state.viaObjectId) {
      return;
    }
    viaMoreAbortRef.current?.abort();
    const controller = new AbortController();
    viaMoreAbortRef.current = controller;
    const expectedViaKey = viaQueryScopeKey;
    const targetViaId = state.viaObjectId;

    setLoadingMoreViaLinks(true);
    try {
      const page = await listLinks(
        requestClient,
        {
          change: changeId,
          objectType: targetViaId,
          cursor: nextViaLinksCursor,
          pageSize: 200,
        },
        controller.signal,
      );
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        prevViaScopeRef.current !== expectedViaKey
      ) {
        return;
      }
      setExtraViaLinks((prev) => [...prev, ...page.items]);
      setViaPageState({
        fetchedAny: true,
        nextCursor: page.next?.trim() || null,
      });
    } catch (error: unknown) {
      if (controller.signal.aborted || isAbortOrStaleError(error)) {
        return;
      }
    } finally {
      if (viaMoreAbortRef.current === controller) {
        viaMoreAbortRef.current = null;
        if (mountedRef.current) {
          setLoadingMoreViaLinks(false);
        }
      }
    }
  }, [changeId, loadingMoreViaLinks, nextViaLinksCursor, requestClient, state.viaObjectId, viaQueryScopeKey]);

  const viaFkLinks = useMemo<readonly LinkSummary[]>(() => {
    const first = viaLinksQuery.data?.items ?? [];
    const seen = new Set<string>();
    const combined: LinkSummary[] = [];
    for (const link of [...first, ...extraViaLinks]) {
      if (!seen.has(link.id) && link.sourceKind === 'fk' && link.id !== state.stableId) {
        seen.add(link.id);
        combined.push(link);
      }
    }
    return combined;
  }, [extraViaLinks, state.stableId, viaLinksQuery.data?.items]);

  const fromLinkCandidates = useMemo(
    () =>
      state.fromObjectId && state.viaObjectId
        ? viaFkLinks.filter(
            (link) => link.from === state.fromObjectId && link.to === state.viaObjectId,
          )
        : [],
    [state.fromObjectId, state.viaObjectId, viaFkLinks],
  );

  const toLinkCandidates = useMemo(
    () =>
      state.toObjectId && state.viaObjectId
        ? viaFkLinks.filter(
            (link) => link.from === state.toObjectId && link.to === state.viaObjectId,
          )
        : [],
    [state.toObjectId, state.viaObjectId, viaFkLinks],
  );

  // 只有候选已全部读取且路径唯一才自动选用，保留已选的路径和自关联的方向决定。
  useEffect(() => {
    if (!open || state.sourceKind !== 'via' || !state.viaObjectId || nextViaLinksCursor ||
        viaLinksQuery.isFetching || !viaLinksQuery.isSuccess || state.fromObjectId === state.toObjectId) {
      return;
    }
    const from = fromLinkCandidates.length === 1 ? fromLinkCandidates[0]?.id : null;
    const to = toLinkCandidates.length === 1 ? toLinkCandidates[0]?.id : null;
    if ((!from || state.viaFromLinkId) && (!to || state.viaToLinkId)) return;
    commitState((prev) => {
      if (prev.sourceKind !== 'via' || prev.viaObjectId !== state.viaObjectId ||
          prev.fromObjectId !== state.fromObjectId || prev.toObjectId !== state.toObjectId) {
        return prev;
      }
      return {
        ...prev,
        viaFromLinkId: prev.viaFromLinkId ?? from ?? null,
        viaToLinkId: prev.viaToLinkId ?? to ?? null,
      };
    });
  }, [commitState, fromLinkCandidates, nextViaLinksCursor, open, state.fromObjectId, state.sourceKind,
    state.toObjectId, state.viaFromLinkId, state.viaObjectId, state.viaToLinkId, toLinkCandidates,
    viaLinksQuery.isFetching, viaLinksQuery.isSuccess]);

  const attribution = useLinkAttribution({
    open,
    queryScope,
    domainScope: scope.domainScope,
    changeId,
    cardinality: state.cardinality,
    sourceKind: state.sourceKind,
    viaObjectId: state.viaObjectId,
    viaObjectDetail,
    selectedAttributionId: state.attribution,
    candidatesPanelOpen: attributionCandidatesOpen,
    confirmVisible: state.step === 'confirm',
  });

  // ── 两端摘要与命名建议 ──

  const fromSummary = useMemo(() => {
    if (!state.fromObjectId) {
      return null;
    }
    const fromDoc = fromDetail?.document;
    if (fromDoc?.stableId === state.fromObjectId) {
      return {
        id: state.fromObjectId,
        domainId: fromDoc.domainId,
        icon: fromDoc.icon,
        colorHue: fromDoc.colorHue,
        name: fromDoc.name?.trim() || '未命名对象',
        apiName: fromDoc.apiName?.trim() || undefined,
      };
    }
    const item = objectSummaries.find((o) => o.id === state.fromObjectId);
    return item ?? null;
  }, [fromDetail?.document, objectSummaries, state.fromObjectId]);

  const toSummary = useMemo(() => {
    if (!state.toObjectId) {
      return null;
    }
    const toDoc = toDetail?.document;
    if (toDoc?.stableId === state.toObjectId) {
      return {
        id: state.toObjectId,
        domainId: toDoc.domainId,
        icon: toDoc.icon,
        colorHue: toDoc.colorHue,
        name: toDoc.name?.trim() || '未命名对象',
        apiName: toDoc.apiName?.trim() || undefined,
      };
    }
    const item = objectSummaries.find((o) => o.id === state.toObjectId);
    return item ?? null;
  }, [objectSummaries, state.toObjectId, toDetail?.document]);

  // 高置信度外键方向与候选外键自动推荐：仅当一端主键与对端唯一同名同型非主键精确匹配且无歧义时触发，保留用户手调和链接归属组
  useEffect(() => {
    if (
      !open ||
      mode !== 'create' ||
      state.isPublished ||
      state.sourceKind !== 'fk' ||
      state.fkPropertyId ||
      manualDirectionOrFkRef.current
    ) {
      return;
    }
    if (!state.fromObjectId || !state.toObjectId || state.fromObjectId === state.toObjectId) {
      return;
    }
    if (
      !fromDetail ||
      !toDetail ||
      fromDetail.document.stableId !== state.fromObjectId ||
      toDetail.document.stableId !== state.toObjectId
    ) {
      return;
    }
    const pairKey = [state.fromObjectId, state.toObjectId].sort().join('::');
    if (autoInferredPairKeyRef.current === pairKey) {
      return;
    }
    autoInferredPairKeyRef.current = pairKey;

    const inferred = inferForeignKeyDirectionAndProperty(fromDetail, toDetail);
    if (!inferred) {
      return;
    }

    if (inferred.action === 'swap') {
      commitState((prev) => {
        if (prev.fkPropertyId || prev.sourceKind !== 'fk' || prev.isPublished) {
          return prev;
        }
        const swapped = swapLinkWizardDirection(prev);
        return {
          ...swapped,
          fkPropertyId: inferred.fkPropertyId,
        };
      });
      return;
    }

    commitState((prev) => {
      if (prev.fkPropertyId || prev.sourceKind !== 'fk' || prev.isPublished) {
        return prev;
      }
      return {
        ...prev,
        fkPropertyId: inferred.fkPropertyId,
      };
    });
  }, [
    commitState,
    fromDetail,
    mode,
    open,
    state.fkPropertyId,
    state.fromObjectId,
    state.isPublished,
    state.sourceKind,
    state.toObjectId,
    toDetail,
  ]);

  useEffect(() => {
    if (!open || !fromSummary || !toSummary) {
      return;
    }
    commitState((prev) => applySuggestedLinkNames(prev, fromSummary, toSummary));
  }, [commitState, fromSummary, open, toSummary, state.cardinality]);

  // ── 实时核重与全量校验 ──

  const topNameCheck = useDebouncedNameCheck({
    enabled: open && Boolean(changeId),
    changeId,
    apiName: state.apiName,
    formatError: validateLinkApiNameFormat(state.apiName),
    stableId: state.stableId,
    objectType: null,
    kindLabel: '链接 API 名',
  });

  const fromEndNameCheck = useDebouncedNameCheck({
    enabled: open && Boolean(changeId && state.fromObjectId),
    changeId,
    apiName: state.fromEndApiName,
    formatError: validateLinkEndApiNameFormat(state.fromEndApiName),
    stableId: state.stableId,
    objectType: state.fromObjectId,
    kindLabel: '端 API 名',
  });

  const toEndNameCheck = useDebouncedNameCheck({
    enabled: open && Boolean(changeId && state.toObjectId),
    changeId,
    apiName: state.toEndApiName,
    formatError: validateLinkEndApiNameFormat(state.toEndApiName),
    stableId: state.stableId,
    objectType: state.toObjectId,
    kindLabel: '端 API 名',
  });

  const fkIssue = useMemo(
    () =>
      state.sourceKind === 'fk'
        ? evaluateForeignKeyIssue({
            fromDetail,
            toDetail,
            fkPropertyId: state.fkPropertyId,
          })
        : null,
    [fromDetail, state.fkPropertyId, state.sourceKind, toDetail],
  );

  const fkAdvisory = useMemo(
    () =>
      state.sourceKind === 'fk'
        ? evaluateForeignKeyAdvisory({
            toDetail,
            fkPropertyId: state.fkPropertyId,
            cardinality: state.cardinality,
          })
        : null,
    [state.cardinality, state.fkPropertyId, state.sourceKind, toDetail],
  );

  const joinTableIssues = useMemo(
    () =>
      state.sourceKind === 'joinTable'
        ? evaluateJoinTableIssues({
            fromDetail,
            toDetail,
            joinTableDetail: state.joinTableDetail,
            fromColumn: state.joinFromColumn,
            toColumn: state.joinToColumn,
          })
        : [],
    [
      fromDetail,
      state.joinFromColumn,
      state.joinTableDetail,
      state.joinToColumn,
      state.sourceKind,
      toDetail,
    ],
  );

  const blockingIssues = useMemo<readonly LinkBlockingIssue[]>(
    () =>
      validateLinkWizard({
        state,
        fromDetail,
        toDetail,
        fromLinkCandidates,
        toLinkCandidates,
        topNameStatus:
          topNameCheck.status === 'available' ||
          topNameCheck.status === 'invalid' ||
          topNameCheck.status === 'taken' ||
          topNameCheck.status === 'otherDraft'
            ? topNameCheck.status
            : null,
        fromEndNameStatus:
          fromEndNameCheck.status === 'available' ||
          fromEndNameCheck.status === 'invalid' ||
          fromEndNameCheck.status === 'taken' ||
          fromEndNameCheck.status === 'otherDraft'
            ? fromEndNameCheck.status
            : null,
        toEndNameStatus:
          toEndNameCheck.status === 'available' ||
          toEndNameCheck.status === 'invalid' ||
          toEndNameCheck.status === 'taken' ||
          toEndNameCheck.status === 'otherDraft'
            ? toEndNameCheck.status
            : null,
      }),
    [
      fromDetail,
      fromEndNameCheck.status,
      fromLinkCandidates,
      state,
      toDetail,
      toEndNameCheck.status,
      toLinkCandidates,
      topNameCheck.status,
    ],
  );

  const blockingIssuesRef = useRef(blockingIssues);
  blockingIssuesRef.current = blockingIssues;
  const getBlockingIssues = useCallback(() => blockingIssuesRef.current, []);

  // ── 独立内容键抽样 Hook（命名输入或切步骤不触发重查） ──

  const isKeySelectionValidForSampling = useMemo(() => {
    if (!open || !state.fromObjectId || !state.toObjectId) {
      return false;
    }
    if (state.sourceKind === 'fk') {
      return Boolean(state.fkPropertyId && fromDetail && toDetail && !fkIssue);
    }
    if (state.sourceKind === 'joinTable') {
      return Boolean(
        state.joinTable &&
          state.joinFromColumn &&
          state.joinToColumn &&
          fromDetail &&
          toDetail &&
          state.joinTableDetail &&
          joinTableIssues.length === 0,
      );
    }
    return Boolean(
      state.viaObjectId &&
        state.viaFromLinkId &&
        state.viaToLinkId &&
        state.viaFromLinkId !== state.viaToLinkId &&
        (fromLinkCandidates.length === 0 ||
          fromLinkCandidates.some((l) => l.id === state.viaFromLinkId)) &&
        (toLinkCandidates.length === 0 ||
          toLinkCandidates.some((l) => l.id === state.viaToLinkId)),
    );
  }, [
    fkIssue,
    fromDetail,
    fromLinkCandidates,
    joinTableIssues.length,
    open,
    state.fkPropertyId,
    state.fromObjectId,
    state.joinFromColumn,
    state.joinTable,
    state.joinTableDetail,
    state.joinToColumn,
    state.sourceKind,
    state.toObjectId,
    state.viaFromLinkId,
    state.viaObjectId,
    state.viaToLinkId,
    toDetail,
    toLinkCandidates,
  ]);

  const sampling = useLinkSampling({
    open,
    scopeKey,
    changeId,
    changeRevision,
    domainId: state.domainId,
    stableId: state.stableId,
    fromObjectId: state.fromObjectId,
    toObjectId: state.toObjectId,
    cardinality: state.cardinality,
    sourceKind: state.sourceKind,
    fkPropertyId: state.fkPropertyId,
    joinTable: state.joinTable,
    joinFromColumn: state.joinFromColumn,
    joinToColumn: state.joinToColumn,
    viaObjectId: state.viaObjectId,
    viaFromLinkId: state.viaFromLinkId,
    viaToLinkId: state.viaToLinkId,
    isSelectionValid: isKeySelectionValidForSampling,
  });

  // ── 独立提交与冲突恢复 Hook ──

  const clearStaleBaseline = useCallback(() => {
    setStaleBaseline(false);
  }, []);

  const commit = useLinkCommit({
    scope,
    queryScope,
    domainId,
    targetKey,
    changeId,
    writableChange,
    ensureDraft: objectDraft.canStart ? objectDraft.ensureDraft : null,
    stateRef,
    activeIdentityRef,
    mountedRef,
    inFlightCommitRef,
    staleBaseline,
    getBlockingIssues,
    replaceState,
    commitState,
    onCommitted,
    onClearStaleBaseline: clearStaleBaseline,
  });

  // ── 打开向导或切换作用域/目标时重置并取消旧翻页请求 ──

  const resetCommitUi = commit.resetCommitUi;
  const resetSample = sampling.resetSample;

  useEffect(() => {
    const identityChanged = prevIdentityRef.current !== instanceIdentity;
    const justOpened = open && !prevOpenRef.current;
    prevIdentityRef.current = instanceIdentity;
    prevOpenRef.current = open;

    if (identityChanged || !open) {
      objectsMoreAbortRef.current?.abort();
      objectsMoreAbortRef.current = null;
      viaMoreAbortRef.current?.abort();
      viaMoreAbortRef.current = null;
      setAttributionPanelOpen(false);
    }
    if (identityChanged) {
      inFlightCommitRef.current = null;
    }
    if (!open || (!identityChanged && !justOpened)) {
      return;
    }

    const resolved = resolveInitial();
    replaceState(resolved.state);
    setStaleBaseline(resolved.staleBaseline);
    setScopedLinkWizardState(scope, targetKey, resolved.state);
    resetCommitUi(resolved.state.pendingCommitError);
    setExtraObjects([]);
    setObjectsPageState(INITIAL_EXTRA_PAGE_STATE);
    setLoadingMoreObjects(false);
    setObjectSearch('');
    setDebouncedObjectSearch('');
    autoInferredPairKeyRef.current = null;
    manualDirectionOrFkRef.current = false;
    setExtraViaLinks([]);
    setViaPageState(INITIAL_EXTRA_PAGE_STATE);
    setLoadingMoreViaLinks(false);
    resetSample();
  }, [
    instanceIdentity,
    open,
    replaceState,
    resetCommitUi,
    resetSample,
    resolveInitial,
    scope,
    targetKey,
  ]);

  const resetToLatestBaseline = useCallback(() => {
    if (!existingDetail) {
      return;
    }
    const fresh = createInitialLinkWizardState({
      mode: 'edit',
      domainId,
      initialEditStep,
      existingDetail,
      existingEtag,
    });
    replaceState(fresh);
    setStaleBaseline(false);
    setScopedLinkWizardState(scope, targetKey, fresh);
    resetCommitUi(null);
  }, [domainId, existingDetail, existingEtag, initialEditStep, replaceState, resetCommitUi, scope, targetKey]);

  // ── 交互变更函数 ──

  const setStep = useCallback(
    (step: LinkWizardStepId) => {
      commitState((prev) => ({ ...prev, step }));
    },
    [commitState],
  );

  const setSourceKind = useCallback(
    (nextKind: LinkSourceKind) => {
      commitState((prev) => {
        if (prev.sourceKind === nextKind) {
          return prev;
        }
        const allowed = getAllowedCardinalities(nextKind);
        const nextCardinality = prev.isPublished
          ? prev.cardinality
          : allowed.includes(prev.cardinality)
            ? prev.cardinality
            : getDefaultCardinalityForSource(nextKind);
        // 切换关系来源种类时清空原分摊规则绑定，避免跨来源残留不兼容引用，保留名称等不相关输入
        return {
          ...prev,
          sourceKind: nextKind,
          cardinality: nextCardinality,
          attribution: null,
        };
      });
    },
    [commitState],
  );

  const setCardinality = useCallback(
    (nextCardinality: LinkCardinality) => {
      commitState((prev) => {
        if (prev.isPublished || prev.cardinality === nextCardinality) {
          return prev;
        }
        return {
          ...prev,
          cardinality: nextCardinality,
          attribution: nextCardinality === 'manyToMany' ? prev.attribution : null,
        };
      });
    },
    [commitState],
  );

  const setFromObjectId = useCallback(
    (nextId: string | null) => {
      manualDirectionOrFkRef.current = false;
      commitState((prev) => {
        if (prev.isPublished || prev.fromObjectId === nextId) {
          return prev;
        }
        return {
          ...prev,
          fromObjectId: nextId,
          viaFromLinkId: null,
        };
      });
    },
    [commitState],
  );

  const setToObjectId = useCallback(
    (nextId: string | null) => {
      manualDirectionOrFkRef.current = false;
      commitState((prev) => {
        if (prev.isPublished || prev.toObjectId === nextId) {
          return prev;
        }
        return {
          ...prev,
          toObjectId: nextId,
          fkPropertyId: null,
          viaToLinkId: null,
        };
      });
    },
    [commitState],
  );

  const swapDirection = useCallback(() => {
    manualDirectionOrFkRef.current = true;
    commitState((prev) => swapLinkWizardDirection(prev));
  }, [commitState]);

  const setFkPropertyId = useCallback(
    (propertyId: string | null) => {
      manualDirectionOrFkRef.current = true;
      commitState((prev) => ({ ...prev, fkPropertyId: propertyId }));
    },
    [commitState],
  );

  const selectJoinTable = useCallback(
    (payload: TableSelectionPayload) => {
      commitState((prev) => ({
        ...prev,
        joinTable: buildJoinTableBinding(payload.detail),
        joinTableDetail: payload.detail,
        joinFromColumn: null,
        joinToColumn: null,
      }));
    },
    [commitState],
  );

  const setJoinColumn = useCallback(
    (side: 'from' | 'to', col: SourceColumn | null) => {
      commitState((prev) => {
        if (!prev.joinTable) {
          return prev;
        }
        const binding = col ? buildJoinColumnBinding(prev.joinTable.tableId, col) : null;
        return side === 'from'
          ? { ...prev, joinFromColumn: binding }
          : { ...prev, joinToColumn: binding };
      });
    },
    [commitState],
  );

  const setViaObjectId = useCallback(
    (nextId: string | null) => {
      commitState((prev) => {
        if (prev.viaObjectId === nextId) {
          return prev;
        }
        // 更换中间对象时清空路径与旧分摊规则绑定，避免原属性依据残留
        return {
          ...prev,
          viaObjectId: nextId,
          viaFromLinkId: null,
          viaToLinkId: null,
          attribution: null,
        };
      });
    },
    [commitState],
  );

  const setAttribution = useCallback(
    (ruleId: string | null) => {
      const normalized = ruleId?.trim() || null;
      commitState((prev) => {
        if (prev.attribution === normalized) {
          return prev;
        }
        return {
          ...prev,
          attribution: normalized,
        };
      });
    },
    [commitState],
  );

  const setViaLink = useCallback(
    (side: 'from' | 'to', linkId: string | null) => {
      commitState((prev) =>
        side === 'from' ? { ...prev, viaFromLinkId: linkId } : { ...prev, viaToLinkId: linkId },
      );
    },
    [commitState],
  );

  const updateNaming = useCallback(
    (
      patch: Partial<{
        name: string;
        apiName: string;
        description: string;
        aliases: readonly string[];
        visibility: LinkWizardState['visibility'];
        labels: LinkWizardState['labels'];
        fromEndName: string;
        fromEndApiName: string;
        fromEndSentence: string;
        toEndName: string;
        toEndApiName: string;
        toEndSentence: string;
      }>,
    ) => {
      commitState((prev) => {
        const isActiveStatus = prev.status === 'active';
        const nextNamePatch =
          patch.name !== undefined
            ? {
                name: patch.name,
                userEditedName: true,
                ...(patch.apiName === undefined && !prev.userEditedApiName && !isActiveStatus
                  ? {
                      apiName: patch.name.trim()
                        ? suggestApiName(patch.name, { style: 'pascal', fallbackPrefix: 'Link' })
                        : '',
                    }
                  : {}),
              }
            : {};
        const nextFromEndPatch =
          patch.fromEndName !== undefined
            ? {
                fromEndName: patch.fromEndName,
                userEditedFromEndName: true,
                ...(patch.fromEndApiName === undefined &&
                !prev.userEditedFromEndApiName &&
                !isActiveStatus
                  ? {
                      fromEndApiName: patch.fromEndName.trim()
                        ? suggestApiName(patch.fromEndName, {
                            style: 'camel',
                            fallbackPrefix: 'link',
                          })
                        : '',
                    }
                  : {}),
              }
            : {};
        const nextToEndPatch =
          patch.toEndName !== undefined
            ? {
                toEndName: patch.toEndName,
                userEditedToEndName: true,
                ...(patch.toEndApiName === undefined &&
                !prev.userEditedToEndApiName &&
                !isActiveStatus
                  ? {
                      toEndApiName: patch.toEndName.trim()
                        ? suggestApiName(patch.toEndName, {
                            style: 'camel',
                            fallbackPrefix: 'link',
                          })
                        : '',
                    }
                  : {}),
              }
            : {};
        return {
          ...prev,
          ...nextNamePatch,
          ...(patch.apiName !== undefined
            ? { apiName: patch.apiName, userEditedApiName: patch.apiName.trim().length > 0 }
            : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.aliases !== undefined ? { aliases: patch.aliases } : {}),
          ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
          ...('labels' in patch ? { labels: patch.labels } : {}),
          ...nextFromEndPatch,
          ...(patch.fromEndApiName !== undefined
            ? {
                fromEndApiName: patch.fromEndApiName,
                userEditedFromEndApiName: patch.fromEndApiName.trim().length > 0,
              }
            : {}),
          ...(patch.fromEndSentence !== undefined
            ? { fromEndSentence: patch.fromEndSentence, userEditedFromEndSentence: true }
            : {}),
          ...nextToEndPatch,
          ...(patch.toEndApiName !== undefined
            ? {
                toEndApiName: patch.toEndApiName,
                userEditedToEndApiName: patch.toEndApiName.trim().length > 0,
              }
            : {}),
          ...(patch.toEndSentence !== undefined
            ? { toEndSentence: patch.toEndSentence, userEditedToEndSentence: true }
            : {}),
        };
      });
    },
    [commitState],
  );

  const handleClose = useCallback(() => {
    if (commit.submitting) {
      return;
    }
    if (!stateRef.current.pendingCommitPlan) {
      setScopedLinkWizardState(scope, targetKey, null);
    }
    onClose();
  }, [commit.submitting, onClose, scope, targetKey]);

  return {
    state,
    objectDraft,
    staleBaseline,
    resetToLatestBaseline,
    objectSummaries,
    objectSearch,
    setObjectSearch,
    objectSearchLoading: objectSearch.trim() !== debouncedObjectSearch ||
      (Boolean(debouncedObjectSearch) && searchObjectsQuery.isFetching),
    objectsLoading: objectsQuery.isPending,
    objectsError:
      objectsQuery.isError && !isAbortOrStaleError(objectsQuery.error)
        ? extractProblem(objectsQuery.error, '读取对象类型列表失败')
        : null,
    retryObjects: () => void objectsQuery.refetch(),
    hasMoreObjects: Boolean(nextObjectsCursor),
    loadingMoreObjects,
    loadMoreObjects,
    fromSummary,
    toSummary,
    fromDetail,
    toDetail,
    viaObjectDetail,
    fromDetailLoading: Boolean(state.fromObjectId && fromDetailQuery.isPending),
    toDetailLoading: Boolean(state.toObjectId && toDetailQuery.isPending),
    viaObjectDetailLoading: Boolean(needViaObjectDetail && viaObjectDetailQuery.isPending),
    viaObjectDetailError:
      needViaObjectDetail &&
      viaObjectDetailQuery.isError &&
      !isAbortOrStaleError(viaObjectDetailQuery.error)
        ? extractProblem(viaObjectDetailQuery.error, '读取中间对象属性失败')
        : null,
    retryViaObjectDetail: () => void viaObjectDetailQuery.refetch(),
    attribution,
    setAttribution,
    setAttributionPanelOpen,
    joinTableReviewLoading: Boolean(reviewJoinTableId && joinTableReviewQuery.isPending),
    viaLinksLoading: Boolean(
      state.sourceKind === 'via' && state.viaObjectId && viaLinksQuery.isPending,
    ),
    viaLinksError:
      viaLinksQuery.isError && !isAbortOrStaleError(viaLinksQuery.error)
        ? extractProblem(viaLinksQuery.error, '读取外键路径失败')
        : null,
    retryViaLinks: () => void viaLinksQuery.refetch(),
    hasMoreViaLinks: Boolean(nextViaLinksCursor),
    loadingMoreViaLinks,
    loadMoreViaLinks,
    fromLinkCandidates,
    toLinkCandidates,
    fkIssue,
    fkAdvisory,
    joinTableIssues,
    topNameCheck,
    fromEndNameCheck,
    toEndNameCheck,
    blockingIssues,
    canPrepareSample: !changeId && objectDraft.canStart && isKeySelectionValidForSampling,
    canSample: sampling.canSample,
    sampleState: sampling.sampleState,
    retrySample: sampling.retrySample,
    submitting: commit.submitting,
    commitError: commit.commitError,
    followUpNotice: commit.followUpNotice,
    canRetryCommit: Boolean(state.pendingCommitPlan),
    conflict: commit.conflict,
    reloadLatestOnConflict: commit.reloadLatestOnConflict,
    acceptLatestOnConflict: commit.acceptLatestOnConflict,
    rebaseAndKeepLocalOnConflict: commit.rebaseAndKeepLocalOnConflict,
    setStep,
    setSourceKind,
    setCardinality,
    setFromObjectId,
    setToObjectId,
    swapDirection,
    setFkPropertyId,
    selectJoinTable,
    setJoinColumn,
    setViaObjectId,
    setViaLink,
    updateNaming,
    submitOrRetry: commit.submitOrRetry,
    handleClose,
  };
}
