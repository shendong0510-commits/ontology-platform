// 行动类型详情、内联编辑与试运行视图：按 detail.model 严格裁剪建模与业务说明视图，处理单项 ETag 冲突并保留未保存输入。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { useWorkspace, useWritableChange } from '../../../app/WorkspaceContext';
import { ActionExecuteDialog } from '../../../shared/actions';
import {
  type ActionDescription,
  buildActionDescribeQueryKey,
  resolvePublishedActionDescription,
} from '../../../shared/api/actionExecution';
import {
  type ActionDetailRecord,
  type ActionDraftReceipt,
  buildActionTypeDetailQueryKey,
  buildActionTypeReferencesQueryKey,
  canTestRunActionInDomain,
  checkActionTypeName,
  fetchActionTypeReferences,
  getActionTypeDefinition,
  invalidateActionTypeQueries,
  isModelingActionDetail,
  type ResolvedActionObjectBundle,
  saveActionTypeDraft,
} from '../../../shared/api/actionTypes';
import { resolveDomainName } from '../../../shared/api/changes';
import {
  buildDefinitionNameCheckQueryKey,
  canEditDefinitionsForDomainId,
} from '../../../shared/api/definitions';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  parseProblem,
} from '../../../shared/api/requests';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  focusFieldInContainer,
  GAction,
  IconAlertTriangle,
  IconChevronDown,
  IconChevronRight,
  IconRefresh,
  Input,
  StatusDot,
  Textarea,
} from '../../../shared/ui';
import {
  ACTION_ROLE_LABELS,
  type ActionEditorState,
  type ActionRole,
  allocateConditionId,
  BASE_TYPE_LABELS,
  DEFINITION_STATUS_META,
  formatActionRolesSummary,
  formatConditionReadable,
  formatParameterDefaultSummary,
  getObjectPropertyMap,
  mapActionPointerToTarget,
  resolveActionFieldNameForEditor,
  savedActionDraftToEditorState,
  serializeEditorStateToDraft,
  validateActionApiName,
} from '../model/actionModel';
import { ActionOverview } from './ActionOverview';
import { ActionFormPreview } from './ActionFormPreview';
import { ActionConditionsEditor } from './ActionConditionsEditor';
import { ActionParametersEditor } from './ActionParametersEditor';
import { ActionTrialRunSection } from './ActionTrialRunSection';
import styles from '../ActionTypesPage.module.css';

export interface ActionTypeDetailViewProps {
  stableId: string;
  verifiedChangeId: string | null;
  hasWritableChange: boolean;
  canOpenChange: boolean;
  savedNotice: string | null;
  autoEditOnReady: boolean;
  onConsumeAutoEdit: () => void;
  onBackToList: () => void;
  onRequestChangeToEdit: (stableId: string, domainId: string) => void;
  onDraftSaved: (receipt: ActionDraftReceipt) => void;
}

const ROLE_OPTIONS: readonly ActionRole[] = ['modeler', 'businessUser'];

type DetailTab = 'overview' | 'parameters' | 'conditions' | 'trial';

function tabForField(field: string): DetailTab {
  if (field.startsWith('param') || field === 'objectType') return 'parameters';
  if (field.startsWith('cond') || field === 'submitRoles') return 'conditions';
  return 'overview';
}

/** 渲染单条行动类型详情：建模视图含配置编辑与试运行，纯业务视图仅呈现业务说明、效果与提示语。 */
export function ActionTypeDetailView({
  stableId,
  verifiedChangeId,
  hasWritableChange,
  canOpenChange,
  savedNotice,
  autoEditOnReady,
  onConsumeAutoEdit,
  onBackToList,
  onRequestChangeToEdit,
  onDraftSaved,
}: ActionTypeDetailViewProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const writableChange = useWritableChange();

  const detailQueryKey = useMemo(
    () =>
      buildActionTypeDetailQueryKey(workspace.queryScope, stableId, verifiedChangeId, {
        domainScope: workspace.selectedDomainValue,
      }),
    [workspace.queryScope, workspace.selectedDomainValue, stableId, verifiedChangeId],
  );

  const detailQuery = useQuery<ActionDetailRecord>({
    queryKey: detailQueryKey,
    staleTime: 0,
    queryFn: ({ signal }) =>
      getActionTypeDefinition(requestClient, stableId, {
        change: verifiedChangeId,
        signal,
      }),
  });

  const record = detailQuery.data ?? null;
  const detail = record?.data ?? null;
  const isModeling = isModelingActionDetail(detail);
  const modelingDoc = isModeling ? detail.document : null;

  const ontology = session.settings.ontology?.trim() || '';
  const businessTimezone = session.settings.businessTimezone ?? null;
  const isPublishedAction = Boolean(
    detail &&
      !verifiedChangeId &&
      typeof detail.revision !== 'number' &&
      detail.document.status !== 'deprecated',
  );
  const publishedApiName = isModeling ? modelingDoc?.apiName?.trim() || null : null;
  const executeScopeKey = `${session.member.id}|${session.authzGeneration}|${workspace.selectedDomainValue ?? ''}|${ontology}|${stableId}`;

  const publishedDescribeQuery = useQuery<ActionDescription | null>({
    queryKey: buildActionDescribeQueryKey(workspace.queryScope, {
      ontology,
      stableId,
      apiName: publishedApiName,
    }),
    enabled: isPublishedAction && Boolean(ontology),
    staleTime: 0,
    queryFn: ({ signal }) =>
      resolvePublishedActionDescription(
        requestClient,
        {
          ontology,
          stableId,
          apiName: publishedApiName,
        },
        signal,
      ),
  });

  const executableDescription =
    isPublishedAction && publishedDescribeQuery.data?.submittable
      ? publishedDescribeQuery.data
      : null;

  const [executeDialogOpen, setExecuteDialogOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<DetailTab>('overview');
  const [editorState, setEditorState] = useState<ActionEditorState | null>(null);
  const [editEtag, setEditEtag] = useState<string | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<{ message: string; requestId?: string } | null>(null);
  const [conflictNotice, setConflictNotice] = useState<{
    message: string;
    requestId?: string;
  } | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [debouncedApiName, setDebouncedApiName] = useState('');
  const [editMoreOpen, setEditMoreOpen] = useState(false);

  const editFormRef = useRef<HTMLDivElement | null>(null);
  const usedConditionIdsRef = useRef<Set<string>>(new Set());
  const apiCheckTimerRef = useRef<number | null>(null);
  const idempotencyKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const pendingFocusFieldRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (apiCheckTimerRef.current !== null) {
        window.clearTimeout(apiCheckTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setExecuteDialogOpen(false);
  }, [executeScopeKey, verifiedChangeId]);

  // 切换行动条目或切换改动单时重置编辑状态，防止跨条目串写
  const contextSig = `${stableId}::${verifiedChangeId ?? 'pub'}`;
  const prevContextSigRef = useRef(contextSig);
  useEffect(() => {
    if (prevContextSigRef.current === contextSig) {
      return;
    }
    prevContextSigRef.current = contextSig;
    setTab('overview');
    setEditing(false);
    setEditorState(null);
    setEditEtag(null);
    setIsDirty(false);
    setSaveError(null);
    setConflictNotice(null);
    setFieldErrors(new Map());
    idempotencyKeyRef.current = null;
  }, [contextSig]);

  // 收集行动引用的全部对象类型稳定 ID（目标类型 + 对象参数引用类型）
  const baseObjectTypeIds = useMemo(() => {
    const ids = new Set<string>();
    if (modelingDoc) {
      if (modelingDoc.objectType) {
        ids.add(modelingDoc.objectType);
      }
      for (const param of Object.values(modelingDoc.parameters ?? {})) {
        if (param.object?.objectType) {
          ids.add(param.object.objectType);
        }
      }
    }
    if (editorState) {
      if (editorState.objectType) {
        ids.add(editorState.objectType);
      }
      for (const param of editorState.parameters) {
        if (param.objectTypeId) {
          ids.add(param.objectTypeId);
        }
      }
    }
    return Array.from(ids).sort();
  }, [modelingDoc, editorState]);

  const refsQueryKey = useMemo(
    () =>
      buildActionTypeReferencesQueryKey(
        workspace.queryScope,
        baseObjectTypeIds,
        verifiedChangeId,
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, baseObjectTypeIds, verifiedChangeId],
  );

  const refsQuery = useQuery({
    queryKey: refsQueryKey,
    enabled: isModeling && baseObjectTypeIds.length > 0,
    staleTime: 0,
    queryFn: ({ signal }) =>
      fetchActionTypeReferences(requestClient, baseObjectTypeIds, {
        changeId: verifiedChangeId,
        currentRelease: sessionState.currentRelease,
        signal,
      }),
  });

  // 编辑态下按需补充目标对象外键所指的源对象类型，以便切换外键对象参数和“取对象属性”默认值
  const extraFkObjectIds = useMemo(() => {
    if (!editing || !modelingDoc || !refsQuery.data) {
      return [];
    }
    const targetBundle = refsQuery.data.objects.get(modelingDoc.objectType);
    if (!targetBundle) {
      return [];
    }
    const missing = new Set<string>();
    for (const info of targetBundle.foreignKeyLinks.values()) {
      if (!info.isOneToOne && !refsQuery.data.objects.has(info.fromObjectTypeId)) {
        missing.add(info.fromObjectTypeId);
      }
    }
    return Array.from(missing).sort();
  }, [editing, modelingDoc, refsQuery.data]);

  const extraRefsQueryKey = useMemo(
    () =>
      buildActionTypeReferencesQueryKey(
        workspace.queryScope,
        extraFkObjectIds,
        verifiedChangeId,
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, extraFkObjectIds, verifiedChangeId],
  );

  const extraRefsQuery = useQuery({
    queryKey: extraRefsQueryKey,
    enabled: editing && extraFkObjectIds.length > 0,
    staleTime: 0,
    queryFn: ({ signal }) =>
      fetchActionTypeReferences(requestClient, extraFkObjectIds, {
        changeId: verifiedChangeId,
        currentRelease: sessionState.currentRelease,
        signal,
      }),
  });

  const objectsById = useMemo(() => {
    const map = new Map<string, ResolvedActionObjectBundle>();
    if (refsQuery.data) {
      for (const [id, bundle] of refsQuery.data.objects.entries()) {
        map.set(id, bundle);
      }
    }
    if (extraRefsQuery.data) {
      for (const [id, bundle] of extraRefsQuery.data.objects.entries()) {
        map.set(id, bundle);
      }
    }
    return map;
  }, [refsQuery.data, extraRefsQuery.data]);

  const enterEditMode = useCallback(
    (focusPointerOrField?: string) => {
      if (!modelingDoc || !record) {
        return;
      }
      const nextState = savedActionDraftToEditorState(modelingDoc);
      usedConditionIdsRef.current = new Set(nextState.conditions.map((c) => c.id));
      setEditorState(nextState);
      setEditEtag(record.etag);
      setDebouncedApiName(nextState.apiName);
      setIsDirty(false);
      setSaveError(null);
      setConflictNotice(null);
      setFieldErrors(new Map());
      idempotencyKeyRef.current = null;
      const resolvedFocus = focusPointerOrField
        ? focusPointerOrField.startsWith('/')
          ? resolveActionFieldNameForEditor(focusPointerOrField, nextState.parameters)
          : focusPointerOrField
        : null;
      pendingFocusFieldRef.current = resolvedFocus || null;
      if (resolvedFocus) setTab(tabForField(resolvedFocus));
      else setTab((previous) => previous === 'trial' ? 'overview' : previous);
      setEditMoreOpen(
        resolvedFocus === 'apiName' || resolvedFocus === 'toolDescription' || resolvedFocus === 'notifyRoles',
      );
      setExecuteDialogOpen(false);
      setEditing(true);
    },
    [modelingDoc, record],
  );

  // 选单/建单返回后自动衔接进入编辑态（等待新改动单视角下的最新详情落定再进入）
  useEffect(() => {
    if (
      !autoEditOnReady ||
      !hasWritableChange ||
      detailQuery.isFetching ||
      !modelingDoc ||
      !record ||
      editing
    ) {
      return;
    }
    if (verifiedChangeId && record.data.changeId !== verifiedChangeId) {
      return;
    }
    onConsumeAutoEdit();
    enterEditMode();
  }, [
    autoEditOnReady,
    hasWritableChange,
    detailQuery.isFetching,
    modelingDoc,
    record,
    verifiedChangeId,
    editing,
    onConsumeAutoEdit,
    enterEditMode,
  ]);

  // 进入编辑态后若有待聚焦字段（如从检查项点击跳转），渲染帧后自动定位
  useEffect(() => {
    if (!editing || !pendingFocusFieldRef.current || !editFormRef.current) {
      return;
    }
    const targetField = pendingFocusFieldRef.current;
    pendingFocusFieldRef.current = null;
    const frameId = window.requestAnimationFrame(() => {
      if (editFormRef.current) {
        focusFieldInContainer(editFormRef.current, targetField);
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [editing]);

  // 编辑态 API 名查重（排除当前 stableId）
  const editApiTrimmed = debouncedApiName.trim();
  const apiNameChanged = Boolean(modelingDoc && editApiTrimmed !== (modelingDoc.apiName ?? ''));
  const shouldCheckEditApiName =
    editing &&
    Boolean(writableChange?.id) &&
    apiNameChanged &&
    validateActionApiName(editApiTrimmed) === null;

  const nameCheckQuery = useQuery({
    queryKey: buildDefinitionNameCheckQueryKey(
      workspace.queryScope,
      {
        change: writableChange?.id ?? '',
        apiName: editApiTrimmed,
        stableId,
      },
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: shouldCheckEditApiName,
    staleTime: 0,
    queryFn: ({ signal }) =>
      checkActionTypeName(
        requestClient,
        {
          change: writableChange?.id as string,
          apiName: editApiTrimmed,
          stableId,
        },
        signal,
      ),
  });

  const editApiServerError =
    shouldCheckEditApiName && nameCheckQuery.data?.result === 'taken'
      ? '该 API 名已被其他定义占用。'
      : shouldCheckEditApiName && nameCheckQuery.data?.result === 'invalid'
        ? 'API 名格式不符合要求。'
        : undefined;

  const updateEditor = useCallback(
    (updater: (prev: ActionEditorState) => ActionEditorState) => {
      setEditorState((prev) => (prev ? updater(prev) : prev));
      setIsDirty(true);
      setSaveError(null);
    },
    [],
  );

  const allocateNextConditionId = useCallback((): string => {
    const id = allocateConditionId(usedConditionIdsRef.current);
    usedConditionIdsRef.current.add(id);
    return id;
  }, []);

  async function handleSaveDraft(): Promise<void> {
    if (!writableChange || !editorState || !modelingDoc || saving) {
      return;
    }
    setSaveError(null);
    setFieldErrors(new Map());

    const serialized = serializeEditorStateToDraft(editorState, objectsById, {
      includeStableId: true,
    });
    if (!serialized.ok) {
      const nextErrors = new Map<string, string>();
      for (const issue of serialized.issues) {
        if (!nextErrors.has(issue.fieldName)) {
          nextErrors.set(issue.fieldName, issue.message);
        }
        if (!nextErrors.has(issue.pointer)) {
          nextErrors.set(issue.pointer, issue.message);
        }
      }
      setFieldErrors(nextErrors);
      const first = serialized.issues[0];
      if (first) {
        if (
          first.fieldName === 'apiName' ||
          first.fieldName === 'toolDescription' ||
          first.fieldName === 'notifyRoles'
        ) {
          setEditMoreOpen(true);
        }
        setTab(tabForField(first.fieldName));
        pendingFocusFieldRef.current = first.fieldName;
        window.requestAnimationFrame(() => {
          if (editFormRef.current && pendingFocusFieldRef.current === first.fieldName) {
            pendingFocusFieldRef.current = null;
            focusFieldInContainer(editFormRef.current, first.fieldName);
          }
        });
      }
      return;
    }

    if (editApiServerError) {
      setFieldErrors(new Map([['apiName', editApiServerError]]));
      setEditMoreOpen(true);
      setTab(tabForField('apiName'));
      pendingFocusFieldRef.current = 'apiName';
      window.requestAnimationFrame(() => {
        if (editFormRef.current && pendingFocusFieldRef.current === 'apiName') {
          pendingFocusFieldRef.current = null;
          focusFieldInContainer(editFormRef.current, 'apiName');
        }
      });
      return;
    }

    const payloadSignature = `${editEtag ?? 'first'}::${JSON.stringify(serialized.draft)}`;
    if (!idempotencyKeyRef.current || idempotencyKeyRef.current.signature !== payloadSignature) {
      idempotencyKeyRef.current = {
        signature: payloadSignature,
        key: createIdempotencyKey(),
      };
    }

    const saveTarget = writableChange.captureSaveTarget();
    setSaving(true);
    try {
      const result = await saveActionTypeDraft(
        requestClient,
        writableChange.id,
        modelingDoc.stableId,
        serialized.draft,
        {
          precondition: editEtag
            ? { kind: 'existing-draft', etag: editEtag }
            : { kind: 'first-draft' },
          idempotencyKey: idempotencyKeyRef.current.key,
        },
      );

      if (!writableChange.isSaveTargetCurrent(saveTarget)) {
        return;
      }

      writableChange.applyChangeReceipt(
        { id: result.receipt.changeId, revision: result.receipt.changeRevision },
        saveTarget,
      );
      setEditEtag(result.etag);
      setIsDirty(false);
      setConflictNotice(null);
      setEditing(false);
      await invalidateActionTypeQueries(queryClient, workspace.queryScope, writableChange.id);
      onDraftSaved(result.receipt);
    } catch (err) {
      if (isAbortOrStaleError(err)) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      if (problem.status === 412 || problem.status === 409) {
        // 冲突时严格保留所有未保存输入，交由用户确认载入最新草稿
        setConflictNotice({
          message:
            problem.detail ||
            '该行动草稿已在别处更新，本地修改已保留。请载入最新草稿后再重新应用改动。',
          requestId: problem.requestId ?? undefined,
        });
        return;
      }
      if (problem.fieldErrors.length > 0) {
        const nextErrors = new Map<string, string>();
        let firstField: string | null = null;
        for (const fe of problem.fieldErrors) {
          const mapped = mapActionPointerToTarget(fe.pointer);
          const resolvedField = resolveActionFieldNameForEditor(fe.pointer, editorState.parameters);
          nextErrors.set(fe.pointer, fe.reason);
          if (mapped.fieldName) {
            nextErrors.set(mapped.fieldName, fe.reason);
          }
          if (resolvedField) {
            nextErrors.set(resolvedField, fe.reason);
            if (!firstField) {
              firstField = resolvedField;
            }
          }
        }
        setFieldErrors(nextErrors);
        if (firstField) {
          if (
            firstField === 'apiName' ||
            firstField === 'toolDescription' ||
            firstField === 'notifyRoles'
          ) {
            setEditMoreOpen(true);
          }
          setTab(tabForField(firstField));
          pendingFocusFieldRef.current = firstField;
          window.requestAnimationFrame(() => {
            if (editFormRef.current && pendingFocusFieldRef.current === firstField) {
              pendingFocusFieldRef.current = null;
              focusFieldInContainer(editFormRef.current, firstField);
            }
          });
        }
      }
      setSaveError({
        message: problem.detail || problem.title,
        requestId: problem.requestId ?? undefined,
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleReloadLatestIntoEditor(): Promise<void> {
    const res = await detailQuery.refetch();
    const fresh = res.data;
    if (fresh && isModelingActionDetail(fresh.data)) {
      const nextState = savedActionDraftToEditorState(fresh.data.document);
      usedConditionIdsRef.current = new Set(nextState.conditions.map((c) => c.id));
      setEditorState(nextState);
      setEditEtag(fresh.etag);
      setDebouncedApiName(nextState.apiName);
      setIsDirty(false);
      setConflictNotice(null);
      setSaveError(null);
      setFieldErrors(new Map());
      idempotencyKeyRef.current = null;
    }
  }

  const detailErrorProblem = useMemo(() => {
    if (!detailQuery.error || isAbortOrStaleError(detailQuery.error)) {
      return null;
    }
    return detailQuery.error instanceof ApiProblemError
      ? detailQuery.error.problem
      : parseProblem(null);
  }, [detailQuery.error]);

  const { setHeaderSlots } = workspace;
  const title = detail?.document.name;
  useEffect(() => {
    setHeaderSlots({
      title: title || '行动类型',
      titleSlot: title ? (
        <span className={styles.headerTitle}>
          <button type="button" className={styles.crumb} onClick={onBackToList} disabled={saving}>
            行动类型
          </button>
          <IconChevronRight size={14} />
          <span className={styles.headerName}>{title}</span>
        </span>
      ) : undefined,
    });
    return () => setHeaderSlots({});
  }, [setHeaderSlots, title, onBackToList, saving]);

  if (detailQuery.isPending) {
    return (
      <div className={styles.loadingBox} role="status">
        正在读取行动类型详情…
      </div>
    );
  }

  if (detailErrorProblem) {
    return (
      <div className={styles.detailRoot}>
        <div className={styles.backRow}>
          <Button size="sm" kind="ghost" onClick={onBackToList}>
            ← 返回行动类型列表
          </Button>
        </div>
        <ErrorNotice
          message={detailErrorProblem.detail || detailErrorProblem.title}
          requestId={detailErrorProblem.requestId ?? undefined}
          action={
            <Button size="sm" kind="secondary" onClick={() => void detailQuery.refetch()}>
              重试
            </Button>
          }
        />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className={styles.detailRoot}>
        <EmptyState
          icon={GAction}
          message="未找到对应的行动类型。"
          action={
            <Button size="sm" kind="secondary" onClick={onBackToList}>
              返回列表
            </Button>
          }
        />
      </div>
    );
  }

  const domainLabel = resolveDomainName(session.domains, detail.document.domainId);
  const isPublicActionDomain = Boolean(
    session.domains.find((d) => d.id === detail.document.domainId)?.isPublic,
  );
  const statusMeta = DEFINITION_STATUS_META[detail.document.status] ?? {
    label: detail.document.status,
    tone: 'idle' as const,
  };
  const isDraftInChange = isModeling && typeof detail.revision === 'number';

  // ── 1. 业务说明视图（detail.model === false）：不展示 API 名、编辑入口、试运行或敏感配置 ──
  if (!isModeling || !modelingDoc) {
    const manualDoc = detail.document;
    const paramLabels = 'parameterLabels' in manualDoc ? manualDoc.parameterLabels : [];
    const condMessages = 'conditionMessages' in manualDoc ? manualDoc.conditionMessages : [];

    return (
      <div className={styles.detailRoot} data-testid="action-detail-manual">
        <div className={styles.detailTopBar}>
          <StatusDot tone={statusMeta.tone} label={statusMeta.label} />
          {executableDescription && (
            <div className={styles.detailControls}>
              <Button
                size="sm"
                kind="primary"
                data-testid="action-launch-execute-btn"
                onClick={() => setExecuteDialogOpen(true)}
              >
                发起行动
              </Button>
            </div>
          )}
        </div>

        <div className={styles.effectBanner}>
          <span className={styles.effectLabel}>效果</span>
          <span>{detail.effect}</span>
        </div>

        <div className={styles.metaGrid}>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>作用于</span>
            <span className={styles.metaValue}>{detail.objectTypeName || '—'}</span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>所属分组</span>
            <span className={styles.metaValue}>{domainLabel}</span>
          </div>
          <div className={styles.metaItem}>
            <span className={styles.metaLabel}>可提交角色</span>
            <span className={styles.metaValue}>
              {formatActionRolesSummary(manualDoc.submitRoles, {
                isPublicDomain: isPublicActionDomain,
              })}
            </span>
          </div>
        </div>

        {manualDoc.description && (
          <section className={styles.section}>
            <h3 className={styles.sectionTitle}>业务说明</h3>
            <p className={styles.bodyText}>{manualDoc.description}</p>
          </section>
        )}

        <section className={styles.section}>
          <div className={styles.sectionTitleGroup}>
            <h3 className={styles.sectionTitle}>填写项</h3>
            <span className={styles.sectionCount}>{paramLabels.length} 项</span>
          </div>
          {paramLabels.length === 0 ? (
            <span className={styles.fieldHint}>无额外填写项。</span>
          ) : (
            <div className={styles.propChipGrid}>
              {paramLabels.map((label, idx) => (
                <span key={`${label}-${idx}`} className={styles.tagNeutral}>
                  {label}
                </span>
              ))}
            </div>
          )}
        </section>

        {condMessages.length > 0 && (
          <section className={styles.section}>
            <div className={styles.sectionTitleGroup}>
              <h3 className={styles.sectionTitle}>提交条件</h3>
              <span className={styles.sectionCount}>{condMessages.length} 条</span>
            </div>
            <ul className={styles.conditionReadList}>
              {condMessages.map((msg, idx) => (
                <li key={`${idx}-${msg}`} className={styles.conditionReadItem}>
                  <span className={styles.conditionMsg}>{msg}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <ActionExecuteDialog
          open={executeDialogOpen && Boolean(executableDescription)}
          onOpenChange={setExecuteDialogOpen}
          description={executableDescription}
          ontology={ontology}
          businessTimezone={businessTimezone}
          scopeKey={executeScopeKey}
          requestClient={requestClient}
        />
      </div>
    );
  }

  // ── 2. 建模视图（detail.model === true） ──
  const canEditDomain = canEditDefinitionsForDomainId(session, modelingDoc.domainId);
  const canStartEdit = canEditDomain && (hasWritableChange || canOpenChange);
  const canTestRun = canTestRunActionInDomain(session, modelingDoc.domainId);
  const targetBundle = objectsById.get(modelingDoc.objectType);
  const targetPropMap = getObjectPropertyMap(targetBundle?.document);
  const findings = detail.findings ?? [];
  const hasBlockingFindings = findings.some((f) => f.severity === 'blocking');

  function handleRequestEditClick(focusField?: string): void {
    if (!canStartEdit || !modelingDoc) {
      return;
    }
    if (!hasWritableChange) {
      onRequestChangeToEdit(modelingDoc.stableId, modelingDoc.domainId);
      return;
    }
    enterEditMode(focusField);
  }

  const activeTab = tab === 'trial' && (!canTestRun || editing) ? 'overview' : tab;
  const tabs: Array<{ id: DetailTab; label: string }> = [
    { id: 'overview', label: '概览' },
    { id: 'parameters', label: '参数与表单' },
    { id: 'conditions', label: '提交条件' },
  ];
  if (canTestRun && !editing) tabs.push({ id: 'trial', label: '试运行' });

  const hasParamDefaults =
    modelingDoc.template === 'createObject' &&
    Object.values(modelingDoc.parameters).some((p) => Boolean(p.default));
  const hasParamDescriptions = Object.values(modelingDoc.parameters).some((p) =>
    Boolean(p.description?.trim()),
  );

  return (
    <div className={styles.detailRoot} data-testid="action-detail-modeling">
      <div className={styles.detailTopBar}>
        <nav className={styles.detailNav} aria-label="行动配置">
          {tabs.map(({ id, label }) => (
            <button
              key={id}
              type="button"
              aria-current={activeTab === id ? 'page' : undefined}
              data-testid={id === 'trial' ? 'action-jump-trial-btn' : undefined}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className={styles.detailControls}>
          <StatusDot tone={statusMeta.tone} label={statusMeta.label} />
          {isDraftInChange && <StatusDot tone="info" label={`草稿 r${detail.revision}`} />}
          {!editing && savedNotice && (
            <span className={styles.savedInlineNote} role="status">{savedNotice}</span>
          )}
          {editing && isDirty && <span className={styles.unsavedInlineNote}>未保存修改</span>}
          {editing ? (
            <>
              <Button
                size="sm"
                kind="secondary"
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setConflictNotice(null);
                  setSaveError(null);
                  setFieldErrors(new Map());
                }}
              >
                取消编辑
              </Button>
              <Button
                size="sm"
                kind="primary"
                loading={saving}
                data-testid="action-save-btn"
                onClick={() => void handleSaveDraft()}
              >
                {saving ? '保存中…' : '保存草稿'}
              </Button>
            </>
          ) : (
            <>
              {executableDescription && (
                <Button
                  size="sm"
                  kind="primary"
                  data-testid="action-launch-execute-btn"
                  onClick={() => setExecuteDialogOpen(true)}
                >
                  发起行动
                </Button>
              )}
              {canStartEdit && (
                <Button
                  size="sm"
                  kind={executableDescription ? 'secondary' : 'primary'}
                  data-testid="action-edit-btn"
                  onClick={() => handleRequestEditClick()}
                >
                  编辑
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {detail.inOtherDraft && (
        <div className={styles.calloutInfo} role="status">
          另一张进行中的改动单也在修改该行动类型，发布前需合并冲突。
        </div>
      )}

      {findings.length > 0 && !editing && activeTab === 'overview' && (
        <details className={styles.checks} aria-label="草稿检查结果">
          <summary>{findings.length} 项待处理检查{hasBlockingFindings ? '，含阻断项' : ''}</summary>
          <ul className={styles.findingsList}>
            {findings.map((finding, idx) => {
              const mapped = mapActionPointerToTarget(finding.pointer);
              return (
                <li key={`${finding.pointer}-${idx}`} className={styles.findingItem}>
                  <div className={styles.findingTextGroup}>
                    <span
                      className={
                        finding.severity === 'blocking' ? styles.tagBad : styles.tagWarn
                      }
                    >
                      {finding.severity === 'blocking' ? '阻断' : '提醒'}
                    </span>
                    <span className={styles.findingField}>{mapped.label}</span>
                    <span className={styles.findingReason}>{finding.reason}</span>
                  </div>
                  {canStartEdit && (
                    <Button
                      size="sm"
                      kind="ghost"
                      onClick={() => handleRequestEditClick(finding.pointer)}
                    >
                      定位修改
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        </details>
      )}

      {editing && editorState ? (
        <div ref={editFormRef} className={styles.section} data-testid="action-edit-form">
          {conflictNotice && (
            <div className={styles.calloutBad} role="alert" data-testid="action-conflict-banner">
              <div className={styles.calloutMain}>
                <IconAlertTriangle size={15} className={styles.calloutIconBad} />
                <span>{conflictNotice.message}</span>
              </div>
              <Button
                size="sm"
                kind="secondary"
                icon={IconRefresh}
                onClick={() => void handleReloadLatestIntoEditor()}
              >
                载入最新草稿
              </Button>
            </div>
          )}

          {saveError && (
            <ErrorNotice message={saveError.message} requestId={saveError.requestId} />
          )}

          <div hidden={activeTab !== 'overview'} className={styles.actionPanel}>
            <div className={styles.formGrid}>
              <div className={cx(styles.fullSpan, styles.fieldBlock)}>
                <div className={styles.fieldLabelRow}>
                  <label htmlFor="edit-action-name" className={styles.fieldLabel}>
                    行动名称
                  </label>
                  <span className={styles.requiredBadge}>必填</span>
                </div>
                <Input
                  id="edit-action-name"
                  name="name"
                  value={editorState.name}
                  error={fieldErrors.get('name') ?? fieldErrors.get('/name')}
                  onChange={(event) => {
                    const val = event.target.value;
                    updateEditor((prev) => ({ ...prev, name: val }));
                  }}
                />
              </div>

              <div className={cx(styles.fullSpan, styles.fieldBlock)}>
                <div className={styles.fieldLabelRow}>
                  <label htmlFor="edit-action-desc" className={styles.fieldLabel}>
                    业务说明
                  </label>
                  <span className={styles.optionalBadge}>可选</span>
                </div>
                <Textarea
                  id="edit-action-desc"
                  name="description"
                  rows={2}
                  value={editorState.description}
                  error={fieldErrors.get('description')}
                  onChange={(event) => {
                    const val = event.target.value;
                    updateEditor((prev) => ({ ...prev, description: val }));
                  }}
                />
              </div>
            </div>
            <section className={styles.disclosure}>
              <button
                type="button"
                className={styles.disclosureTrigger}
                aria-expanded={editMoreOpen}
                onClick={() => setEditMoreOpen((prev) => !prev)}
              >
                <span className={styles.disclosureHeading}>
                  {editMoreOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                  <span>更多设置</span>
                </span>
                {(editorState.apiName.trim() ||
                  editorState.toolDescription.trim() ||
                  editorState.notifyRoles.length > 0) && (
                  <span className={styles.disclosureMeta}>
                    {[
                      editorState.apiName.trim() ? `API 名：${editorState.apiName.trim()}` : null,
                      editorState.toolDescription.trim() ? '已填工具说明' : null,
                      editorState.notifyRoles.length > 0
                        ? `通知 ${editorState.notifyRoles.length} 项`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                )}
              </button>
              {editMoreOpen && (
                <div className={styles.disclosureBody}>
                  <div className={styles.fieldBlock}>
                    <div className={styles.fieldLabelRow}>
                      <label htmlFor="edit-action-api" className={styles.fieldLabel}>
                        API 名
                      </label>
                      <span className={styles.requiredBadge}>必填</span>
                    </div>
                    <Input
                      id="edit-action-api"
                      name="apiName"
                      monospace
                      value={editorState.apiName}
                      error={
                        fieldErrors.get('apiName') ??
                        fieldErrors.get('/apiName') ??
                        (editorState.apiName.trim()
                          ? validateActionApiName(editorState.apiName) ?? editApiServerError
                          : undefined)
                      }
                      onChange={(event) => {
                        const val = event.target.value;
                        updateEditor((prev) => ({ ...prev, apiName: val }));
                        if (apiCheckTimerRef.current !== null) {
                          window.clearTimeout(apiCheckTimerRef.current);
                        }
                        apiCheckTimerRef.current = window.setTimeout(() => {
                          apiCheckTimerRef.current = null;
                          setDebouncedApiName(val);
                        }, 250);
                      }}
                    />
                  </div>

                  <div className={styles.fieldBlock}>
                    <div className={styles.fieldLabelRow}>
                      <label htmlFor="edit-action-tool-desc" className={styles.fieldLabel}>
                        Agent 工具说明
                      </label>
                      <span className={styles.optionalBadge}>可选</span>
                    </div>
                    <Textarea
                      id="edit-action-tool-desc"
                      name="toolDescription"
                      rows={2}
                      placeholder="留空沿用业务说明"
                      value={editorState.toolDescription}
                      error={fieldErrors.get('toolDescription')}
                      onChange={(event) => {
                        const val = event.target.value;
                        updateEditor((prev) => ({ ...prev, toolDescription: val }));
                      }}
                    />
                  </div>

                  <div className={styles.roleGroup}>
                    <div className={styles.fieldLabelRow}>
                      <span className={styles.fieldLabel}>生效后站内通知</span>
                      <span className={styles.optionalBadge}>可选</span>
                    </div>
                    <div className={styles.checkboxRow}>
                      {ROLE_OPTIONS.map((role) => (
                        <label key={role} className={styles.checkboxLabel}>
                          <input
                            type="checkbox"
                            checked={editorState.notifyRoles.includes(role)}
                            onChange={() =>
                              updateEditor((prev) => {
                                const exists = prev.notifyRoles.includes(role);
                                return {
                                  ...prev,
                                  notifyRoles: exists
                                    ? prev.notifyRoles.filter((r) => r !== role)
                                    : [...prev.notifyRoles, role],
                                };
                              })
                            }
                          />
                          <span>{ACTION_ROLE_LABELS[role]}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </section>
          </div>
          <div hidden={activeTab !== 'parameters'} className={styles.formSplit}>
            {targetBundle ? (
              <ActionParametersEditor
                mode="edit"
                template={editorState.template}
                targetBundle={targetBundle}
                objectsById={objectsById}
                parameters={editorState.parameters}
                submitTime={editorState.submitTime}
                fieldErrors={fieldErrors}
                onChange={(nextParams, nextSubmitTime) =>
                  updateEditor((prev) => ({
                    ...prev,
                    parameters: nextParams,
                    submitTime: nextSubmitTime,
                  }))
                }
              />
            ) : refsQuery.isPending ? (
              <div className={styles.loadingBox} role="status">
                正在读取目标对象属性…
              </div>
            ) : (
              <span className={styles.fieldError}>未能读取目标对象类型定义。</span>
            )}
            <ActionFormPreview action={editorState} objects={objectsById} />
          </div>
          <div hidden={activeTab !== 'conditions'} className={styles.actionPanel}>
            <div className={cx(styles.fullSpan, styles.roleGroup)}>
              <span className={styles.fieldLabel}>本组可提交角色</span>
              <div className={styles.checkboxRow}>
                {ROLE_OPTIONS.map((role) => (
                  <label key={role} className={styles.checkboxLabel}>
                    <input
                      type="checkbox"
                      name="submitRoles"
                      checked={editorState.submitRoles.includes(role)}
                      onChange={() =>
                        updateEditor((prev) => {
                          const exists = prev.submitRoles.includes(role);
                          return {
                            ...prev,
                            submitRoles: exists
                              ? prev.submitRoles.filter((r) => r !== role)
                              : [...prev.submitRoles, role],
                          };
                        })
                      }
                    />
                    <span>{ACTION_ROLE_LABELS[role]}</span>
                  </label>
                ))}
              </div>
              {!isPublicActionDomain && (
                <span className={styles.fieldHint}>分组负责人和管理员始终可提交。</span>
              )}
            </div>
            <ActionConditionsEditor
              parameters={editorState.parameters}
              targetObj={targetBundle?.document}
              objectsById={objectsById}
              conditions={editorState.conditions}
              onAllocateId={allocateNextConditionId}
              fieldErrors={fieldErrors}
              onChange={(nextConds) =>
                updateEditor((prev) => ({
                  ...prev,
                  conditions: nextConds,
                }))
              }
            />
          </div>
        </div>
      ) : (
        <>
          {activeTab === 'overview' && (
            <ActionOverview
              action={modelingDoc}
              targetName={detail.objectTypeName}
              effect={detail.effect}
              version={detail.version}
              conditionVersion={detail.conditionVersion}
              objects={objectsById}
              onOpenParameters={() => setTab('parameters')}
              onOpenConditions={() => setTab('conditions')}
            />
          )}
          <div hidden={activeTab !== 'parameters'} className={styles.formSplit}>
            <section className={styles.section}>
              <div className={styles.sectionTitleGroup}>
                <h3 className={styles.sectionTitle}>参数与提交时刻</h3>
                <span className={styles.sectionCount}>
                  {Object.keys(modelingDoc.parameters).length} 个参数
                  {modelingDoc.submitTime.length > 0
                    ? ` · ${modelingDoc.submitTime.length} 项提交时刻`
                    : ''}
                </span>
              </div>

              <div className={styles.detailTableScroller}>
                <table className={styles.detailTable} aria-label="行动参数列表">
                  <thead>
                    <tr>
                      <th className={styles.colParam}>参数</th>
                      <th className={styles.colNoWrap}>种类</th>
                      <th className={styles.colNoWrap}>写入属性</th>
                      <th className={styles.colNoWrap}>必填</th>
                      {hasParamDefaults && <th className={styles.colDefault}>默认值</th>}
                      {hasParamDescriptions && <th className={styles.colDesc}>说明</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(modelingDoc.parameters).map(([paramKey, param]) => {
                      const prop = param.property ? targetPropMap.get(param.property) : undefined;
                      const refObjName = param.object?.objectType
                        ? objectsById.get(param.object.objectType)?.document.name
                        : undefined;
                      return (
                        <tr key={paramKey}>
                          <td className={styles.colParam}>
                            <div className={styles.nameCellInner}>
                              <span className={styles.noBreakText}>{param.name}</span>
                              <code className={styles.subMono}>{paramKey}</code>
                            </div>
                          </td>
                          <td className={styles.colNoWrap}>
                            {param.target ? (
                              <span className={styles.tagAccent}>目标对象</span>
                            ) : param.object?.objectType ? (
                              <span className={styles.tagAccent}>
                                对象参数{refObjName ? ` · ${refObjName}` : ''}
                              </span>
                            ) : (
                              <span className={styles.tagNeutral}>
                                值参数
                                {prop?.baseType ? ` · ${BASE_TYPE_LABELS[prop.baseType]}` : ''}
                              </span>
                            )}
                          </td>
                          <td className={cx(styles.cellMuted, styles.colNoWrap)}>
                            {param.target ? '—' : prop?.name || prop?.apiName || '—'}
                          </td>
                          <td className={styles.colNoWrap}>{param.required ? '是' : '否'}</td>
                          {hasParamDefaults && (
                            <td className={cx(styles.cellMuted, styles.colDefault)}>
                              {formatParameterDefaultSummary(param, modelingDoc, objectsById)}
                            </td>
                          )}
                          {hasParamDescriptions && (
                            <td className={cx(styles.cellMuted, styles.colDesc)}>
                              {param.description || '—'}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                    {modelingDoc.submitTime.map((propId) => {
                      const prop = targetPropMap.get(propId);
                      return (
                        <tr key={`st-${propId}`}>
                          <td className={styles.colParam}>
                            <div className={styles.nameCellInner}>
                              <span className={styles.noBreakText}>
                                {prop?.name || '时间属性'}
                              </span>
                              {prop?.apiName && (
                                <code className={styles.subMono}>{prop.apiName}</code>
                              )}
                            </div>
                          </td>
                          <td className={styles.colNoWrap}>
                            <span className={styles.tagOk}>提交时刻</span>
                          </td>
                          <td className={cx(styles.cellMuted, styles.colNoWrap)}>
                            {prop?.name || prop?.apiName || '—'}
                          </td>
                          <td className={styles.colNoWrap}>自动写入</td>
                          {hasParamDefaults && (
                            <td className={cx(styles.cellMuted, styles.colDefault)}>—</td>
                          )}
                          {hasParamDescriptions && (
                            <td className={cx(styles.cellMuted, styles.colDesc)}>—</td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
            <ActionFormPreview action={savedActionDraftToEditorState(modelingDoc)} objects={objectsById} />
          </div>
          <section className={styles.actionPanel} hidden={activeTab !== 'conditions'}>
            <dl className={styles.facts}>
              <dt>谁能提交</dt>
              <dd>{formatActionRolesSummary(modelingDoc.submitRoles, { isPublicDomain: isPublicActionDomain })}</dd>
            </dl>
            <div className={styles.sectionTitleGroup}>
              <h3 className={styles.sectionTitle}>提交条件</h3>
              <span className={styles.sectionCount}>{modelingDoc.conditions.length} 条</span>
            </div>
            {modelingDoc.conditions.length === 0 ? (
              <span className={styles.fieldHint}>尚未设置提交条件。</span>
            ) : (
              <ol className={styles.conditionReadList}>
                {modelingDoc.conditions.map((cond, idx) => (
                  <li
                    key={cond.id}
                    data-condition-id={cond.id}
                    className={styles.conditionReadItem}
                  >
                    <div className={styles.conditionReadMain}>
                      <div className={styles.conditionExprLine}>
                        <span className={styles.conditionIndex}>{idx + 1}</span>
                        <span>{formatConditionReadable(cond, modelingDoc, objectsById)}</span>
                      </div>
                      <span className={styles.conditionMsg}>{cond.message}</span>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
          {canTestRun && (
            <div hidden={activeTab !== 'trial'}>
              <ActionTrialRunSection
                document={modelingDoc}
                changeId={verifiedChangeId}
                changeRevision={detail.changeRevision}
                detailRevision={detail.revision}
                hasBlockingFindings={hasBlockingFindings}
                objectsById={objectsById}
                onReloadAction={() => void detailQuery.refetch()}
              />
            </div>
          )}
        </>
      )}

      <ActionExecuteDialog
        open={executeDialogOpen && Boolean(executableDescription)}
        onOpenChange={setExecuteDialogOpen}
        description={executableDescription}
        ontology={ontology}
        businessTimezone={businessTimezone}
        scopeKey={executeScopeKey}
        requestClient={requestClient}
      />
    </div>
  );
}
