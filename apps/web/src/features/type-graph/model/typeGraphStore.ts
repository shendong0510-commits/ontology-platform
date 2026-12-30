// 类型图内存级作用域存储：按成员、授权代次、工作台域、发布号、改动单与标签键严格隔离视图偏好、视口、搜索词与未保存布局改动，绝不写持久化存储。
import type { ParsedProblem } from '../../../shared/api/requests';
import type { TypeGraphViewMode } from './graphModel';
import type { LayoutPoint, LayoutSavePlan } from './layoutSaveModel';

export interface TypeGraphScopeDescriptor {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly domainScope: string | null;
  readonly release: number | null;
  readonly changeSetId: string | null;
}

export interface GraphViewportState {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
  /** true 表示用户手动平移或缩放过画布；false/undefined 表示由自动适应产生。 */
  readonly userAdjusted?: boolean;
}

export interface ScopedTypeGraphState {
  readonly viewMode: TypeGraphViewMode;
  /** 用户显式选择了“全部”后不再对大图执行首次自动折叠。 */
  readonly explicitAll: boolean;
  /** 单业务组下是否展示公共分组对象，默认开启。 */
  readonly showPublicGroup: boolean;
  /** 单组或公共分组下是否主动展开已授权跨组直连邻居，默认关闭。 */
  readonly showCrossGroup: boolean;
  /** 用户逐个引入的外组端点，不等同于打开所有直连邻居。 */
  readonly referenceIds: readonly string[];
  /** null 表示尚未手动选择总图层级。 */
  readonly collapsedDomainIds: readonly string[] | null;
  /** 当前分组的定位搜索输入，切组往返后独立恢复。 */
  readonly searchText: string;
  /** 当前分组最近一次有效画布平移与缩放位置，切组往返后独立恢复。 */
  readonly viewport: GraphViewportState | null;
  /** 全部分组视图仅保存在当前会话内存中的节点坐标，不写入后端，也不影响任何单组布局。 */
  readonly sessionPositions: ReadonlyMap<string, LayoutPoint> | null;
}

export interface ScopedLayoutDraftState {
  readonly dirtyMoves: ReadonlyMap<string, LayoutPoint>;
  /** 首次开始拖动时的服务端位置基线，重返页面或未确认冲突时绝不静默替换。 */
  readonly baseServerMap: ReadonlyMap<string, LayoutPoint>;
  /** 首次开始拖动时的服务端布局修订号（初次未存布局为 undefined）。 */
  readonly baseRevision: number | undefined;
  /** 首次开始拖动时的条件写入版本标签（初次未存布局为 null，保存时带 If-None-Match: *）。 */
  readonly baseEtag: string | null;
  readonly pendingPlan: LayoutSavePlan | null;
  readonly pendingError: ParsedProblem | null;
}

interface ScopedRecord {
  readonly memberId: string;
  readonly authzGeneration: number;
  state: ScopedTypeGraphState;
}

interface ScopedLayoutDraftRecord {
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly scopeKey: string;
  draft: ScopedLayoutDraftState;
}

const DEFAULT_STATE: ScopedTypeGraphState = {
  viewMode: { kind: 'all' },
  explicitAll: false,
  showPublicGroup: true,
  showCrossGroup: false,
  referenceIds: [],
  collapsedDomainIds: null,
  searchText: '',
  viewport: null,
  sessionPositions: null,
};

const recordsByScope = new Map<string, ScopedRecord>();
const layoutDraftsByKey = new Map<string, ScopedLayoutDraftRecord>();

/** 构造类型图完整作用域键，严格隔离不同身份、授权代次、域、发布与改动单。 */
export function buildTypeGraphScopeKey(scope: TypeGraphScopeDescriptor): string {
  return [
    scope.memberId,
    String(scope.authzGeneration),
    scope.domainScope ?? '__none__',
    scope.release === null ? '__none__' : String(scope.release),
    scope.changeSetId ?? '__published__',
  ].join('|');
}

function buildLayoutDraftKey(
  scope: TypeGraphScopeDescriptor,
  domainId: string,
  labelKey: string,
): string {
  return `${buildTypeGraphScopeKey(scope)}::layout::${domainId}::${labelKey}`;
}

/** 身份或授权代次变化时立即清除其他身份/旧代次的全部内存状态与未保存布局。 */
export function pruneOtherTypeGraphAuthScopes(
  memberId: string,
  authzGeneration: number,
): void {
  for (const [key, record] of recordsByScope.entries()) {
    if (record.memberId !== memberId || record.authzGeneration !== authzGeneration) {
      recordsByScope.delete(key);
    }
  }
  for (const [key, record] of layoutDraftsByKey.entries()) {
    if (record.memberId !== memberId || record.authzGeneration !== authzGeneration) {
      layoutDraftsByKey.delete(key);
    }
  }
}

/** 读取当前作用域保存的视图模式、公共/跨组显隐偏好、搜索词与画布视口。 */
export function getScopedTypeGraphState(scope: TypeGraphScopeDescriptor): ScopedTypeGraphState {
  const existing = recordsByScope.get(buildTypeGraphScopeKey(scope));
  return existing ? existing.state : { ...DEFAULT_STATE };
}

/** 更新当前作用域的内存视图状态。 */
export function setScopedTypeGraphState(
  scope: TypeGraphScopeDescriptor,
  patch: Partial<ScopedTypeGraphState>,
): ScopedTypeGraphState {
  const key = buildTypeGraphScopeKey(scope);
  const existing = recordsByScope.get(key);
  const mergedSessionPositions =
    patch.sessionPositions !== undefined
      ? patch.sessionPositions
        ? new Map(patch.sessionPositions)
        : null
      : (existing?.state.sessionPositions ?? null);
  const nextState: ScopedTypeGraphState = {
    ...(existing ? existing.state : DEFAULT_STATE),
    ...patch,
    sessionPositions: mergedSessionPositions,
  };
  recordsByScope.set(key, {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    state: nextState,
  });
  return nextState;
}

/** 读取同作用域及 (domainId, labelKey) 下暂存的本地移动与待确认保存计划。 */
export function getScopedLayoutDraft(
  scope: TypeGraphScopeDescriptor,
  domainId: string,
  labelKey: string,
): ScopedLayoutDraftState | null {
  const record = layoutDraftsByKey.get(buildLayoutDraftKey(scope, domainId, labelKey));
  if (!record) {
    return null;
  }
  return {
    dirtyMoves: new Map(record.draft.dirtyMoves),
    baseServerMap: new Map(record.draft.baseServerMap),
    baseRevision: record.draft.baseRevision,
    baseEtag: record.draft.baseEtag,
    pendingPlan: record.draft.pendingPlan,
    pendingError: record.draft.pendingError,
  };
}

/** 写入或清理同作用域及 (domainId, labelKey) 下的本地未保存布局。 */
export function setScopedLayoutDraft(
  scope: TypeGraphScopeDescriptor,
  domainId: string,
  labelKey: string,
  draft: ScopedLayoutDraftState | null,
): void {
  const key = buildLayoutDraftKey(scope, domainId, labelKey);
  if (!draft || (draft.dirtyMoves.size === 0 && !draft.pendingPlan)) {
    layoutDraftsByKey.delete(key);
    return;
  }
  layoutDraftsByKey.set(key, {
    memberId: scope.memberId,
    authzGeneration: scope.authzGeneration,
    scopeKey: buildTypeGraphScopeKey(scope),
    draft: {
      dirtyMoves: new Map(draft.dirtyMoves),
      baseServerMap: new Map(draft.baseServerMap),
      baseRevision: draft.baseRevision,
      baseEtag: draft.baseEtag,
      pendingPlan: draft.pendingPlan,
      pendingError: draft.pendingError,
    },
  });
}

/** 撤权或退出编辑态时清理当前作用域全部暂存布局。 */
export function clearScopedLayoutDrafts(scope: TypeGraphScopeDescriptor): void {
  const targetScopeKey = buildTypeGraphScopeKey(scope);
  for (const [key, record] of layoutDraftsByKey.entries()) {
    if (record.scopeKey === targetScopeKey) {
      layoutDraftsByKey.delete(key);
    }
  }
}
