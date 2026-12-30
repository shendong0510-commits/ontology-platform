// 映射向导第 2 步标题样例预览 Hook：按候选草稿序列化调用 POST /api/v1/modeling/title-preview，状态或作用域变化立即清旧样例且绝不落入草稿或持久缓存。
import { useEffect, useMemo, useRef, useState } from 'react';
import { type ObjectDraft, previewObjectTitle } from '../../../shared/api/objects';
import { isAbortOrStaleError, type RequestClient } from '../../../shared/api/requests';
import { serializeObjectDraft } from '../model/draftModel';
import { buildObjectTypesScopeKey, type ObjectTypesScopeDescriptor } from '../model/scopeStore';
import { buildDraftFromWizardState, type MappingWizardState } from './mappingModel';

export interface UseTitlePreviewOptions {
  open: boolean;
  scope: ObjectTypesScopeDescriptor;
  state: MappingWizardState;
  requestClient: RequestClient;
}

export interface UseTitlePreviewResult {
  readonly titles: readonly string[];
  readonly loading: boolean;
}

const EMPTY_TITLES: readonly string[] = [];

/** 仅对已发布对象在确认主键与标题步骤按当前候选草稿请求少量授权标题示例；任何关键变化立即清旧结果。 */
export function useTitlePreview({
  open,
  scope,
  state,
  requestClient,
}: UseTitlePreviewOptions): UseTitlePreviewResult {
  const scopeKey = buildObjectTypesScopeKey(scope);
  const seqRef = useRef(0);

  const previewRequest = useMemo<{
    readonly signature: string;
    readonly payload: ObjectDraft;
  } | null>(() => {
    if (!open || state.step !== 'properties') {
      return null;
    }
    const base = state.existingBaseDraft;
    if (!base?.stableId || base.sourceKind !== 'table') {
      return null;
    }
    if (!base.isPublished && (scope.release === null || scope.release <= 0)) {
      return null;
    }
    if (!state.mainTableBinding || !state.titleRowKey) {
      return null;
    }

    const candidateDraft = buildDraftFromWizardState(state);
    if (!candidateDraft.stableId) {
      return null;
    }

    const titleProp = candidateDraft.properties.find(
      (prop) => prop.rowKey === state.titleRowKey,
    );
    if (
      !titleProp ||
      titleProp.sensitive ||
      titleProp.sourceKind !== 'column' ||
      !titleProp.columnBinding
    ) {
      return null;
    }

    const serialized = serializeObjectDraft(candidateDraft, {
      includeObjectStableId: true,
      usePropertyRefs: true,
    });
    const payload = serialized.document;
    const hasTitleRef =
      Boolean(payload.title) || payload.propertyRefs?.title !== undefined;
    if (!payload.stableId || !hasTitleRef || payload.source?.kind !== 'table') {
      return null;
    }

    // 签名涵盖身份/授权/域/发布/改动单、表绑定、标题、范围属性、数据范围及属性列绑定与敏感设置，任一变化即作废旧样例
    const signature = `${scopeKey}::${JSON.stringify({
      stableId: payload.stableId,
      domainId: payload.domainId,
      source: payload.source,
      primaryKey: payload.primaryKey ?? null,
      title: payload.title ?? null,
      dataScope: payload.dataScope ?? null,
      plantPropertyId: payload.plantPropertyId ?? null,
      propertyRefs: payload.propertyRefs ?? null,
      properties: (payload.properties ?? []).map((prop) => ({
        stableId: prop.stableId ?? null,
        source: prop.source ?? null,
        baseType: prop.baseType ?? null,
        sensitive: Boolean(prop.sensitive),
      })),
    })}`;

    return { signature, payload };
  }, [open, scope.release, scopeKey, state]);

  const payloadRef = useRef<ObjectDraft | null>(null);
  payloadRef.current = previewRequest?.payload ?? null;
  const activeSignature = previewRequest?.signature ?? null;

  const [settled, setSettled] = useState<{
    readonly signature: string;
    readonly titles: readonly string[];
  } | null>(null);
  const [loadingSignature, setLoadingSignature] = useState<string | null>(null);

  useEffect(() => {
    seqRef.current += 1;
    const mySeq = seqRef.current;

    if (!activeSignature || !payloadRef.current) {
      setSettled(null);
      setLoadingSignature(null);
      return;
    }

    const payload = payloadRef.current;
    const controller = new AbortController();
    setSettled(null);
    setLoadingSignature(activeSignature);

    const fetchPreview = async (): Promise<void> => {
      try {
        const result = await previewObjectTitle(requestClient, payload, controller.signal);
        if (controller.signal.aborted || seqRef.current !== mySeq) {
          return;
        }
        setSettled({
          signature: activeSignature,
          titles: result.titles,
        });
        setLoadingSignature(null);
      } catch (caught: unknown) {
        if (
          controller.signal.aborted ||
          seqRef.current !== mySeq ||
          isAbortOrStaleError(caught)
        ) {
          return;
        }
        // 新表、未发布或无可读值时保持静默，仅留既有统计，绝不给伪样例或阻断报错
        setSettled({
          signature: activeSignature,
          titles: EMPTY_TITLES,
        });
        setLoadingSignature(null);
      }
    };

    void fetchPreview();

    return () => {
      controller.abort();
      seqRef.current += 1;
    };
  }, [activeSignature, requestClient]);

  const titles =
    activeSignature && settled?.signature === activeSignature ? settled.titles : EMPTY_TITLES;
  const loading = Boolean(activeSignature && loadingSignature === activeSignature);

  return { titles, loading };
}
