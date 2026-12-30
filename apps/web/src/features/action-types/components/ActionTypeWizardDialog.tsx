// 新建行动类型四步向导：沿用原型左步进栏布局，自动沿用分组/对象并生成名称与 API 名，低频项与条件按需展开，权限显式决定。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type KeyboardEvent,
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
import {
  type ActionDraftReceipt,
  buildActionObjectBundleQueryKey,
  buildActionObjectCatalogQueryKey,
  buildActionTypeReferencesQueryKey,
  checkActionTypeName,
  createActionTypeDraft,
  type DefinitionPage,
  fetchActionTypeReferences,
  fetchResolvedActionObjectBundle,
  invalidateActionTypeQueries,
  listVisibleObjectTypes,
  type ResolvedActionObjectBundle,
} from '../../../shared/api/actionTypes';
import { resolveDomainName } from '../../../shared/api/changes';
import { useObjectWizardDraft } from '../../../shared/links';
import { buildDefinitionNameCheckQueryKey } from '../../../shared/api/definitions';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
  parseProblem,
} from '../../../shared/api/requests';
import {
  Button,
  cx,
  Dialog,
  ErrorNotice,
  focusFieldInContainer,
  GAction,
  GObject,
  GSearch,
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  Input,
  Select,
  type SelectOption,
  Textarea,
} from '../../../shared/ui';
import {
  ACTION_ROLE_LABELS,
  ACTION_TEMPLATE_LABELS,
  type ActionEditorState,
  type ActionRole,
  type ActionTemplateKind,
  allocateConditionId,
  buildEffectPreviewSummary,
  buildInitialParametersForObject,
  checkObjectEligibilityForTemplate,
  classifyObjectProperties,
  formatActionRolesSummary,
  formatNotifyRolesSummary,
  mapActionPointerToTarget,
  resolveActionFieldNameForEditor,
  serializeEditorStateToDraft,
  suggestActionApiName,
  suggestActionDisplayName,
  validateActionApiName,
} from '../model/actionModel';
import { VisualMark } from '../../../shared/visuals';
import { ActionFormPreview } from './ActionFormPreview';
import { ActionConditionsEditor } from './ActionConditionsEditor';
import { ActionParametersEditor } from './ActionParametersEditor';
import styles from '../ActionTypesPage.module.css';

export interface ActionTypeWizardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  domainId: string;
  /** 从上下文沿用的预选对象类型稳定 ID（可选）。 */
  initialObjectTypeId?: string | null;
  onCommitted: (receipt: ActionDraftReceipt) => void;
}

type WizardStepId = 'template' | 'target' | 'meta' | 'confirm';
type SubmitRolesScope = 'undecided' | 'ownersOnly' | 'roles';

interface WizardStepMeta {
  readonly id: WizardStepId;
  readonly label: string;
  readonly heading: (template: ActionTemplateKind) => string;
}

const WIZARD_STEPS: readonly WizardStepMeta[] = [
  {
    id: 'template',
    label: '行动与对象',
    heading: () => '这个行动做什么？',
  },
  {
    id: 'target',
    label: '属性映射',
    heading: (template) =>
      template === 'createObject' ? '新建时填写哪些属性？' : '修改哪些属性？',
  },
  {
    id: 'meta',
    label: '命名与权限',
    heading: () => '命名与提交权限',
  },
  {
    id: 'confirm',
    label: '确认',
    heading: () => '确认行动配置',
  },
];

const OBJECT_CATALOG_PAGE_SIZE = 15;
const ALL_VISIBLE_DOMAINS = '__all_visible__';
const ROLE_OPTIONS: readonly ActionRole[] = ['businessUser', 'modeler'];
const MAX_AUTO_API_SUFFIX = 8;

function createEmptyEditorState(domainId: string, objectType = ''): ActionEditorState {
  return {
    domainId,
    template: 'createObject',
    objectType,
    name: '',
    apiName: '',
    description: '',
    toolDescription: '',
    submitRoles: [],
    notifyRoles: [],
    parameters: [],
    submitTime: [],
    conditions: [],
    preserved: {},
  };
}

/** 渲染新建行动类型四步向导；前后切换保活所有已填输入，提交前完成本地与服务端校验。 */
export function ActionTypeWizardDialog({
  open,
  onOpenChange,
  domainId,
  initialObjectTypeId = null,
  onCommitted,
}: ActionTypeWizardDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const workspace = useWorkspace();
  const writableChange = useWritableChange();

  const objectDraft = useObjectWizardDraft(domainId, open);
  const changeId = writableChange?.id ?? objectDraft.selected?.id ?? null;
  const targetDomain = useMemo(
    () => session.domains.find((d) => d.id === domainId) ?? null,
    [session.domains, domainId],
  );
  const isPublicTargetDomain = Boolean(targetDomain?.isPublic);
  const domainName = resolveDomainName(session.domains, domainId);

  const [activeStepId, setActiveStepId] = useState<WizardStepId>('template');
  const [editorState, setEditorState] = useState<ActionEditorState>(() =>
    createEmptyEditorState(domainId, initialObjectTypeId ?? ''),
  );
  const [submitRolesScope, setSubmitRolesScope] = useState<SubmitRolesScope>('undecided');

  // 自动推导与用户手改追踪：未手改前按对象与修改字段自动生成，手改后绝不覆盖
  const [userEditedName, setUserEditedName] = useState(false);
  const [userEditedApiName, setUserEditedApiName] = useState(false);
  const [autoApiSuffix, setAutoApiSuffix] = useState(1);
  const [pickerExpanded, setPickerExpanded] = useState(!initialObjectTypeId);
  const [conditionsOpen, setConditionsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);

  // Step 1 对象选择器筛选与分页状态（默认沿用当前所属分组）
  const [objectSearchInput, setObjectSearchInput] = useState('');
  const [appliedObjectSearch, setAppliedObjectSearch] = useState('');
  const [objectDomainFilter, setObjectDomainFilter] = useState<string>(() =>
    targetDomain ? domainId : ALL_VISIBLE_DOMAINS,
  );
  const [objectCursors, setObjectCursors] = useState<ReadonlyArray<string | undefined>>([
    undefined,
  ]);
  const [objectPageIndex, setObjectPageIndex] = useState(0);
  const searchTimerRef = useRef<number | null>(null);

  // Step 3 API 名查重防抖
  const [debouncedApiName, setDebouncedApiName] = useState('');
  const apiCheckTimerRef = useRef<number | null>(null);

  // 提交状态、幂等键与字段错误
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<{ message: string; requestId?: string } | null>(
    null,
  );
  const [fieldErrors, setFieldErrors] = useState<ReadonlyMap<string, string>>(() => new Map());

  const idempotencyKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const initializedObjectKeyRef = useRef<string>('');
  const userPickedTemplateRef = useRef(false);
  const usedConditionIdsRef = useRef<Set<string>>(new Set());
  const sidebarRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusFieldRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      idempotencyKeyRef.current = null;
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
      }
      if (apiCheckTimerRef.current !== null) {
        window.clearTimeout(apiCheckTimerRef.current);
      }
    };
  }, []);

  const hasTargetInSession = Boolean(targetDomain);
  // 打开时按目标所属分组与上下文对象重置状态
  useEffect(() => {
    if (!open) {
      return;
    }
    const carryObject = initialObjectTypeId?.trim() || '';
    setActiveStepId('template');
    setEditorState(createEmptyEditorState(domainId, carryObject));
    setSubmitRolesScope('undecided');
    setUserEditedName(false);
    setUserEditedApiName(false);
    setAutoApiSuffix(1);
    setPickerExpanded(!carryObject);
    setConditionsOpen(false);
    setMoreOpen(false);
    setObjectSearchInput('');
    setAppliedObjectSearch('');
    setObjectDomainFilter(hasTargetInSession ? domainId : ALL_VISIBLE_DOMAINS);
    setObjectCursors([undefined]);
    setObjectPageIndex(0);
    setDebouncedApiName('');
    setSubmitting(false);
    setSubmitError(null);
    setFieldErrors(new Map());
    idempotencyKeyRef.current = null;
    initializedObjectKeyRef.current = '';
    userPickedTemplateRef.current = false;
    usedConditionIdsRef.current = new Set();
    pendingFocusFieldRef.current = null;
  }, [open, domainId, initialObjectTypeId, hasTargetInSession]);

  const currentObjectCursor = objectCursors[objectPageIndex] ?? null;
  useEffect(() => {
    setObjectCursors([undefined]);
    setObjectPageIndex(0);
  }, [changeId]);
  const catalogDomainId =
    objectDomainFilter === ALL_VISIBLE_DOMAINS ? null : objectDomainFilter;

  const objectCatalogQueryKey = useMemo(
    () =>
      buildActionObjectCatalogQueryKey(
        workspace.queryScope,
        {
          changeId,
          domainId: catalogDomainId,
          q: appliedObjectSearch,
          cursor: currentObjectCursor,
          pageSize: OBJECT_CATALOG_PAGE_SIZE,
        },
        { domainScope: workspace.selectedDomainValue },
      ),
    [
      workspace.queryScope,
      workspace.selectedDomainValue,
      changeId,
      catalogDomainId,
      appliedObjectSearch,
      currentObjectCursor,
    ],
  );

  const objectCatalogQuery = useQuery<DefinitionPage>({
    queryKey: objectCatalogQueryKey,
    enabled: open,
    refetchOnWindowFocus: 'always',
    staleTime: 0,
    queryFn: ({ signal }) =>
      listVisibleObjectTypes(
        requestClient,
        {
          change: changeId,
          domainId: catalogDomainId,
          q: appliedObjectSearch || undefined,
          cursor: currentObjectCursor,
          pageSize: OBJECT_CATALOG_PAGE_SIZE,
        },
        signal,
      ),
  });

  // 选中目标对象类型后按需读取其属性、主键、厂属性与外键链接
  const targetBundleQueryKey = useMemo(
    () =>
      buildActionObjectBundleQueryKey(
        workspace.queryScope,
        editorState.objectType || '__none__',
        changeId,
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, editorState.objectType, changeId],
  );

  const targetBundleQuery = useQuery<ResolvedActionObjectBundle | null>({
    queryKey: targetBundleQueryKey,
    enabled: open && Boolean(editorState.objectType),
    staleTime: 0,
    queryFn: ({ signal }) =>
      fetchResolvedActionObjectBundle(requestClient, editorState.objectType, {
        changeId,
        currentRelease: sessionState.currentRelease,
        signal,
      }),
  });

  const targetBundle = targetBundleQuery.data ?? null;

  // 若目标对象有非 1:1 外键指向其他对象，按需拉取关联对象属性以支持新建模板“取其他对象属性”默认值
  const fkTargetObjectIds = useMemo(() => {
    if (!targetBundle) {
      return [];
    }
    const ids = new Set<string>();
    for (const info of targetBundle.foreignKeyLinks.values()) {
      if (!info.isOneToOne && info.fromObjectTypeId !== targetBundle.id) {
        ids.add(info.fromObjectTypeId);
      }
    }
    return Array.from(ids).sort();
  }, [targetBundle]);

  const fkRefsQueryKey = useMemo(
    () =>
      buildActionTypeReferencesQueryKey(
        workspace.queryScope,
        fkTargetObjectIds,
        changeId,
        { domainScope: workspace.selectedDomainValue },
      ),
    [workspace.queryScope, workspace.selectedDomainValue, fkTargetObjectIds, changeId],
  );

  const fkRefsQuery = useQuery({
    queryKey: fkRefsQueryKey,
    enabled: open && fkTargetObjectIds.length > 0,
    staleTime: 0,
    queryFn: ({ signal }) =>
      fetchActionTypeReferences(requestClient, fkTargetObjectIds, {
        changeId,
        currentRelease: sessionState.currentRelease,
        signal,
      }),
  });

  const objectsById = useMemo(() => {
    const map = new Map<string, ResolvedActionObjectBundle>();
    if (fkRefsQuery.data) {
      for (const [id, bundle] of fkRefsQuery.data.objects.entries()) {
        map.set(id, bundle);
      }
    }
    if (targetBundle) {
      map.set(targetBundle.id, targetBundle);
    }
    return map;
  }, [fkRefsQuery.data, targetBundle]);

  const targetEligibility = useMemo(() => {
    if (!targetBundle) {
      return null;
    }
    return checkObjectEligibilityForTemplate(
      targetBundle.document,
      targetBundle.foreignKeyLinks,
      editorState.template,
    );
  }, [targetBundle, editorState.template]);

  const alternateTemplate: ActionTemplateKind =
    editorState.template === 'createObject' ? 'modifyObject' : 'createObject';
  const alternateEligibility = useMemo(() => {
    if (!targetBundle) {
      return null;
    }
    return checkObjectEligibilityForTemplate(
      targetBundle.document,
      targetBundle.foreignKeyLinks,
      alternateTemplate,
    );
  }, [targetBundle, alternateTemplate]);

  // 沿用上下文预选对象时，若对象仅适用于修改模板且用户未主动改过模板，自动切换至修改对象
  useEffect(() => {
    if (
      !open ||
      !initialObjectTypeId ||
      userPickedTemplateRef.current ||
      !targetBundle ||
      !targetEligibility ||
      targetEligibility.eligible ||
      !alternateEligibility?.eligible
    ) {
      return;
    }
    initializedObjectKeyRef.current = '';
    setEditorState((prev) => ({
      ...prev,
      template: alternateTemplate,
      parameters: [],
      submitTime: [],
      conditions: [],
    }));
  }, [
    open,
    initialObjectTypeId,
    targetBundle,
    targetEligibility,
    alternateEligibility?.eligible,
    alternateTemplate,
  ]);

  // 目标对象包加载完成且属于新的“(模板, 对象)”组合时，自动初始化默认参数与提交时刻
  useEffect(() => {
    if (!open || !targetBundle || !targetEligibility?.eligible) {
      return;
    }
    const comboKey = `${editorState.template}::${targetBundle.id}`;
    if (initializedObjectKeyRef.current === comboKey) {
      return;
    }
    initializedObjectKeyRef.current = comboKey;
    const initial = buildInitialParametersForObject(editorState.template, targetBundle);
    setEditorState((prev) => ({
      ...prev,
      parameters: initial.parameters,
      submitTime: initial.submitTime,
    }));
  }, [open, targetBundle, targetEligibility?.eligible, editorState.template]);

  // 根据所选对象与修改字段推导未手改的行动名称与 API 名
  const writablePropertyApiNames = useMemo(() => {
    if (!targetBundle) {
      return [];
    }
    const propById = new Map(
      (targetBundle.document.properties ?? [])
        .filter((p) => Boolean(p.stableId))
        .map((p) => [p.stableId as string, p.apiName]),
    );
    const names: Array<string | undefined> = [];
    for (const param of editorState.parameters) {
      if (param.kind === 'target') {
        continue;
      }
      names.push(param.propertyId ? propById.get(param.propertyId) ?? param.apiName : param.apiName);
    }
    for (const stId of editorState.submitTime) {
      names.push(propById.get(stId));
    }
    return names;
  }, [targetBundle, editorState.parameters, editorState.submitTime]);

  const suggestedName = useMemo(
    () =>
      suggestActionDisplayName(
        editorState.template,
        targetBundle?.document.name || targetBundle?.document.apiName,
      ),
    [editorState.template, targetBundle?.document.name, targetBundle?.document.apiName],
  );

  const suggestedApiName = useMemo(() => {
    if (!targetBundle) {
      return '';
    }
    return suggestActionApiName({
      template: editorState.template,
      targetObjApiName: targetBundle.document.apiName,
      writablePropertyApiNames,
      displayName: userEditedName ? editorState.name : undefined,
      suffix: autoApiSuffix,
    });
  }, [
    targetBundle,
    editorState.template,
    writablePropertyApiNames,
    userEditedName,
    editorState.name,
    autoApiSuffix,
  ]);

  useEffect(() => {
    if (!open || !targetBundle) {
      return;
    }
    setEditorState((prev) => {
      const nextName = userEditedName ? prev.name : suggestedName;
      const nextApi = userEditedApiName ? prev.apiName : suggestedApiName;
      if (prev.name === nextName && prev.apiName === nextApi) {
        return prev;
      }
      return {
        ...prev,
        name: nextName,
        apiName: nextApi,
      };
    });
  }, [open, targetBundle, userEditedName, userEditedApiName, suggestedName, suggestedApiName]);

  // 自动生成的 API 名同步给查重查询
  useEffect(() => {
    if (!open || userEditedApiName) {
      return;
    }
    if (suggestedApiName && suggestedApiName !== debouncedApiName) {
      setDebouncedApiName(suggestedApiName);
    }
  }, [open, userEditedApiName, suggestedApiName, debouncedApiName]);

  // API 名实时查重
  const trimmedApiName = debouncedApiName.trim();
  const localApiNameFormatError = editorState.apiName.trim()
    ? validateActionApiName(editorState.apiName)
    : null;
  const shouldCheckApiName =
    open &&
    Boolean(changeId) &&
    Boolean(trimmedApiName) &&
    validateActionApiName(trimmedApiName) === null;

  const nameCheckQuery = useQuery({
    queryKey: buildDefinitionNameCheckQueryKey(
      workspace.queryScope,
      { change: changeId ?? '', apiName: trimmedApiName },
      { domainScope: workspace.selectedDomainValue },
    ),
    enabled: shouldCheckApiName,
    staleTime: 0,
    queryFn: ({ signal }) =>
      checkActionTypeName(
        requestClient,
        { change: changeId as string, apiName: trimmedApiName },
        signal,
      ),
  });

  // 自动生成的 API 名若重名，自动递增后缀避让，无需业务人员手改技术标识
  useEffect(() => {
    if (
      !open ||
      userEditedApiName ||
      !shouldCheckApiName ||
      trimmedApiName !== editorState.apiName.trim() ||
      nameCheckQuery.data?.result !== 'taken'
    ) {
      return;
    }
    if (autoApiSuffix < MAX_AUTO_API_SUFFIX) {
      setAutoApiSuffix((prev) => prev + 1);
    } else {
      setMoreOpen(true);
    }
  }, [
    open,
    userEditedApiName,
    shouldCheckApiName,
    trimmedApiName,
    editorState.apiName,
    nameCheckQuery.data?.result,
    autoApiSuffix,
  ]);

  const apiNameServerNote = useMemo<{ error?: string; hint?: string }>(() => {
    if (!shouldCheckApiName || !nameCheckQuery.data) {
      return {};
    }
    const result = nameCheckQuery.data.result;
    if (result === 'taken') {
      return { error: '该 API 名已被占用，请修改。' };
    }
    if (result === 'invalid') {
      return { error: 'API 名格式不符合要求。' };
    }
    if (result === 'otherDraft') {
      return { hint: '另一张草稿改动单也在使用此 API 名。' };
    }
    return {};
  }, [shouldCheckApiName, nameCheckQuery.data]);

  const domainFilterOptions = useMemo<SelectOption<string>[]>(
    () => [
      { value: ALL_VISIBLE_DOMAINS, label: '全部分组' },
      ...session.domains.map((d) => ({
        value: d.id,
        label: d.name,
        description: d.isPublic ? '公共分组' : undefined,
      })),
    ],
    [session.domains],
  );

  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [activeStepId]);

  // 切步或同页校验后执行待聚焦字段定位
  useEffect(() => {
    if (!open || !pendingFocusFieldRef.current) {
      return;
    }
    const targetField = pendingFocusFieldRef.current;
    pendingFocusFieldRef.current = null;
    const frameId = window.requestAnimationFrame(() => {
      const activePanel = bodyRef.current?.querySelector<HTMLElement>(
        `[data-step-panel="${activeStepId}"]`,
      );
      if (activePanel) {
        focusFieldInContainer(activePanel, targetField);
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [open, activeStepId, moreOpen, conditionsOpen, focusSeq]);

  const jumpToField = useCallback((stepId: WizardStepId, fieldName: string) => {
    if (stepId === 'meta') {
      if (
        fieldName === 'apiName' ||
        fieldName === 'toolDescription' ||
        fieldName === 'notifyRoles'
      ) {
        setMoreOpen(true);
      }
      if (fieldName.startsWith('cond-') || fieldName === 'conditions') {
        setConditionsOpen(true);
      }
    }
    if (stepId === 'target' && fieldName === 'objectType') {
      setPickerExpanded(true);
    }
    pendingFocusFieldRef.current = fieldName;
    setActiveStepId(fieldName === 'objectType' ? 'template' : stepId);
    setFocusSeq((prev) => prev + 1);
  }, []);

  const allocateNextConditionId = useCallback((): string => {
    const id = allocateConditionId(usedConditionIdsRef.current);
    usedConditionIdsRef.current.add(id);
    return id;
  }, []);

  function handleSelectTemplate(nextTemplate: ActionTemplateKind): void {
    userPickedTemplateRef.current = true;
    if (nextTemplate === editorState.template) {
      return;
    }
    initializedObjectKeyRef.current = '';
    setAutoApiSuffix(1);
    setFieldErrors(new Map());
    setSubmitError(null);
    setEditorState((prev) => ({
      ...prev,
      template: nextTemplate,
      parameters: [],
      submitTime: [],
      conditions: [],
    }));
  }

  function handleSelectObjectType(objectTypeId: string): void {
    if (objectTypeId === editorState.objectType) {
      setPickerExpanded(false);
      return;
    }
    initializedObjectKeyRef.current = '';
    setAutoApiSuffix(1);
    setFieldErrors(new Map());
    setSubmitError(null);
    setPickerExpanded(false);
    setEditorState((prev) => ({
      ...prev,
      objectType: objectTypeId,
      parameters: [],
      submitTime: [],
      conditions: [],
    }));
  }

  function handleSelectOwnersOnlySubmit(): void {
    setFieldErrors((prev) => {
      if (!prev.has('submitRoles')) {
        return prev;
      }
      const next = new Map(prev);
      next.delete('submitRoles');
      return next;
    });
    setSubmitRolesScope((prev) => (prev === 'ownersOnly' ? 'undecided' : 'ownersOnly'));
    setEditorState((prev) => ({ ...prev, submitRoles: [] }));
  }

  function handleToggleSubmitRole(role: ActionRole): void {
    setFieldErrors((prev) => {
      if (!prev.has('submitRoles')) {
        return prev;
      }
      const next = new Map(prev);
      next.delete('submitRoles');
      return next;
    });
    const exists = editorState.submitRoles.includes(role);
    const nextRoles = exists
      ? editorState.submitRoles.filter((r) => r !== role)
      : [...editorState.submitRoles, role];
    setSubmitRolesScope(nextRoles.length > 0 ? 'roles' : 'undecided');
    setEditorState((prev) => ({ ...prev, submitRoles: nextRoles }));
  }

  function toggleNotifyRole(role: ActionRole): void {
    setEditorState((prev) => {
      const exists = prev.notifyRoles.includes(role);
      return {
        ...prev,
        notifyRoles: exists
          ? prev.notifyRoles.filter((r) => r !== role)
          : [...prev.notifyRoles, role],
      };
    });
  }

  const isSubmitRolesDecided =
    submitRolesScope === 'ownersOnly' ||
    (submitRolesScope === 'roles' && editorState.submitRoles.length > 0);

  // 计算当前未覆盖的新建必填属性，用于分步校验与确认页直达
  const uncoveredCreateRequired = useMemo(() => {
    if (editorState.template !== 'createObject' || !targetBundle || !targetEligibility?.eligible) {
      return [];
    }
    const classified = classifyObjectProperties(
      targetBundle.document,
      targetBundle.foreignKeyLinks,
      'createObject',
    );
    const submitSet = new Set(editorState.submitTime);
    const paramByProp = new Map(
      editorState.parameters
        .filter((p) => p.kind !== 'target' && p.propertyId)
        .map((p) => [p.propertyId as string, p]),
    );
    return classified.filter((item) => {
      if (!item.mustCoverInCreate || !item.writable) {
        return false;
      }
      if (submitSet.has(item.stableId)) {
        return false;
      }
      const param = paramByProp.get(item.stableId);
      return !param || !param.required;
    });
  }, [editorState.template, editorState.submitTime, editorState.parameters, targetBundle, targetEligibility?.eligible]);

  const writableSelectedCount =
    editorState.parameters.filter((p) => p.kind !== 'target').length +
    editorState.submitTime.length;

  const stepIndex = Math.max(
    0,
    WIZARD_STEPS.findIndex((item) => item.id === activeStepId),
  );
  const activeStepMeta = WIZARD_STEPS[stepIndex] ?? WIZARD_STEPS[0];

  function validateStepBeforeAdvance(stepId: WizardStepId): boolean {
    if (stepId === 'template' || stepId === 'target') {
      if (!editorState.objectType || !targetBundle) {
        setFieldErrors(new Map([['objectType', '请先选择目标对象类型。']]));
        setPickerExpanded(true);
        jumpToField('target', 'objectType');
        return false;
      }
      if (targetEligibility && !targetEligibility.eligible) {
        setFieldErrors(new Map([['objectType', targetEligibility.reason ?? '所选对象类型不适用当前模板。']]));
        return false;
      }
      if (stepId === 'template') return true;
      if (editorState.template === 'modifyObject' && writableSelectedCount === 0) {
        setFieldErrors(new Map([['parameters', '请至少选择一个要修改的属性。']]));
        return false;
      }
      if (uncoveredCreateRequired.length > 0) {
        setFieldErrors(
          new Map([
            [
              'parameters',
              `请补齐必填来源：${uncoveredCreateRequired.map((i) => i.name).join('、')}。`,
            ],
          ]),
        );
        return false;
      }
      const check = serializeEditorStateToDraft(editorState, objectsById, {
        includeStableId: false,
      });
      if (!check.ok) {
        const targetIssues = check.issues.filter((i) => i.stepId === 'target');
        if (targetIssues.length > 0) {
          const nextErrors = new Map<string, string>();
          for (const issue of targetIssues) {
            nextErrors.set(issue.fieldName, issue.message);
            nextErrors.set(issue.pointer, issue.message);
          }
          setFieldErrors(nextErrors);
          const first = targetIssues[0];
          if (first) {
            jumpToField('target', first.fieldName);
          }
          return false;
        }
      }
      setFieldErrors(new Map());
      return true;
    }

    if (stepId === 'meta') {
      const nextErrors = new Map<string, string>();
      let firstField: string | null = null;

      if (!editorState.name.trim()) {
        nextErrors.set('name', '请填写行动名称。');
        firstField = firstField ?? 'name';
      }
      if (!isSubmitRolesDecided) {
        nextErrors.set('submitRoles', '请明确选择可提交权限。');
        firstField = firstField ?? 'submitRoles';
      }
      const apiErr = validateActionApiName(editorState.apiName);
      if (apiErr) {
        nextErrors.set('apiName', apiErr);
        firstField = firstField ?? 'apiName';
      } else if (nameCheckQuery.data?.result === 'taken') {
        nextErrors.set('apiName', '该 API 名已被占用，请修改。');
        firstField = firstField ?? 'apiName';
      }

      if (editorState.conditions.length > 0) {
        const check = serializeEditorStateToDraft(editorState, objectsById, {
          includeStableId: false,
        });
        if (!check.ok) {
          for (const issue of check.issues) {
            if (issue.pointer.startsWith('/conditions')) {
              nextErrors.set(issue.fieldName, issue.message);
              nextErrors.set(issue.pointer, issue.message);
              firstField = firstField ?? issue.fieldName;
            }
          }
        }
      }

      if (nextErrors.size > 0) {
        setFieldErrors(nextErrors);
        if (firstField) {
          jumpToField('meta', firstField);
        }
        return false;
      }
      setFieldErrors(new Map());
      return true;
    }

    return true;
  }

  function handleNextStep(): void {
    if (!validateStepBeforeAdvance(activeStepId)) {
      return;
    }
    const next = WIZARD_STEPS[stepIndex + 1];
    if (next) {
      setActiveStepId(next.id);
    }
  }

  function handlePrevStep(): void {
    const prev = WIZARD_STEPS[stepIndex - 1];
    if (prev) {
      setActiveStepId(prev.id);
    }
  }

  function handleSidebarKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const buttons = sidebarRef.current?.querySelectorAll<HTMLButtonElement>('button[data-step-id]');
    if (!buttons || buttons.length === 0) {
      return;
    }
    const focusedIndex = Array.from(buttons).findIndex((btn) => btn === document.activeElement);
    if (focusedIndex < 0) {
      return;
    }
    let nextIndex = -1;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      nextIndex = Math.min(buttons.length - 1, focusedIndex + 1);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      nextIndex = Math.max(0, focusedIndex - 1);
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = buttons.length - 1;
    }
    if (nextIndex >= 0 && nextIndex !== focusedIndex) {
      event.preventDefault();
      buttons[nextIndex]?.focus();
    }
  }

  const confirmBlockers = useMemo<
    Array<{ readonly label: string; readonly stepId: WizardStepId; readonly fieldName: string }>
  >(() => {
    const list: Array<{ label: string; stepId: WizardStepId; fieldName: string }> = [];
    if (!editorState.objectType || !targetBundle) {
      list.push({ label: '选择目标对象', stepId: 'target', fieldName: 'objectType' });
    } else if (targetEligibility && !targetEligibility.eligible) {
      list.push({ label: '更换适用对象', stepId: 'target', fieldName: 'objectType' });
    } else if (editorState.template === 'modifyObject' && writableSelectedCount === 0) {
      list.push({ label: '选择要修改的属性', stepId: 'target', fieldName: 'parameters' });
    } else if (uncoveredCreateRequired.length > 0) {
      list.push({ label: '补齐必填属性', stepId: 'target', fieldName: 'parameters' });
    }
    if (!editorState.name.trim()) {
      list.push({ label: '填写行动名称', stepId: 'meta', fieldName: 'name' });
    }
    if (!isSubmitRolesDecided) {
      list.push({ label: '确定可提交权限', stepId: 'meta', fieldName: 'submitRoles' });
    }
    if (
      validateActionApiName(editorState.apiName) !== null ||
      nameCheckQuery.data?.result === 'taken'
    ) {
      list.push({ label: '修正 API 名', stepId: 'meta', fieldName: 'apiName' });
    }
    return list;
  }, [
    editorState.objectType,
    editorState.template,
    editorState.name,
    editorState.apiName,
    targetBundle,
    targetEligibility,
    writableSelectedCount,
    uncoveredCreateRequired.length,
    isSubmitRolesDecided,
    nameCheckQuery.data?.result,
  ]);

  async function handleFinish(): Promise<void> {
    if ((!writableChange && !objectDraft.canStart) || submitting) {
      return;
    }
    setSubmitError(null);
    setFieldErrors(new Map());

    if (!isSubmitRolesDecided) {
      setFieldErrors(new Map([['submitRoles', '请明确选择可提交权限。']]));
      jumpToField('meta', 'submitRoles');
      return;
    }

    const serialized = serializeEditorStateToDraft(editorState, objectsById, {
      includeStableId: false,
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
        jumpToField(first.stepId, first.fieldName);
      }
      return;
    }

    if (nameCheckQuery.data?.result === 'taken') {
      setFieldErrors(new Map([['apiName', '该 API 名已被占用，请修改。']]));
      jumpToField('meta', 'apiName');
      return;
    }

    const payloadSignature = JSON.stringify([changeId, serialized.draft]);
    if (!idempotencyKeyRef.current || idempotencyKeyRef.current.signature !== payloadSignature) {
      idempotencyKeyRef.current = {
        signature: payloadSignature,
        key: createIdempotencyKey(),
      };
    }

    const saveTarget = writableChange?.captureSaveTarget();
    setSubmitting(true);
    try {
      const destination = saveTarget?.changeId ?? await objectDraft.ensureDraft();
      if (!destination || !idempotencyKeyRef.current) return;
      const result = await createActionTypeDraft(
        requestClient,
        destination,
        serialized.draft,
        { idempotencyKey: idempotencyKeyRef.current.key },
      );

      if ((saveTarget && !writableChange?.isSaveTargetCurrent(saveTarget)) ||
          !idempotencyKeyRef.current || result.receipt.changeId !== destination) {
        return;
      }

      writableChange?.applyChangeReceipt(
        { id: result.receipt.changeId, revision: result.receipt.changeRevision },
        saveTarget,
      );
      await invalidateActionTypeQueries(queryClient, workspace.queryScope, destination);
      if (idempotencyKeyRef.current) onCommitted(result.receipt);
    } catch (err) {
      if (isAbortOrStaleError(err)) {
        return;
      }
      const problem = err instanceof ApiProblemError ? err.problem : parseProblem(null);
      if (problem.fieldErrors.length > 0) {
        const nextErrors = new Map<string, string>();
        let firstJump: { stepId: WizardStepId; fieldName: string } | null = null;
        for (const fe of problem.fieldErrors) {
          const mapped = mapActionPointerToTarget(fe.pointer);
          const resolvedField = resolveActionFieldNameForEditor(fe.pointer, editorState.parameters);
          nextErrors.set(fe.pointer, fe.reason);
          if (mapped.fieldName) {
            nextErrors.set(mapped.fieldName, fe.reason);
          }
          if (resolvedField) {
            nextErrors.set(resolvedField, fe.reason);
          }
          if (!firstJump && resolvedField) {
            firstJump = { stepId: mapped.stepId, fieldName: resolvedField };
          }
        }
        setFieldErrors(nextErrors);
        if (firstJump) {
          jumpToField(firstJump.stepId, firstJump.fieldName);
        }
      }
      setSubmitError({
        message: err instanceof Error && !(err instanceof ApiProblemError) ? err.message : problem.detail || problem.title,
        requestId: problem.requestId ?? undefined,
      });
    } finally {
      setSubmitting(false);
    }
  }

  const catalogItems = objectCatalogQuery.data?.items ?? [];
  const catalogNextCursor = objectCatalogQuery.data?.next?.trim() || null;
  const hasSearch = Boolean(appliedObjectSearch || objectSearchInput.trim());
  const hasCatalogFilter = hasSearch || objectDomainFilter !== ALL_VISIBLE_DOMAINS || objectPageIndex > 0;
  function resetObjectFilters(): void {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    setObjectSearchInput('');
    setAppliedObjectSearch('');
    setObjectDomainFilter(ALL_VISIBLE_DOMAINS);
    setObjectCursors([undefined]);
    setObjectPageIndex(0);
  }
  const effectPreview = useMemo(
    () => buildEffectPreviewSummary(editorState, targetBundle?.document),
    [editorState, targetBundle?.document],
  );

  const showObjectPicker =
    pickerExpanded || !editorState.objectType || !targetBundle || !targetEligibility?.eligible;

  const isTargetStepDone = Boolean(
    targetBundle &&
      targetEligibility?.eligible &&
      (editorState.template === 'createObject'
        ? uncoveredCreateRequired.length === 0
        : writableSelectedCount > 0),
  );
  const isMetaStepDone = Boolean(
    editorState.name.trim() &&
      isSubmitRolesDecided &&
      validateActionApiName(editorState.apiName) === null &&
      nameCheckQuery.data?.result !== 'taken',
  );

  const moreSummaryText = useMemo(() => {
    const parts: string[] = [];
    if (userEditedApiName && editorState.apiName.trim()) {
      parts.push(`API 名：${editorState.apiName.trim()}`);
    }
    if (editorState.toolDescription.trim()) {
      parts.push('已填工具说明');
    }
    if (editorState.notifyRoles.length > 0) {
      parts.push(`通知 ${editorState.notifyRoles.length} 项`);
    }
    return parts.join(' · ');
  }, [editorState.apiName, editorState.toolDescription, editorState.notifyRoles.length, userEditedApiName]);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          onOpenChange(nextOpen);
        }
      }}
      title="新建行动类型"
      size="lg"
      closeLabel="关闭新建行动类型向导"
      className={styles.wizardDialog}
    >
      <div className={styles.wizardLayout}>
        <nav
          ref={sidebarRef}
          aria-label="向导步骤"
          className={styles.wizardSidebar}
          onKeyDown={handleSidebarKeyDown}
        >
          {WIZARD_STEPS.map((step, idx) => {
            const isActive = step.id === activeStepId;
            const isCompleted =
              idx < stepIndex &&
              ((step.id === 'template' && targetEligibility?.eligible) ||
                (step.id === 'target' && isTargetStepDone) ||
                (step.id === 'meta' && isMetaStepDone));
            return (
              <button
                key={step.id}
                type="button"
                data-step-id={step.id}
                aria-current={isActive ? 'step' : undefined}
                disabled={submitting}
                className={cx(
                  styles.wizardStep,
                  isActive && styles.wizardStepOn,
                  isCompleted && styles.wizardStepDone,
                )}
                onClick={() => setActiveStepId(step.id)}
              >
                <span className={styles.wizardStepNum} aria-hidden="true">
                  {isCompleted ? <IconCheck size={12} /> : idx + 1}
                </span>
                <span className={styles.wizardStepLabel}>{step.label}</span>
              </button>
            );
          })}
        </nav>

        <div className={styles.wizardMain}>
          <div className={styles.wizardHead}>
            <h3 className={styles.wizardHeading}>
              {activeStepMeta?.heading(editorState.template)}
            </h3>
          </div>

          <div ref={bodyRef} className={styles.wizardBody}>
            {/* Step 1: 行动与对象 */}
            <div
              data-step-panel="template"
              hidden={activeStepId !== 'template'}
              className={styles.wizardSection}
            >
              <div className={styles.templateGrid} role="radiogroup" aria-label="行动模板类型">
                <button
                  type="button"
                  role="radio"
                  aria-checked={editorState.template === 'createObject'}
                  data-testid="wizard-template-create"
                  className={cx(
                    styles.templateOption,
                    editorState.template === 'createObject' && styles.templateOptionSelected,
                  )}
                  onClick={() => handleSelectTemplate('createObject')}
                >
                  <span className={styles.templateIconWrap} aria-hidden="true">
                    <GObject size={18} />
                  </span>
                  <span className={styles.templateOptionTitle}>新建对象</span>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={editorState.template === 'modifyObject'}
                  data-testid="wizard-template-modify"
                  className={cx(
                    styles.templateOption,
                    editorState.template === 'modifyObject' && styles.templateOptionSelected,
                  )}
                  onClick={() => handleSelectTemplate('modifyObject')}
                >
                  <span className={styles.templateIconWrap} aria-hidden="true">
                    <GAction size={18} />
                  </span>
                  <span className={styles.templateOptionTitle}>修改对象</span>
                </button>
              </div>
              {!showObjectPicker && targetBundle ? (
                <div className={styles.selectedObjectBar} data-testid="wizard-selected-object">
                  <div className={styles.objectPickerMain}>
                    <VisualMark
                      icon={targetBundle.document.icon}
                      colorHue={targetBundle.document.colorHue}
                      domain={session.domains.find((d) => d.id === targetBundle.document.domainId)}
                      size={21}
                    />
                    <span className={styles.objectPickerTitle}>
                      {targetBundle.document.name || targetBundle.document.apiName}
                    </span>
                    {targetBundle.document.apiName && (
                      <code className={styles.subMono}>{targetBundle.document.apiName}</code>
                    )}
                    <span className={styles.fieldHint}>
                      {resolveDomainName(session.domains, targetBundle.document.domainId)}
                    </span>
                    {targetBundle.document.domainId !== domainId && (
                      <span className={styles.tagWarn}>跨分组</span>
                    )}
                  </div>
                  <Button
                    size="sm"
                    kind="ghost"
                    onClick={() => setPickerExpanded(true)}
                  >
                    更换对象
                  </Button>
                </div>
              ) : (
                <div className={styles.section}>
                  <div className={styles.sectionHeader}>
                    <div className={styles.fieldLabelRow}>
                      <span className={styles.fieldLabel}>作用对象</span>
                      <span className={styles.requiredBadge}>必填</span>
                    </div>
                    {targetBundle && targetEligibility?.eligible && (
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => setPickerExpanded(false)}
                      >
                        收起列表
                      </Button>
                    )}
                  </div>

                  {objectDraft.picker}
                  <div className={styles.pickerBar}>
                    <div className={styles.pickerSearch}>
                      <Input
                        size="sm"
                        name="objectType"
                        leadingIcon={GSearch}
                        aria-label="搜索可见对象类型"
                        placeholder="搜索对象类型"
                        value={objectSearchInput}
                        onChange={(event) => {
                          const val = event.target.value;
                          setObjectSearchInput(val);
                          if (searchTimerRef.current !== null) {
                            window.clearTimeout(searchTimerRef.current);
                          }
                          searchTimerRef.current = window.setTimeout(() => {
                            searchTimerRef.current = null;
                            setAppliedObjectSearch(val.trim());
                            setObjectCursors([undefined]);
                            setObjectPageIndex(0);
                          }, 200);
                        }}
                      />
                    </div>
                    <div className={styles.pickerDomainSelect}>
                      <Select
                        size="sm"
                        aria-label="按分组筛选对象类型"
                        options={domainFilterOptions}
                        value={objectDomainFilter}
                        onValueChange={(next) => {
                          setObjectDomainFilter(next ?? ALL_VISIBLE_DOMAINS);
                          setObjectCursors([undefined]);
                          setObjectPageIndex(0);
                        }}
                      />
                    </div>
                  </div>

                  {fieldErrors.get('objectType') && catalogItems.length > 0 && (
                    <span className={styles.fieldError} role="alert">
                      {fieldErrors.get('objectType')}
                    </span>
                  )}

                  {objectCatalogQuery.isError ? (
                    <ErrorNotice message="未能读取对象类型" action={
                      <Button size="sm" onClick={() => void objectCatalogQuery.refetch()}>重试</Button>
                    } />
                  ) : objectCatalogQuery.isPending ? (
                    <div className={styles.loadingBox} role="status">
                      正在读取可见对象类型…
                    </div>
                  ) : catalogItems.length === 0 && !catalogNextCursor ? (
                    <div className={styles.pickerEmptyRow}>
                      <span className={styles.fieldHint} role="status">
                        {hasSearch || objectPageIndex > 0 ? '没有匹配的对象类型。'
                          : hasCatalogFilter ? '当前分组暂无可选对象类型。'
                            : '可见分组里还没有可选的对象类型。'}
                      </span>
                      {hasCatalogFilter ? (
                        <Button size="sm" kind="secondary" onClick={resetObjectFilters}>
                          {hasSearch || objectPageIndex > 0 ? '清除筛选' : '查看全部分组'}
                        </Button>
                      ) : objectDraft.objectShortcut('新建对象类型')}
                    </div>
                  ) : (
                    <>
                      <ul className={styles.objectPickerList} aria-label="可选对象类型">
                        {catalogItems.map((obj) => {
                          const isSelected = editorState.objectType === obj.id;
                          const objDomainName = resolveDomainName(session.domains, obj.domainId);
                          return (
                            <li key={obj.id}>
                              <button
                                type="button"
                                data-testid={`wizard-object-${obj.id}`}
                                className={cx(
                                  styles.objectPickerBtn,
                                  isSelected && styles.objectPickerSelected,
                                )}
                                onClick={() => handleSelectObjectType(obj.id)}
                              >
                                <span className={styles.objectPickerMain}>
                                  <VisualMark
                                  icon={obj.icon}
                                  colorHue={obj.colorHue}
                                  domain={session.domains.find((d) => d.id === obj.domainId)}
                                  size={21}
                                />
                                  <span className={styles.objectPickerTitle}>{obj.name}</span>
                                  {obj.apiName && (
                                    <code className={styles.subMono}>{obj.apiName}</code>
                                  )}
                                </span>
                                <span className={styles.fieldHint}>{objDomainName}</span>
                              </button>
                            </li>
                          );
                        })}
                      </ul>

                      {(objectPageIndex > 0 || catalogNextCursor) && (
                        <div className={styles.pagination}>
                          <Button
                            size="sm"
                            kind="secondary"
                            disabled={objectPageIndex === 0 || objectCatalogQuery.isFetching}
                            onClick={() => setObjectPageIndex((prev) => Math.max(0, prev - 1))}
                          >
                            上一页
                          </Button>
                          <span className={styles.pageInfo}>第 {objectPageIndex + 1} 页</span>
                          <Button
                            size="sm"
                            kind="secondary"
                            disabled={!catalogNextCursor || objectCatalogQuery.isFetching}
                            onClick={() => {
                              if (!catalogNextCursor) {
                                return;
                              }
                              setObjectCursors((prev) => {
                                const next = prev.slice(0, objectPageIndex + 1);
                                next[objectPageIndex + 1] = catalogNextCursor;
                                return next;
                              });
                              setObjectPageIndex((prev) => prev + 1);
                            }}
                          >
                            下一页
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {editorState.objectType && targetBundleQuery.isError && (
                <ErrorNotice message="未能读取对象属性" action={
                  <Button size="sm" onClick={() => void targetBundleQuery.refetch()}>重试</Button>
                } />
              )}
              {editorState.objectType && targetBundleQuery.isPending && (
                <div className={styles.loadingBox} role="status">
                  正在读取对象属性…
                </div>
              )}

              {targetBundle && targetEligibility && !targetEligibility.eligible && (
                <div className={styles.calloutBad} role="alert">
                  <div className={styles.calloutMain}>
                    <IconAlertTriangle size={15} className={styles.calloutIconBad} />
                    <span>{targetEligibility.reason}</span>
                  </div>
                  {!alternateEligibility?.eligible && objectDraft.objectShortcut(
                    '完善对象属性', targetBundle.document.domainId, targetBundle.id,
                  )}
                  {alternateEligibility?.eligible && (
                    <Button
                      size="sm"
                      kind="secondary"
                      onClick={() => {
                        handleSelectTemplate(alternateTemplate);
                        setPickerExpanded(false);
                      }}
                    >
                      改为「{ACTION_TEMPLATE_LABELS[alternateTemplate]}」
                    </Button>
                  )}
                </div>
              )}

            </div>

            {/* 第二步只需映射目标对象的属性。 */}
            <div
              data-step-panel="target"
              hidden={activeStepId !== 'target'}
              className={styles.wizardSection}
            >
              {targetBundle && targetEligibility?.eligible ? (
                <div className={styles.selectedObjectBar}>
                  <div className={styles.objectPickerMain}>
                    <VisualMark
                      icon={targetBundle.document.icon}
                      colorHue={targetBundle.document.colorHue}
                      domain={session.domains.find((d) => d.id === targetBundle.document.domainId)}
                      size={21}
                    />
                    <strong>{targetBundle.document.name}</strong>
                  </div>
                  <Button size="sm" kind="ghost" onClick={() => jumpToField('target', 'objectType')}>
                    更换对象
                  </Button>
                </div>
              ) : (
                <div>
                  <Button size="sm" onClick={() => jumpToField('target', 'objectType')}>选择作用对象</Button>
                </div>
              )}
              {targetBundle && targetEligibility?.eligible && (
                <ActionParametersEditor
                  mode="wizard"
                  template={editorState.template}
                  targetBundle={targetBundle}
                  objectsById={objectsById}
                  parameters={editorState.parameters}
                  submitTime={editorState.submitTime}
                  fieldErrors={fieldErrors}
                  onChange={(nextParams, nextSubmitTime) => {
                    setAutoApiSuffix(1);
                    setFieldErrors((prev) => {
                      if (!prev.has('parameters') && !prev.has('/parameters')) {
                        return prev;
                      }
                      const next = new Map(prev);
                      next.delete('parameters');
                      next.delete('/parameters');
                      return next;
                    });
                    setEditorState((prev) => ({
                      ...prev,
                      parameters: nextParams,
                      submitTime: nextSubmitTime,
                    }));
                  }}
                />
              )}
            </div>

            {/* Step 3: 命名与提交权限 */}
            <div
              data-step-panel="meta"
              hidden={activeStepId !== 'meta'}
              className={styles.wizardSection}
            >
              <div className={styles.fieldBlock}>
                <div className={styles.fieldLabelRow}>
                  <label htmlFor="wizard-action-name" className={styles.fieldLabel}>
                    行动名称
                  </label>
                  <span className={styles.requiredBadge}>必填</span>
                </div>
                <Input
                  id="wizard-action-name"
                  name="name"
                  value={editorState.name}
                  error={fieldErrors.get('name')}
                  onChange={(event) => {
                    const val = event.target.value;
                    setUserEditedName(true);
                    setFieldErrors((prev) => {
                      if (!prev.has('name')) {
                        return prev;
                      }
                      const next = new Map(prev);
                      next.delete('name');
                      return next;
                    });
                    setEditorState((prev) => ({ ...prev, name: val }));
                  }}
                />
              </div>

              <div
                className={styles.roleGroup}
                data-testid="wizard-submit-roles"
              >
                <div className={styles.fieldLabelRow}>
                  <span className={styles.fieldLabel}>谁能提交</span>
                  <span className={styles.requiredBadge}>必填</span>
                </div>
                <div
                  className={styles.permissionOptionRow}
                  role="group"
                  aria-label="本组可提交权限"
                >
                  <label
                    className={cx(
                      styles.permissionChip,
                      submitRolesScope === 'ownersOnly' && styles.permissionChipSelected,
                    )}
                  >
                    <input
                      type="checkbox"
                      name="submitRoles"
                      data-testid="wizard-submit-owners-only"
                      checked={submitRolesScope === 'ownersOnly'}
                      onChange={handleSelectOwnersOnlySubmit}
                    />
                    <span>{isPublicTargetDomain ? '仅管理员' : '仅本组负责人和管理员'}</span>
                  </label>

                  {ROLE_OPTIONS.map((role) => {
                    const checked =
                      submitRolesScope === 'roles' && editorState.submitRoles.includes(role);
                    return (
                      <label
                        key={role}
                        className={cx(
                          styles.permissionChip,
                          checked && styles.permissionChipSelected,
                        )}
                      >
                        <input
                          type="checkbox"
                          data-testid={`wizard-submit-role-${role}`}
                          checked={checked}
                          onChange={() => handleToggleSubmitRole(role)}
                        />
                        <span>本组{ACTION_ROLE_LABELS[role]}</span>
                      </label>
                    );
                  })}
                </div>
                {submitRolesScope === 'roles' && !isPublicTargetDomain && (
                  <span className={styles.fieldHint}>分组负责人和管理员始终可提交</span>
                )}
                {fieldErrors.get('submitRoles') && (
                  <span className={styles.fieldError} role="alert">
                    {fieldErrors.get('submitRoles')}
                  </span>
                )}
              </div>

              <div className={styles.fieldBlock}>
                <div className={styles.fieldLabelRow}>
                  <label htmlFor="wizard-action-desc" className={styles.fieldLabel}>
                    业务说明
                  </label>
                  <span className={styles.optionalBadge}>可选</span>
                </div>
                <Textarea
                  id="wizard-action-desc"
                  name="description"
                  rows={2}
                  value={editorState.description}
                  error={fieldErrors.get('description')}
                  onChange={(event) =>
                    setEditorState((prev) => ({ ...prev, description: event.target.value }))
                  }
                />
              </div>

              {/* 按需展开：提交条件 */}
              <section className={styles.disclosure}>
                <button
                  type="button"
                  className={styles.disclosureTrigger}
                  aria-expanded={conditionsOpen}
                  data-testid="wizard-conditions-toggle"
                  onClick={() => setConditionsOpen((prev) => !prev)}
                >
                  <span className={styles.disclosureHeading}>
                    {conditionsOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                    <span>提交条件</span>
                    <span className={styles.optionalBadge}>可选</span>
                  </span>
                  <span className={styles.disclosureMeta}>
                    {editorState.conditions.length > 0
                      ? `已配置 ${editorState.conditions.length} 条`
                      : '未设置'}
                  </span>
                </button>
                {conditionsOpen && (
                  <div className={styles.disclosureBody}>
                    <ActionConditionsEditor
                      parameters={editorState.parameters}
                      targetObj={targetBundle?.document}
                      objectsById={objectsById}
                      conditions={editorState.conditions}
                      onAllocateId={allocateNextConditionId}
                      fieldErrors={fieldErrors}
                      onChange={(nextConds) =>
                        setEditorState((prev) => ({ ...prev, conditions: nextConds }))
                      }
                    />
                  </div>
                )}
              </section>

              {/* 按需展开：技术标识、Agent 工具说明、站内通知 */}
              <section className={styles.disclosure}>
                <button
                  type="button"
                  className={styles.disclosureTrigger}
                  aria-expanded={moreOpen}
                  data-testid="wizard-more-toggle"
                  onClick={() => setMoreOpen((prev) => !prev)}
                >
                  <span className={styles.disclosureHeading}>
                    {moreOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                    <span>更多设置</span>
                  </span>
                  {moreSummaryText && <span className={styles.disclosureMeta}>{moreSummaryText}</span>}
                </button>
                {moreOpen && (
                  <div className={styles.disclosureBody}>
                    <div className={styles.fieldBlock}>
                      <div className={styles.fieldLabelRow}>
                        <label htmlFor="wizard-action-api" className={styles.fieldLabel}>
                          API 名
                        </label>
                        <span className={styles.optionalBadge}>自动生成 · 可改</span>
                      </div>
                      <Input
                        id="wizard-action-api"
                        name="apiName"
                        monospace
                        value={editorState.apiName}
                        error={
                          fieldErrors.get('apiName') ??
                          localApiNameFormatError ??
                          apiNameServerNote.error
                        }
                        hint={
                          !fieldErrors.get('apiName') && !localApiNameFormatError
                            ? apiNameServerNote.hint
                            : undefined
                        }
                        onChange={(event) => {
                          const val = event.target.value;
                          setUserEditedApiName(true);
                          setFieldErrors((prev) => {
                            if (!prev.has('apiName')) {
                              return prev;
                            }
                            const next = new Map(prev);
                            next.delete('apiName');
                            return next;
                          });
                          setEditorState((prev) => ({ ...prev, apiName: val }));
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
                        <label htmlFor="wizard-action-tool-desc" className={styles.fieldLabel}>
                          Agent 工具说明
                        </label>
                        <span className={styles.optionalBadge}>可选</span>
                      </div>
                      <Textarea
                        id="wizard-action-tool-desc"
                        name="toolDescription"
                        rows={2}
                        placeholder="留空沿用业务说明"
                        value={editorState.toolDescription}
                        error={fieldErrors.get('toolDescription')}
                        onChange={(event) =>
                          setEditorState((prev) => ({
                            ...prev,
                            toolDescription: event.target.value,
                          }))
                        }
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
                              onChange={() => toggleNotifyRole(role)}
                            />
                            <span>本组{ACTION_ROLE_LABELS[role]}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </section>
            </div>

            {/* Step 4: 确认 */}
            <div
              data-step-panel="confirm"
              hidden={activeStepId !== 'confirm'}
              className={styles.wizardSection}
            >
              {submitError && (
                <ErrorNotice message={submitError.message} requestId={submitError.requestId} action={objectDraft.picker} />
              )}

              {confirmBlockers.length > 0 && (
                <div className={styles.calloutWarn} role="status">
                  <div className={styles.calloutMain}>
                    <IconAlertTriangle size={15} className={styles.calloutIconWarn} />
                    <span>加入改动单前请先补全：</span>
                  </div>
                  <div className={styles.blockerLinks}>
                    {confirmBlockers.map((item) => (
                      <Button
                        key={`${item.stepId}:${item.fieldName}`}
                        size="sm"
                        kind="secondary"
                        onClick={() => jumpToField(item.stepId, item.fieldName)}
                      >
                        {item.label}
                      </Button>
                    ))}
                  </div>
                </div>
              )}

              <div className={styles.confirmSplit}>
                <div className={styles.section}>
                  <div className={styles.effectBanner}>{effectPreview}</div>
                  <dl className={styles.kvList}>
                    <dt>所属分组</dt>
                    <dd>{domainName}</dd>
                    <dt>作用对象</dt>
                    <dd>
                      {targetBundle?.document.name || '未选择'}
                      {targetBundle && targetBundle.document.domainId !== domainId && (
                        <span className={styles.fieldHint}>
                          {' '}
                          （跨分组：{resolveDomainName(session.domains, targetBundle.document.domainId)}
                          ，预估送审需双方分组审批）
                        </span>
                      )}
                    </dd>
                    <dt>谁能提交</dt>
                    <dd>
                      {isSubmitRolesDecided ? (
                        formatActionRolesSummary(editorState.submitRoles, {
                          isPublicDomain: isPublicTargetDomain,
                        })
                      ) : (
                        <span className={styles.fieldError}>未确定</span>
                      )}
                    </dd>
                    <dt>提交条件</dt>
                    <dd>
                      {editorState.conditions.length > 0
                        ? `${editorState.conditions.length} 条`
                        : '未设置'}
                    </dd>
                    <dt>站内通知</dt>
                    <dd>{formatNotifyRolesSummary(editorState.notifyRoles)}</dd>
                    <dt>加入改动单</dt>
                    <dd>{objectDraft.title}</dd>
                  </dl>
                </div>
                <ActionFormPreview action={editorState} objects={objectsById} />
              </div>
            </div>
          </div>

          <div className={styles.wizardFoot}>
            <Button
              kind="ghost"
              size="md"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <div className={styles.wizardFootActions}>
              {stepIndex > 0 && (
                <Button
                  kind="secondary"
                  size="md"
                  disabled={submitting}
                  onClick={handlePrevStep}
                >
                  上一步
                </Button>
              )}
              {stepIndex < WIZARD_STEPS.length - 1 ? (
                <Button
                  kind="primary"
                  size="md"
                  disabled={submitting}
                  data-testid="wizard-next-btn"
                  onClick={handleNextStep}
                >
                  下一步
                </Button>
              ) : (
                <Button
                  kind="primary"
                  size="md"
                  loading={submitting}
                  disabled={submitting || (!writableChange && !objectDraft.canStart) || confirmBlockers.length > 0}
                  className={styles.finishButton}
                  data-testid="wizard-finish-btn"
                  onClick={() => void handleFinish()}
                >
                  {submitting ? '正在保存…' : '创建行动类型'}
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
