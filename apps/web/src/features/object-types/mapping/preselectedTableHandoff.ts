// 数据资产跨页建对象交接纯逻辑：解析一次性导航状态、防重复消费，并复用统一未占用判据重取核对表元数据。
import { listDataStatus } from '../../../shared/api/dataStatus';
import {
  type DataTableDetailRecord,
  getDataTable,
  listDataMappings,
} from '../../../shared/api/dataTables';
import {
  ApiProblemError,
  isAbortOrStaleError,
  parseProblem,
  type RequestClient,
} from '../../../shared/api/requests';
import { evaluateTableUnusedEligibility } from '../../../shared/data-assets';

export interface PreselectedTableHandoffPayload {
  readonly token: string;
  readonly tableId: string;
  readonly expectedRevision: number;
  readonly memberId: string;
  readonly authzGeneration: number;
  readonly release: number | null;
  readonly returnTo: string;
}

export interface ActiveTableHandoff {
  readonly payload: PreselectedTableHandoffPayload;
  readonly arrivalChangeSetId: string | null;
}

export type PreselectedTableVerificationResult =
  | {
      readonly kind: 'ok';
      readonly detailRecord: DataTableDetailRecord;
      readonly revisionChanged: boolean;
      readonly releaseChanged: boolean;
    }
  | {
      readonly kind: 'blocked';
      readonly title: string;
      readonly message: string;
      readonly requestId: string | null;
      readonly retryable: boolean;
    };

const MAX_CONSUMED_TOKENS = 200;
const consumedHandoffTokens = new Set<string>();

export function hasConsumedHandoffToken(token: string): boolean {
  return consumedHandoffTokens.has(token);
}

export function markHandoffTokenConsumed(token: string): void {
  if (consumedHandoffTokens.size >= MAX_CONSUMED_TOKENS) {
    const oldest = consumedHandoffTokens.values().next().value;
    if (oldest !== undefined) {
      consumedHandoffTokens.delete(oldest);
    }
  }
  consumedHandoffTokens.add(token);
}

function sanitizeReturnTo(raw: unknown): string {
  return typeof raw === 'string' && raw.startsWith('/data-assets') ? raw : '/data-assets';
}

/** 从路由导航状态解析最小跨页建表参数。 */
export function parsePreselectedTableHandoff(
  locationState: unknown,
): PreselectedTableHandoffPayload | null {
  if (!locationState || typeof locationState !== 'object') {
    return null;
  }
  const raw = (locationState as { createObjectFromTable?: unknown }).createObjectFromTable;
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const c = raw as Record<string, unknown>;
  if (
    typeof c.token !== 'string' ||
    !c.token.trim() ||
    typeof c.tableId !== 'string' ||
    !c.tableId.trim() ||
    typeof c.expectedRevision !== 'number' ||
    !Number.isFinite(c.expectedRevision) ||
    typeof c.memberId !== 'string' ||
    !c.memberId.trim() ||
    typeof c.authzGeneration !== 'number' ||
    !Number.isFinite(c.authzGeneration)
  ) {
    return null;
  }
  return {
    token: c.token.trim(),
    tableId: c.tableId.trim(),
    expectedRevision: c.expectedRevision,
    memberId: c.memberId.trim(),
    authzGeneration: c.authzGeneration,
    release: typeof c.release === 'number' && Number.isFinite(c.release) ? c.release : null,
    returnTo: sanitizeReturnTo(c.returnTo),
  };
}

export interface VerifyPreselectedTableOptions {
  readonly requestClient: RequestClient;
  readonly tableId: string;
  readonly expectedRevision: number;
  readonly expectedRelease: number | null;
  readonly currentRelease: number | null;
  readonly domainId: string;
  readonly signal: AbortSignal;
}

/** 重新向服务端拉取表结构、发布依赖与发布状态，复用共享未占用判据完成核验。 */
export async function verifyPreselectedTableMetadata({
  requestClient,
  tableId,
  expectedRevision,
  expectedRelease,
  currentRelease,
  domainId,
  signal,
}: VerifyPreselectedTableOptions): Promise<PreselectedTableVerificationResult> {
  try {
    const [detailRecord, mappings, statusPage] = await Promise.all([
      getDataTable(requestClient, tableId, { domain: domainId, signal }),
      listDataMappings(requestClient, { domain: domainId, table: tableId }, signal),
      listDataStatus(requestClient, { domain: domainId, tableIds: [tableId] }, signal),
    ]);

    const table = detailRecord.data.table;
    if (table.id !== tableId) {
      return {
        kind: 'blocked',
        title: '无法核对数据表身份',
        message: '返回的数据表与所选目标不一致，请返回数据资产重新选择。',
        requestId: null,
        retryable: false,
      };
    }

    const verdict = evaluateTableUnusedEligibility({
      table,
      mappings,
      statusChecked: true,
      statusSucceeded: true,
      statusRelease: typeof statusPage.release === 'number' ? statusPage.release : null,
      expectedRelease: currentRelease,
      statusItems: statusPage.items,
    });

    if (!verdict.selectability.selectable) {
      return {
        kind: 'blocked',
        title: '当前数据表不可用于新建对象',
        message: verdict.selectability.reason ?? '该数据表当前状态不可用于新建对象类型。',
        requestId: null,
        retryable: false,
      };
    }

    if (!mappings.available) {
      return {
        kind: 'blocked',
        title: '无法核对表使用状态',
        message: '发布依赖信息暂不可查，当前不能确认该表是否已被使用。',
        requestId: null,
        retryable: true,
      };
    }

    if (verdict.hasReleaseMismatch) {
      return {
        kind: 'blocked',
        title: '发布内容刚发生变化',
        message: '工作区发布状态已变化，请重试核对或返回数据资产确认。',
        requestId: null,
        retryable: true,
      };
    }

    if (verdict.statusItem || !verdict.confirmedUnused) {
      return {
        kind: 'blocked',
        title: '当前数据表不可用于新建对象',
        message: verdict.statusItem
          ? '该数据表已在当前发布中启用，不可重复用于新建对象类型。'
          : '暂时无法确认该表未被占用，请返回数据资产确认。',
        requestId: null,
        retryable: !verdict.statusItem,
      };
    }

    return {
      kind: 'ok',
      detailRecord,
      revisionChanged: table.revision !== expectedRevision,
      releaseChanged:
        expectedRelease !== null &&
        currentRelease !== null &&
        expectedRelease !== currentRelease,
    };
  } catch (error: unknown) {
    if (isAbortOrStaleError(error)) {
      throw error;
    }
    if (error instanceof ApiProblemError) {
      const { problem } = error;
      if (problem.status === 403) {
        return {
          kind: 'blocked',
          title: '当前分组无权访问该数据表',
          message: '所选分组或当前账号无权读取这张数据表，请返回数据资产或更换有权限的分组。',
          requestId: problem.requestId,
          retryable: false,
        };
      }
      if (problem.status === 404) {
        return {
          kind: 'blocked',
          title: '未找到所选数据表',
          message: '该数据表可能已从数据目录移除，或未授权给当前目标分组。',
          requestId: problem.requestId,
          retryable: false,
        };
      }
      return {
        kind: 'blocked',
        title: '核对数据表失败',
        message: problem.detail || problem.title || '读取数据表信息失败，请稍后重试。',
        requestId: problem.requestId,
        retryable: true,
      };
    }
    const fallback = parseProblem(null);
    return {
      kind: 'blocked',
      title: '核对数据表失败',
      message: fallback.detail || fallback.title || '读取数据表信息失败，请稍后重试。',
      requestId: fallback.requestId,
      retryable: true,
    };
  }
}
