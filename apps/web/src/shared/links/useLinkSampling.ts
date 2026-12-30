// 链接抽样核对 Hook：严格按内容稳定的请求键与重试序号触发，避免命名输入或切步骤重复抽样，切键立即中止并清空旧结果。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import {
  type ColumnBinding,
  type LinkCardinality,
  type LinkSample,
  type LinkSampleRequest,
  sampleLink,
  type TableBinding,
} from '../api/links';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
  parseProblem,
} from '../api/requests';
import { buildLinkSourceFromParts, type LinkSourceKind } from './linkModel';
import type { LinkSampleState } from './LinkSampleSection';

export interface UseLinkSamplingOptions {
  readonly open: boolean;
  readonly scopeKey: string;
  readonly changeId: string | null;
  readonly changeRevision: number | null;
  readonly domainId: string;
  readonly stableId: string | null;
  readonly fromObjectId: string | null;
  readonly toObjectId: string | null;
  readonly cardinality: LinkCardinality;
  readonly sourceKind: LinkSourceKind;
  readonly fkPropertyId: string | null;
  readonly joinTable: TableBinding | null;
  readonly joinFromColumn: ColumnBinding | null;
  readonly joinToColumn: ColumnBinding | null;
  readonly viaObjectId: string | null;
  readonly viaFromLinkId: string | null;
  readonly viaToLinkId: string | null;
  readonly isSelectionValid: boolean;
}

export interface UseLinkSamplingResult {
  readonly canSample: boolean;
  readonly sampleState: LinkSampleState;
  readonly retrySample: () => void;
  readonly resetSample: () => void;
}

function extractSampleProblem(error: unknown): ParsedProblem {
  if (error instanceof ApiProblemError) {
    return error.problem;
  }
  const base = parseProblem(null);
  return {
    ...base,
    title: '抽样核对失败',
    detail: error instanceof Error && error.message ? error.message : '抽样核对失败',
  };
}

/** 仅按有效的两端与连接键内容发起异步抽样；输入名称、说明或切步骤不会改变请求键，不会重发或冲掉已有统计。 */
export function useLinkSampling({
  open,
  scopeKey,
  changeId,
  changeRevision,
  domainId,
  stableId,
  fromObjectId,
  toObjectId,
  cardinality,
  sourceKind,
  fkPropertyId,
  joinTable,
  joinFromColumn,
  joinToColumn,
  viaObjectId,
  viaFromLinkId,
  viaToLinkId,
  isSelectionValid,
}: UseLinkSamplingOptions): UseLinkSamplingResult {
  const requestClient = useRequestClient();
  const [sampleState, setSampleState] = useState<LinkSampleState>({
    status: 'idle',
    data: null,
    error: null,
  });
  const [sampleRetryTick, setSampleRetryTick] = useState(0);
  const activeKeyRef = useRef<string | null>(null);
  const pendingPayloadRef = useRef<{
    readonly key: string;
    readonly request: LinkSampleRequest;
    readonly expectedChangeRevision: number | null;
  } | null>(null);

  // 仅从与抽样直接相关的标量与源字段构造内容键，彻底隔离命名/说明/步骤变化
  const samplePayload = useMemo<{
    readonly key: string;
    readonly request: LinkSampleRequest;
    readonly expectedChangeRevision: number | null;
  } | null>(() => {
    if (!open || !isSelectionValid || !changeId || !fromObjectId || !toObjectId) {
      return null;
    }
    const source = buildLinkSourceFromParts({
      sourceKind,
      fkPropertyId,
      joinTable,
      joinFromColumn,
      joinToColumn,
      viaObjectId,
      viaFromLinkId,
      viaToLinkId,
    });
    if (!source) {
      return null;
    }
    const request: LinkSampleRequest = {
      change: changeId,
      domainId,
      ...(stableId ? { stableId } : {}),
      from: fromObjectId,
      to: toObjectId,
      cardinality,
      source,
    };
    const key = JSON.stringify({
      scopeKey,
      changeRevision,
      request,
    });
    return {
      key,
      request,
      expectedChangeRevision: changeRevision,
    };
  }, [
    open,
    isSelectionValid,
    scopeKey,
    changeId,
    changeRevision,
    domainId,
    stableId,
    fromObjectId,
    toObjectId,
    cardinality,
    sourceKind,
    fkPropertyId,
    joinTable,
    joinFromColumn,
    joinToColumn,
    viaObjectId,
    viaFromLinkId,
    viaToLinkId,
  ]);

  const sampleRequestKey = samplePayload?.key ?? null;
  pendingPayloadRef.current = samplePayload;

  useEffect(() => {
    const entry = pendingPayloadRef.current;
    if (!sampleRequestKey || !entry || entry.key !== sampleRequestKey) {
      activeKeyRef.current = null;
      setSampleState({ status: 'idle', data: null, error: null });
      return;
    }

    const controller = new AbortController();
    activeKeyRef.current = sampleRequestKey;
    setSampleState({ status: 'loading', data: null, error: null });

    const { request, expectedChangeRevision } = entry;
    void sampleLink(requestClient, request, controller.signal)
      .then((data: LinkSample) => {
        if (controller.signal.aborted || activeKeyRef.current !== sampleRequestKey) {
          return;
        }
        // 校验响应归属同一改动单且不落后于发起时的整单修订
        if (data.changeId !== request.change) {
          return;
        }
        if (
          expectedChangeRevision !== null &&
          typeof data.changeRevision === 'number' &&
          data.changeRevision < expectedChangeRevision
        ) {
          return;
        }
        setSampleState({ status: 'loaded', data, error: null });
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          isAbortOrStaleError(error) ||
          activeKeyRef.current !== sampleRequestKey
        ) {
          return;
        }
        setSampleState({
          status: 'error',
          data: null,
          error: extractSampleProblem(error),
        });
      });

    return () => {
      controller.abort();
    };
  }, [requestClient, sampleRequestKey, sampleRetryTick]);

  const retrySample = useCallback(() => {
    setSampleRetryTick((tick) => tick + 1);
  }, []);

  const resetSample = useCallback(() => {
    activeKeyRef.current = null;
    setSampleState({ status: 'idle', data: null, error: null });
  }, []);

  return {
    canSample: Boolean(sampleRequestKey),
    sampleState,
    retrySample,
    resetSample,
  };
}
