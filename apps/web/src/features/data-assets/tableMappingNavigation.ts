// 数据表已发布挂接定义的单次核实与安全跳转解析：按真实 document.kind 判别对象或链接，校验实际分组可读建模权限，绝不二次猜测。
import {
  buildDefinitionNavigationPath,
  canReadModelingForDomainId,
  getDefinitionTarget,
} from '../../shared/api/definitions';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type RequestClient,
  type WorkbenchSession,
} from '../../shared/api/requests';

export type TableMappingNavigationOutcome =
  | {
      readonly status: 'navigate';
      readonly kind: 'objectType' | 'linkType';
      readonly domainId: string;
      readonly path: string;
    }
  | { readonly status: 'aborted' }
  | {
      readonly status: 'rejected';
      readonly tone: 'info' | 'warn' | 'bad';
      readonly message: string;
    };

/**
 * 单次请求 GET /api/v1/definitions/{id} 核实已发布挂接定义的真实类型与分组权限，
 * 仅允许完整且具备建模可读权限的 objectType / linkType 生成详情跳转路径。
 */
export async function resolveTableMappingNavigation(params: {
  readonly requestClient: RequestClient;
  readonly session: WorkbenchSession;
  readonly definitionId: string;
  readonly signal?: AbortSignal;
}): Promise<TableMappingNavigationOutcome> {
  const { requestClient, session, signal } = params;
  const definitionId = params.definitionId.trim();
  if (!definitionId) {
    return {
      status: 'rejected',
      tone: 'warn',
      message: '无法识别该定义标识，未能打开详情。',
    };
  }

  try {
    const target = await getDefinitionTarget(requestClient, definitionId, {
      change: null,
      signal,
    });
    if (signal?.aborted) {
      return { status: 'aborted' };
    }
    if (!target) {
      return {
        status: 'rejected',
        tone: 'warn',
        message: '该定义类型不受支持或响应不完整，未能打开详情。',
      };
    }

    const domainVisible = session.domains.some((domain) => domain.id === target.domainId);
    if (!domainVisible || !canReadModelingForDomainId(session, target.domainId)) {
      return {
        status: 'rejected',
        tone: 'warn',
        message: '当前无权查看该定义详情。',
      };
    }

    const path = buildDefinitionNavigationPath({
      kind: target.kind,
      id: target.id,
      domainId: target.domainId,
      changeId: null,
      visibleDomains: session.domains,
    });
    if (!path) {
      return {
        status: 'rejected',
        tone: 'warn',
        message: '无法打开该定义详情。',
      };
    }

    return {
      status: 'navigate',
      kind: target.kind,
      domainId: target.domainId,
      path,
    };
  } catch (err) {
    if (signal?.aborted || isAbortOrStaleError(err)) {
      return { status: 'aborted' };
    }
    if (err instanceof ApiProblemError && err.problem.status === 403) {
      return {
        status: 'rejected',
        tone: 'warn',
        message: '当前无权查看该定义详情。',
      };
    }
    if (err instanceof ApiProblemError && err.problem.status === 404) {
      return {
        status: 'rejected',
        tone: 'info',
        message: '当前发布版中未找到该定义。',
      };
    }
    return {
      status: 'rejected',
      tone: 'bad',
      message: '打开定义详情失败，请稍后重试。',
    };
  }
}
