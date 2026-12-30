// 对象草稿串行保存事务纯函数：构造条件写计划、按提交行键顺序合入回执、保留更新输入并处理 412 与未知网络重试。
import type {
  DefinitionDetail,
  ObjectDraft,
  ObjectDraftReceipt,
  SaveObjectDraftPrecondition,
} from '../../../shared/api/definitions';
import { ApiProblemError, createIdempotencyKey, type ParsedProblem } from '../../../shared/api/requests';
import {
  anchorDraftFindings,
  type AnchoredFinding,
  type EditableObjectDraft,
  type EditableProperty,
  filterActiveFindings,
  serializeObjectDraft,
} from './draftModel';

export type ObjectSaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'conflict' | 'error';

export type ObjectSavePlanKind = 'create' | 'save';

export interface ObjectSavePlan {
  readonly kind: ObjectSavePlanKind;
  readonly changeId: string;
  /** 新建时为 null，更新已有对象时为对象稳定 ID。 */
  readonly stableId: string | null;
  readonly precondition: SaveObjectDraftPrecondition | null;
  readonly idempotencyKey: string;
  readonly payload: ObjectDraft;
  /** 本次提交的 properties[] 与前端稳定行键的顺序映射，供回执回填稳定 ID。 */
  readonly propertyRowKeys: readonly string[];
  /** 本次提交拍摄的本地草稿快照，用于准确锚定后端 findings 的原行与原值。 */
  readonly snapshotDraft: EditableObjectDraft;
  readonly sentLocalVersion: number;
  readonly hadDeferredRefs: boolean;
}

export interface ReconcileReceiptResult {
  readonly nextDraft: EditableObjectDraft;
  readonly activeFindings: AnchoredFinding[];
  readonly confirmedLatest: boolean;
  readonly needsFollowUpSave: boolean;
  readonly nextConfirmedVersion: number;
}

export interface BuildSavePlanOptions {
  /** 是否用 ObjectDraft.propertyRefs 按属性下标引用尚未分配 stableId 的主键/标题/范围属性。 */
  readonly usePropertyRefs?: boolean;
}

/** 构造单次保存请求计划：新建用 POST，已发布首次改用 If-None-Match:*，本单已有草稿用 If-Match。 */
export function buildSavePlan(
  draft: EditableObjectDraft,
  changeId: string,
  localVersion: number,
  idempotencyKey?: string,
  options?: BuildSavePlanOptions,
): ObjectSavePlan {
  const isNew = draft.stableId === null;
  const serialized = serializeObjectDraft(draft, {
    includeObjectStableId: !isNew,
    usePropertyRefs: options?.usePropertyRefs,
  });
  const key = idempotencyKey ?? createIdempotencyKey();

  if (isNew) {
    return {
      kind: 'create',
      changeId,
      stableId: null,
      precondition: null,
      idempotencyKey: key,
      payload: serialized.document,
      propertyRowKeys: serialized.propertyRowKeys,
      snapshotDraft: draft,
      sentLocalVersion: localVersion,
      hadDeferredRefs: serialized.hadDeferredRefs,
    };
  }

  const precondition: SaveObjectDraftPrecondition = draft.itemEtag
    ? { kind: 'existing-draft', etag: draft.itemEtag }
    : { kind: 'first-draft' };

  return {
    kind: 'save',
    changeId,
    stableId: draft.stableId,
    precondition,
    idempotencyKey: key,
    payload: serialized.document,
    propertyRowKeys: serialized.propertyRowKeys,
    snapshotDraft: draft,
    sentLocalVersion: localVersion,
    hadDeferredRefs: serialized.hadDeferredRefs,
  };
}

/**
 * 将服务端保存回执安全合入当前最新本地草稿：
 * - 仅合入对象 stableId、单项修订/ETag 与按提交行键顺序映射的新属性 stableId/status
 * - 绝不覆盖用户在请求在途期间改名、换序、删除或新增的字段与属性
 * - 将后端 findings 锚定到提交时快照，再按当前原行与原值过滤过时问题
 * - 只有本次提交覆盖了最新 localVersion 且不存在待续存延迟引用时，才允许标记为已保存
 */
export function reconcileReceiptIntoDraft(params: {
  currentDraft: EditableObjectDraft;
  currentLocalVersion: number;
  previousConfirmedVersion: number;
  plan: ObjectSavePlan;
  receipt: ObjectDraftReceipt;
  itemEtag: string;
}): ReconcileReceiptResult {
  const {
    currentDraft,
    currentLocalVersion,
    previousConfirmedVersion,
    plan,
    receipt,
    itemEtag,
  } = params;

  // 按本次发送快照的行键顺序一一映射服务端分配的新属性 stableId 与状态
  const assignedPropByRowKey = new Map<string, { stableId: string; status: EditableProperty['status'] }>();
  const savedProps = receipt.document.properties ?? [];
  for (let i = 0; i < plan.propertyRowKeys.length; i += 1) {
    const rowKey = plan.propertyRowKeys[i];
    const savedProp = savedProps[i];
    if (rowKey && savedProp?.stableId) {
      assignedPropByRowKey.set(rowKey, {
        stableId: savedProp.stableId,
        status: savedProp.status,
      });
    }
  }

  let newlyBoundStableId = false;
  const nextProperties: EditableProperty[] = currentDraft.properties.map((prop) => {
    const assigned = assignedPropByRowKey.get(prop.rowKey);
    if (!assigned) {
      return prop;
    }
    if (!prop.stableId && assigned.stableId) {
      newlyBoundStableId = true;
    }
    return {
      ...prop,
      stableId: prop.stableId ?? assigned.stableId,
      status: prop.status ?? assigned.status,
    };
  });

  const nextDraft: EditableObjectDraft = {
    ...currentDraft,
    // 保持 editorKey 永久不变，仅补齐服务端分配的对象稳定 ID、单项修订与强 ETag
    stableId: currentDraft.stableId ?? receipt.id,
    // 撤回回执的修订号属于改动单。再次编辑时应以首次写入条件创建本项草稿。
    itemRevision: receipt.withdrawn ? null : receipt.revision,
    itemEtag: receipt.withdrawn ? null : itemEtag,
    status: currentDraft.status || receipt.document.status,
    properties: nextProperties,
  };

  // 先基于发送快照锚定问题，再按当前最新草稿过滤掉已被删除或修改字段的过时问题
  const anchored = anchorDraftFindings(
    receipt.findings,
    plan.snapshotDraft,
    plan.propertyRowKeys,
    receipt.document.properties,
  );
  const activeFindings = filterActiveFindings(anchored, nextDraft);

  // 仅当本次提交因新属性尚无 ID 而延迟了引用，且本次回执确实补齐了新属性 ID 时，才自动续存一次以落库主键/标题/范围属性
  const hasUnpersistedDeferredRef = plan.hadDeferredRefs && newlyBoundStableId;

  const confirmedLatest =
    currentLocalVersion === plan.sentLocalVersion && !hasUnpersistedDeferredRef;
  const needsFollowUpSave =
    currentLocalVersion > plan.sentLocalVersion || hasUnpersistedDeferredRef;

  const nextConfirmedVersion = hasUnpersistedDeferredRef
    ? previousConfirmedVersion
    : Math.max(previousConfirmedVersion, plan.sentLocalVersion);

  return {
    nextDraft,
    activeFindings,
    confirmedLatest,
    needsFollowUpSave,
    nextConfirmedVersion,
  };
}

/**
 * 在 HTTP 412 冲突后用户明确选择“保留我的修改并覆盖保存”时：
 * 将最新单项修订号与 ETag 合入本地草稿，同时保留全部本地编辑字段，以便携带最新 If-Match 显式覆盖保存。
 */
export function rebaseDraftForConflictOverwrite(
  localDraft: EditableObjectDraft,
  latestServerDetail: DefinitionDetail,
  latestServerEtag: string | null,
): EditableObjectDraft {
  return {
    ...localDraft,
    stableId: localDraft.stableId ?? latestServerDetail.document.stableId ?? null,
    itemRevision:
      typeof latestServerDetail.revision === 'number'
        ? latestServerDetail.revision
        : localDraft.itemRevision,
    itemEtag: latestServerEtag,
    inOtherDraft: Boolean(latestServerDetail.inOtherDraft),
  };
}

/**
 * 判断写请求失败是否属于“服务端执行结果不明”的网络/超时/网关/限流故障：
 * 此类错误必须保留原请求快照与原幂等键，供同键重试核实，禁止换键盲重发。
 */
export function isUncertainSaveFailure(error: unknown): boolean {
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

/** 从未知异常中提取适合界面展示的结构化错误。 */
export function extractSaveProblem(error: unknown, fallbackMessage: string): ParsedProblem {
  if (error instanceof ApiProblemError) {
    return error.problem;
  }
  return {
    status: 0,
    code: 'unknown_error',
    title: fallbackMessage,
    detail: error instanceof Error && error.message ? error.message : fallbackMessage,
    requestId: null,
    retryable: false,
    fieldErrors: [],
  };
}
