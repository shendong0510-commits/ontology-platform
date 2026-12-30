// 开放范围编辑弹窗：仅从已发布对象类型、链接类型、接口、函数、查询与行动类型选择，对象必选主键与标题、不默认全选，收窄前确认。
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  getVersionConflictInfo,
  shouldIgnoreReadError,
  toUiError,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../../shared/api/accessApi';
import { listActionTypes } from '../../../shared/api/actionTypes';
import {
  type ConsumerGrant,
  type GrantInput,
  type GrantOperation,
  setConsumerGrant,
} from '../../../shared/api/consumers';
import {
  type DefinitionSummary,
  getDefinition,
  listDefinitions,
  type PropertyDraft,
} from '../../../shared/api/definitions';
import { type LinkSummary, listLinks } from '../../../shared/api/links';
import {
  buildQueryKey,
  isAbortOrStaleError,
  StaleSessionResponseError,
} from '../../../shared/api/requests';
import {
  type DefinitionHit,
  listReusableDefinitions,
  searchDefinitions,
} from '../../../shared/api/reusable';
import { Button, cx, Dialog, ErrorNotice, GSearch, Input, useToast } from '../../../shared/ui';
import {
  ACTION_GRANT_OPERATIONS,
  type ActionGrantOperation,
  computeGrantNarrowing,
  CALL_GRANT_OPERATIONS,
  GRANTABLE_RESOURCE_KINDS,
  type GrantableResourceKind,
  type GrantErrorFeedback,
  LINK_GRANT_OPERATIONS,
  OBJECT_INTERFACE_GRANT_OPERATIONS,
  type ObjectInterfaceGrantOperation,
  type SupportedFunctionImplementationKind,
  flattenUniqueByKey,
  formatBaseType,
  formatFunctionCategory,
  formatImplementationKind,
  formatGrantKind,
  formatGrantOperation,
  formatQueryOperation,
  isActionGrantOperation,
  isEditableConsumerGrant,
  isEditableGrantKind,
  isGrantableFunctionHit,
  isGrantableQueryHit,
  isObjectInterfaceGrantOperation,
  parseGrantWriteError,
} from '../model/consumerValidation';
import styles from '../ConsumerAppsPage.module.css';

export interface GrantEditorDialogProps {
  open: boolean;
  appId: string;
  appName: string;
  appApiName: string;
  editingGrant: ConsumerGrant | null;
  grantedMap: ReadonlyMap<string, ConsumerGrant>;
  baseEtag: string | null;
  /** 刷新中为 undefined，清单不完整或不可继续时为 null。 */
  completeGrantsEtag: string | null | undefined;
  onOpenChange: (open: boolean) => void;
  onMutated: (ack?: { revision: number; etag: string }) => void;
  onReloadConflict: () => void;
}

interface SelectedResource {
  id: string;
  kind: GrantableResourceKind;
  name: string;
  apiName: string;
  status: string;
  implementationKind?: SupportedFunctionImplementationKind | 'view';
  category?: DefinitionHit['category'];
  queryOperation?: DefinitionHit['operation'];
  objectTypeName?: string;
}

const PUBLISHED_PAGE_SIZE = 50;

function toSelectedFromObject(item: DefinitionSummary): SelectedResource {
  return {
    id: item.id,
    kind: 'objectType',
    name: item.name,
    apiName: item.apiName ?? '',
    status: item.status,
  };
}

function toSelectedFromLink(item: LinkSummary): SelectedResource {
  return {
    id: item.id,
    kind: 'linkType',
    name: item.name,
    apiName: item.apiName ?? '',
    status: item.status,
  };
}

function toSelectedFromInterface(item: DefinitionHit): SelectedResource {
  return {
    id: item.id,
    kind: 'interface',
    name: item.name,
    apiName: item.apiName ?? '',
    status: item.status,
  };
}

function toSelectedCallable(
  item: DefinitionHit & {
    kind: 'function' | 'query';
    implementationKind: SupportedFunctionImplementationKind | 'view';
  },
): SelectedResource {
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    apiName: item.apiName ?? '',
    status: item.status,
    implementationKind: item.implementationKind,
    category: item.kind === 'function' ? item.category : undefined,
    queryOperation: item.kind === 'query' ? item.operation : undefined,
    objectTypeName: item.objectTypeName,
  };
}

function toSelectedFromAction(item: DefinitionHit): SelectedResource {
  return {
    id: item.id,
    kind: 'actionType',
    name: item.name,
    apiName: item.apiName ?? '',
    status: item.status,
    objectTypeName: item.objectTypeName,
  };
}

/** 渲染添加或编辑单个开放资源的弹窗；仅读取已发布定义，不叠加工作台草稿。 */
export function GrantEditorDialog({
  open,
  appId,
  appName,
  appApiName,
  editingGrant,
  grantedMap,
  baseEtag,
  completeGrantsEtag,
  onOpenChange,
  onMutated,
  onReloadConflict,
}: GrantEditorDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();
  const { show: showToast } = useToast();
  const showConflictToast = useVersionConflictToast();
  const saveKey = useIdempotentKey();

  const [activeKind, setActiveKind] = useState<GrantableResourceKind>('objectType');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedResource, setSelectedResource] = useState<SelectedResource | null>(null);
  const [operations, setOperations] = useState<ObjectInterfaceGrantOperation[]>(['read']);
  const [actionOperations, setActionOperations] = useState<ActionGrantOperation[]>(['validate']);
  const [selectedPropertyIds, setSelectedPropertyIds] = useState<string[]>([]);
  const [propertiesInitializedForId, setPropertiesInitializedForId] = useState<string | null>(null);
  const [propertyFilter, setPropertyFilter] = useState('');
  const [confirmingNarrowing, setConfirmingNarrowing] = useState(false);
  const [lockedBaseEtag, setLockedBaseEtag] = useState<string | null>(null);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<GrantErrorFeedback | null>(null);
  const [saveIntent, setSaveIntent] = useState<'close' | 'continue' | null>(null);
  const saving = saveIntent !== null;

  const isEditMode = editingGrant !== null;
  const unsupportedEditGrant = editingGrant !== null && !isEditableConsumerGrant(editingGrant);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 180);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchInput]);

  // 弹窗打开或目标变更时重置内部状态并锁定开始编辑时的应用修订 ETag
  useEffect(() => {
    if (!open) {
      setLockedBaseEtag(null);
      setStaleNotice(null);
      saveKey.resetKey();
      return;
    }

    setLockedBaseEtag(baseEtag);
    setSubmitError(null);
    setStaleNotice(null);
    setConfirmingNarrowing(false);
    setPropertyFilter('');
    setSearchInput('');
    setDebouncedSearch('');
    saveKey.resetKey();

    if (
      editingGrant &&
      isEditableConsumerGrant(editingGrant) &&
      isEditableGrantKind(editingGrant.kind)
    ) {
      const kind = editingGrant.kind;
      setActiveKind(kind);
      setSelectedResource({
        id: editingGrant.resource,
        kind,
        name: editingGrant.name,
        apiName: editingGrant.apiName,
        status: 'active',
      });
      if (kind === 'actionType') {
        const editableActionOps: ActionGrantOperation[] = editingGrant.operations.filter(
          (op): op is ActionGrantOperation => isActionGrantOperation(op),
        );
        setActionOperations(editableActionOps);
        setOperations(['read']);
      } else {
        const editableOps: ObjectInterfaceGrantOperation[] =
          kind === 'linkType'
            ? ['read']
            : editingGrant.operations.filter((op): op is ObjectInterfaceGrantOperation =>
                isObjectInterfaceGrantOperation(op),
              );
        setOperations(editableOps);
        setActionOperations(['validate']);
      }
      setSelectedPropertyIds([...editingGrant.properties]);
      setPropertiesInitializedForId(null);
    } else {
      setActiveKind('objectType');
      setSelectedResource(null);
      setOperations(['read']);
      setActionOperations(['validate']);
      setSelectedPropertyIds([]);
      setPropertiesInitializedForId(null);
    }
  }, [open, editingGrant, baseEtag, saveKey]);

  // 与工作台草稿完全隔离的已发布定义作用域（changeSetId 固定为 null）
  const publishedScope = useMemo(
    () => ({
      memberId: queryScope.memberId,
      authzGeneration: queryScope.authzGeneration,
      domainId: '__all__',
      release: queryScope.release,
      changeSetId: null,
    }),
    [queryScope.authzGeneration, queryScope.memberId, queryScope.release],
  );

  // 连续新增使用上一笔回执的版本。清单尚未同步时，不能把刚开放的资源误判成新授权。
  const waitingForGrants =
    lockedBaseEtag !== null && lockedBaseEtag !== baseEtag && lockedBaseEtag !== completeGrantsEtag;
  const shouldQueryPicker = open && !isEditMode && selectedResource === null && !waitingForGrants;

  const objectsQuery = useInfiniteQuery({
    queryKey: buildQueryKey('consumers:published-objects', publishedScope, {
      q: debouncedSearch || null,
      pageSize: PUBLISHED_PAGE_SIZE,
    }),
    enabled: shouldQueryPicker && activeKind === 'objectType',
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listDefinitions(
        requestClient,
        {
          q: debouncedSearch,
          pageSize: PUBLISHED_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next,
  });

  const linksQuery = useInfiniteQuery({
    queryKey: buildQueryKey('consumers:published-links', publishedScope, {
      q: debouncedSearch || null,
      pageSize: PUBLISHED_PAGE_SIZE,
    }),
    enabled: shouldQueryPicker && activeKind === 'linkType',
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listLinks(
        requestClient,
        {
          q: debouncedSearch,
          pageSize: PUBLISHED_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next,
  });

  const interfacesQuery = useInfiniteQuery({
    queryKey: buildQueryKey('consumers:published-interfaces', publishedScope, {
      q: debouncedSearch || null,
      pageSize: PUBLISHED_PAGE_SIZE,
    }),
    enabled: shouldQueryPicker && activeKind === 'interface',
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listReusableDefinitions(
        requestClient,
        {
          kind: 'interface',
          q: debouncedSearch,
          pageSize: PUBLISHED_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next,
  });

  // 只检索已发布的定义，函数和查询分别缓存。
  const callableKind = activeKind === 'query' ? 'query' : 'function';
  const callableQuery = useInfiniteQuery({
    queryKey: buildQueryKey('consumers:published-callables', publishedScope, {
      kind: callableKind,
      q: debouncedSearch || null,
      pageSize: PUBLISHED_PAGE_SIZE,
    }),
    enabled: shouldQueryPicker && activeKind === callableKind,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      searchDefinitions(
        requestClient,
        { kind: callableKind, q: debouncedSearch, pageSize: PUBLISHED_PAGE_SIZE, cursor: pageParam },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next,
  });

  // 仅查询已发布行动类型列表（不传 change，不叠加改动单草稿，也不提供行动执行或试运行）
  const actionsQuery = useInfiniteQuery({
    queryKey: buildQueryKey('consumers:published-actions', publishedScope, {
      q: debouncedSearch || null,
      pageSize: PUBLISHED_PAGE_SIZE,
    }),
    enabled: shouldQueryPicker && activeKind === 'actionType',
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listActionTypes(
        requestClient,
        {
          q: debouncedSearch,
          pageSize: PUBLISHED_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next,
  });

  // 选中对象类型后按已发布定义加载真实属性列表、主键和标题属性（绝不传 change）
  const selectedObjectId =
    open && selectedResource?.kind === 'objectType' ? selectedResource.id : null;

  const objectDetailQuery = useQuery({
    queryKey: buildQueryKey('consumers:published-object-detail', publishedScope, {
      id: selectedObjectId,
    }),
    enabled: Boolean(selectedObjectId),
    queryFn: ({ signal }) => getDefinition(requestClient, selectedObjectId ?? '', { signal }),
  });

  const effectiveExistingGrant = useMemo<ConsumerGrant | null>(() => {
    if (editingGrant) {
      return editingGrant;
    }
    if (!selectedResource) {
      return null;
    }
    return grantedMap.get(selectedResource.id) ?? null;
  }, [editingGrant, grantedMap, selectedResource]);

  const objectDoc = objectDetailQuery.data?.data.document ?? null;
  const primaryKeyId = objectDoc?.primaryKey ?? null;
  const titlePropId = objectDoc?.title ?? null;

  const publishedProperties = useMemo<Array<PropertyDraft & { stableId: string }>>(() => {
    if (!objectDoc?.properties) {
      return [];
    }
    return objectDoc.properties.filter(
      (prop): prop is PropertyDraft & { stableId: string } =>
        typeof prop.stableId === 'string' && prop.stableId.length > 0,
    );
  }, [objectDoc]);

  const requiredPropertyIds = useMemo<Set<string>>(() => {
    const set = new Set<string>();
    if (primaryKeyId) {
      set.add(primaryKeyId);
    }
    if (titlePropId) {
      set.add(titlePropId);
    }
    return set;
  }, [primaryKeyId, titlePropId]);

  // 对象详情到达后初始化勾选：新开放仅勾选主键和标题（不默认全选），编辑保留既有授权并补齐必选项
  useEffect(() => {
    if (!selectedObjectId || !objectDoc || propertiesInitializedForId === selectedObjectId) {
      return;
    }

    const validIds = new Set(publishedProperties.map((prop) => prop.stableId));
    const initial = new Set<string>();

    for (const reqId of requiredPropertyIds) {
      if (validIds.has(reqId)) {
        initial.add(reqId);
      }
    }

    if (effectiveExistingGrant && effectiveExistingGrant.resource === selectedObjectId) {
      for (const existingId of effectiveExistingGrant.properties) {
        if (validIds.has(existingId)) {
          initial.add(existingId);
        }
      }
    }

    setSelectedPropertyIds(
      publishedProperties.filter((prop) => initial.has(prop.stableId)).map((prop) => prop.stableId),
    );
    setPropertiesInitializedForId(selectedObjectId);
  }, [
    effectiveExistingGrant,
    objectDoc,
    propertiesInitializedForId,
    publishedProperties,
    requiredPropertyIds,
    selectedObjectId,
  ]);

  const propertyLabelMap = useMemo<Map<string, { name: string; apiName: string }>>(() => {
    const map = new Map<string, { name: string; apiName: string }>();
    for (const prop of publishedProperties) {
      map.set(prop.stableId, {
        name: prop.name?.trim() || prop.apiName?.trim() || prop.stableId,
        apiName: prop.apiName?.trim() || '',
      });
    }
    return map;
  }, [publishedProperties]);

  const filteredProperties = useMemo(() => {
    const keyword = propertyFilter.trim().toLowerCase();
    if (!keyword) {
      return publishedProperties;
    }
    return publishedProperties.filter((prop) => {
      const nameMatch = (prop.name ?? '').toLowerCase().includes(keyword);
      const apiMatch = (prop.apiName ?? '').toLowerCase().includes(keyword);
      return nameMatch || apiMatch;
    });
  }, [propertyFilter, publishedProperties]);

  const selectedPropertySet = useMemo(() => new Set(selectedPropertyIds), [selectedPropertyIds]);

  const nextOperationsForNarrowing: readonly GrantOperation[] =
    selectedResource?.kind === 'function' || selectedResource?.kind === 'query'
      ? CALL_GRANT_OPERATIONS
      : selectedResource?.kind === 'linkType'
        ? LINK_GRANT_OPERATIONS
        : selectedResource?.kind === 'actionType'
          ? actionOperations
          : operations;

  const narrowingDiff = useMemo(
    () =>
      computeGrantNarrowing(
        effectiveExistingGrant,
        nextOperationsForNarrowing,
        selectedResource?.kind === 'objectType' ? selectedPropertyIds : undefined,
      ),
    [
      effectiveExistingGrant,
      nextOperationsForNarrowing,
      selectedPropertyIds,
      selectedResource?.kind,
    ],
  );

  function handleSelectCandidate(resource: SelectedResource): void {
    const existing = grantedMap.get(resource.id) ?? null;
    if (resource.kind === 'function' || resource.kind === 'query') {
      if (resource.status === 'deprecated' || existing) {
        return;
      }
      setSelectedResource(resource);
      setSubmitError(null);
      setStaleNotice(null);
      setConfirmingNarrowing(false);
      setPropertyFilter('');
      setPropertiesInitializedForId(null);
      setOperations(['read']);
      setActionOperations(['validate']);
      setSelectedPropertyIds([]);
      return;
    }

    if (existing && !isEditableConsumerGrant(existing)) {
      setSubmitError({
        message: '该资源包含当前页面不支持编辑的权限项，请保持只读。',
        requestId: null,
        isConflict: false,
      });
      return;
    }
    setSelectedResource(resource);
    setSubmitError(null);
    setStaleNotice(null);
    setConfirmingNarrowing(false);
    setPropertyFilter('');
    setPropertiesInitializedForId(null);

    if (resource.kind === 'actionType') {
      if (existing) {
        const editableActionOps: ActionGrantOperation[] = existing.operations.filter(
          (op): op is ActionGrantOperation => isActionGrantOperation(op),
        );
        setActionOperations(editableActionOps);
      } else {
        // 新开放行动类型默认仅勾选预检，提交须由管理员主动勾选
        setActionOperations(['validate']);
      }
      setOperations(['read']);
      setSelectedPropertyIds([]);
      return;
    }

    setActionOperations(['validate']);
    if (resource.kind === 'linkType') {
      setOperations(['read']);
    } else if (existing) {
      const editableOps: ObjectInterfaceGrantOperation[] = existing.operations.filter(
        (op): op is ObjectInterfaceGrantOperation => isObjectInterfaceGrantOperation(op),
      );
      setOperations(editableOps);
    } else {
      setOperations(['read']);
    }

    setSelectedPropertyIds(existing ? [...existing.properties] : []);
  }

  function toggleOperation(op: ObjectInterfaceGrantOperation): void {
    if (
      !selectedResource ||
      (selectedResource.kind !== 'objectType' && selectedResource.kind !== 'interface')
    ) {
      return;
    }
    setSubmitError(null);
    setOperations((prev) => {
      if (prev.includes(op)) {
        return prev.filter((item) => item !== op);
      }
      const next = [...prev, op];
      return OBJECT_INTERFACE_GRANT_OPERATIONS.filter((item) => next.includes(item));
    });
  }

  function toggleActionOperation(op: ActionGrantOperation): void {
    if (!selectedResource || selectedResource.kind !== 'actionType') {
      return;
    }
    setSubmitError(null);
    setActionOperations((prev) => {
      if (op === 'validate') {
        if (prev.includes('validate')) {
          return [];
        }
        return ['validate'];
      }
      if (!prev.includes('validate')) {
        return prev;
      }
      if (prev.includes('submit')) {
        return ['validate'];
      }
      return ['validate', 'submit'];
    });
  }

  function toggleProperty(stableId: string): void {
    if (requiredPropertyIds.has(stableId)) {
      return;
    }
    setSubmitError(null);
    setSelectedPropertyIds((prev) => {
      const nextSet = new Set(prev);
      if (nextSet.has(stableId)) {
        nextSet.delete(stableId);
      } else {
        nextSet.add(stableId);
      }
      return publishedProperties
        .filter((prop) => nextSet.has(prop.stableId))
        .map((prop) => prop.stableId);
    });
  }

  function resetToRequiredProperties(): void {
    setSubmitError(null);
    setSelectedPropertyIds(
      publishedProperties
        .filter((prop) => requiredPropertyIds.has(prop.stableId))
        .map((prop) => prop.stableId),
    );
  }

  function selectNonSensitiveProperties(): void {
    setSubmitError(null);
    setPropertyFilter('');
    setSelectedPropertyIds(
      publishedProperties
        .filter((prop) =>
          selectedPropertySet.has(prop.stableId) ||
          requiredPropertyIds.has(prop.stableId) ||
          (!prop.sensitive && prop.status !== 'deprecated'),
        )
        .map((prop) => prop.stableId),
    );
  }

  function buildPayload(): GrantInput | null {
    if (!selectedResource) {
      return null;
    }
    if (selectedResource.kind === 'function' || selectedResource.kind === 'query') {
      if (selectedResource.status === 'deprecated') {
        setSubmitError({
          message: '已停用的' + formatGrantKind(selectedResource.kind) + '不能新开授权。',
          requestId: null,
          isConflict: false,
        });
        return null;
      }
      return { operations: [...CALL_GRANT_OPERATIONS] };
    }
    if (selectedResource.kind === 'linkType') {
      return {
        operations: [...LINK_GRANT_OPERATIONS],
      };
    }
    if (selectedResource.kind === 'actionType') {
      if (!actionOperations.includes('validate')) {
        setSubmitError({
          message: '请先开放行动预检。',
          requestId: null,
          isConflict: false,
        });
        return null;
      }
      const finalOps: GrantOperation[] = ACTION_GRANT_OPERATIONS.filter((op) =>
        actionOperations.includes(op),
      );
      return {
        operations: finalOps,
      };
    }
    if (selectedResource.kind === 'objectType' || selectedResource.kind === 'interface') {
      const finalOps: GrantOperation[] = [...operations];
      if (finalOps.length === 0) {
        setSubmitError({
          message: '请至少选择一项允许操作（读取或统计）。',
          requestId: null,
          isConflict: false,
        });
        return null;
      }
      if (selectedResource.kind === 'objectType') {
        const missingRequired = Array.from(requiredPropertyIds).some(
          (reqId) => !selectedPropertySet.has(reqId),
        );
        if (missingRequired || selectedPropertyIds.length === 0) {
          setSubmitError({
            message: '对象类型必须包含主键和标题属性。',
            requestId: null,
            isConflict: false,
          });
          return null;
        }
        return {
          operations: finalOps,
          properties: selectedPropertyIds,
        };
      }
      return {
        operations: finalOps,
      };
    }
    return null;
  }

  async function executeSave(payload: GrantInput, addAnother = false): Promise<void> {
    if (!selectedResource || saving) {
      return;
    }
    if (!lockedBaseEtag) {
      setSubmitError({
        message: '应用修订尚未就绪，请重新载入后再保存。',
        requestId: null,
        isConflict: true,
      });
      return;
    }

    setSubmitError(null);
    setStaleNotice(null);
    setSaveIntent(addAnother ? 'continue' : 'close');

    try {
      const key = saveKey.resolveKey(
        JSON.stringify({ appId, resource: selectedResource.id, etag: lockedBaseEtag, payload }),
      );
      const result = await setConsumerGrant(requestClient, appId, selectedResource.id, payload, {
        etag: lockedBaseEtag,
        idempotencyKey: key,
      });
      saveKey.resetKey();
      showToast({
        title: `已保存「${selectedResource.name}」的开放范围`,
        tone: 'ok',
      });
      if (addAnother) {
        setLockedBaseEtag(result.etag);
        setSelectedResource(null);
        setPropertiesInitializedForId(null);
        setSelectedPropertyIds([]);
        setPropertyFilter('');
        setSearchInput('');
        setDebouncedSearch('');
        setOperations(['read']);
        setActionOperations(['validate']);
      } else {
        onOpenChange(false);
      }
      onMutated({ revision: result.receipt.revision, etag: result.etag });
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        showConflictToast(conflict, onReloadConflict);
        setSubmitError({
          message: conflict.message,
          requestId: conflict.requestId,
          isConflict: true,
        });
        return;
      }

      if (error instanceof StaleSessionResponseError) {
        setStaleNotice('会话或权限已刷新，正在重新读取最新开放范围，请核对当前结果。');
        onReloadConflict();
        return;
      }

      if (isAbortOrStaleError(error)) {
        return;
      }

      setSubmitError(parseGrantWriteError(error, '保存开放范围失败。'));
    } finally {
      setSaveIntent(null);
    }
  }

  function handlePrimaryClick(addAnother = false): void {
    const payload = buildPayload();
    if (!payload) {
      return;
    }

    if (narrowingDiff.isNarrowing && !confirmingNarrowing) {
      setSubmitError(null);
      setConfirmingNarrowing(true);
      return;
    }

    void executeSave(payload, addAnother);
  }

  const objectItems = useMemo(
    () =>
      flattenUniqueByKey(
        objectsQuery.data?.pages.map((page) => page.items),
        (item) => item.id,
      ),
    [objectsQuery.data],
  );
  const linkItems = useMemo(
    () =>
      flattenUniqueByKey(
        linksQuery.data?.pages.map((page) => page.items),
        (item) => item.id,
      ),
    [linksQuery.data],
  );
  const interfaceItems = useMemo(
    () =>
      flattenUniqueByKey(
        interfacesQuery.data?.pages.map((page) => page.items),
        (item) => item.id,
      ),
    [interfacesQuery.data],
  );
  const callableItems = useMemo(() => {
    const items = flattenUniqueByKey(
      callableQuery.data?.pages.map((page) => page.items),
      (item) => item.id,
    );
    return callableKind === 'query'
      ? items.filter(isGrantableQueryHit)
      : items.filter(isGrantableFunctionHit);
  }, [callableKind, callableQuery.data]);
  const actionItems = useMemo(
    () =>
      flattenUniqueByKey(
        actionsQuery.data?.pages.map((page) => page.items),
        (item) => item.id,
      ).filter((item) => item.kind === 'actionType'),
    [actionsQuery.data],
  );

  const activeListQuery =
    activeKind === 'objectType'
      ? objectsQuery
      : activeKind === 'linkType'
        ? linksQuery
        : activeKind === 'interface'
          ? interfacesQuery
          : activeKind === 'actionType'
            ? actionsQuery
            : callableQuery;

  const pickerError =
    activeListQuery && activeListQuery.isError && !shouldIgnoreReadError(activeListQuery.error)
      ? toUiError(activeListQuery.error, '已发布定义加载失败。')
      : null;

  const objectDetailError =
    objectDetailQuery.isError && !shouldIgnoreReadError(objectDetailQuery.error)
      ? toUiError(objectDetailQuery.error, '对象属性加载失败。')
      : null;

  const isObjectPropertiesReady =
    selectedResource?.kind !== 'objectType' ||
    (objectDetailQuery.isSuccess &&
      !objectDetailQuery.isError &&
      propertiesInitializedForId === selectedResource.id);

  const hasOptionalPropertiesSelected = selectedPropertyIds.some(
    (propId) => !requiredPropertyIds.has(propId),
  );
  const hasUnselectedNonSensitive = publishedProperties.some(
    (prop) => !prop.sensitive && prop.status !== 'deprecated' && !selectedPropertySet.has(prop.stableId),
  );
  const canAddAnother =
    !isEditMode && !effectiveExistingGrant && !!lockedBaseEtag && completeGrantsEtag === lockedBaseEtag;

  const canSubmitGrant =
    selectedResource?.kind === 'function' || selectedResource?.kind === 'query'
      ? selectedResource.status !== 'deprecated'
      : selectedResource?.kind === 'linkType'
        ? true
        : selectedResource?.kind === 'actionType'
          ? actionOperations.includes('validate')
          : isObjectPropertiesReady && operations.length > 0;

  const dialogTitle = confirmingNarrowing
    ? '确认收窄开放范围'
    : isEditMode
      ? '编辑开放范围'
      : '开放已发布资源';

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!saving) {
          onOpenChange(nextOpen);
        }
      }}
      title={dialogTitle}
      size="lg"
      footer={
        selectedResource ? (
          confirmingNarrowing ? (
            <>
              <Button
                kind="secondary"
                disabled={saving}
                onClick={() => {
                  setConfirmingNarrowing(false);
                }}
              >
                返回修改
              </Button>
              <Button kind="danger" loading={saving} onClick={() => handlePrimaryClick()}>
                确认收窄并保存
              </Button>
            </>
          ) : (
            <>
              <Button kind="secondary" disabled={saving} onClick={() => onOpenChange(false)}>
                取消
              </Button>
              {canAddAnother && (
                <Button
                  kind="secondary"
                  loading={saveIntent === 'continue'}
                  disabled={saving || !canSubmitGrant}
                  onClick={() => handlePrimaryClick(true)}
                >
                  保存并继续添加
                </Button>
              )}
              <Button
                kind="primary"
                loading={saveIntent === 'close'}
                disabled={saving || !canSubmitGrant}
                onClick={() => handlePrimaryClick()}
              >
                {effectiveExistingGrant ? '保存修改' : '确认开放'}
              </Button>
            </>
          )
        ) : (
          <Button kind="secondary" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
        )
      }
    >
      <div className={styles.grantDialogBody}>
        {staleNotice && (
          <div role="status" className={styles.staleNotice}>
            <span>{staleNotice}</span>
            <Button
              size="sm"
              kind="secondary"
              onClick={() => {
                onReloadConflict();
                onOpenChange(false);
              }}
            >
              关闭并核对
            </Button>
          </div>
        )}

        {submitError && (
          <ErrorNotice
            className={styles.grantErrorNotice}
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
            action={
              submitError.isConflict ? (
                <Button
                  size="sm"
                  onClick={() => {
                    onReloadConflict();
                    onOpenChange(false);
                  }}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}

        {unsupportedEditGrant ? (
          <div className={styles.inlineEmpty}>该资源包含当前不支持编辑的种类或操作，仅支持只读查看。</div>
        ) : !selectedResource && waitingForGrants ? (
          <div role="status" className={styles.inlineStatus}>
            {completeGrantsEtag === undefined
              ? '正在刷新开放范围…'
              : '开放范围已变化或未完整加载，请关闭后核对清单。'}
          </div>
        ) : !selectedResource ? (
          <div className={styles.resourcePickerStage}>
            <div className={styles.resourcePickerControls}>
              <div className={styles.segmentedGroup} role="tablist" aria-label="已发布资源类型">
                {GRANTABLE_RESOURCE_KINDS.map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    role="tab"
                    aria-selected={activeKind === kind}
                    className={cx(
                      styles.segmentedBtn,
                      activeKind === kind && styles.segmentedBtnActive,
                    )}
                    onClick={() => {
                      setActiveKind(kind);
                    }}
                  >
                    {formatGrantKind(kind)}
                  </button>
                ))}
              </div>

              <div className={styles.pickerSearchBox}>
                <Input
                  size="sm"
                  leadingIcon={GSearch}
                  value={searchInput}
                  placeholder={`筛选已发布${formatGrantKind(activeKind)}`}
                  aria-label={`筛选已发布${formatGrantKind(activeKind)}`}
                  onChange={(event) => setSearchInput(event.target.value)}
                />
              </div>
            </div>

            {pickerError ? (
              <ErrorNotice
                message={pickerError.message}
                requestId={pickerError.requestId ?? undefined}
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      void activeListQuery?.refetch();
                    }}
                  >
                    重试
                  </Button>
                }
              />
            ) : !activeListQuery || activeListQuery.isPending || activeListQuery.isError ? (
              <div role="status" className={styles.inlineStatus}>
                正在加载已发布{formatGrantKind(activeKind)}…
              </div>
            ) : (
              <>
                <div className={styles.candidateList} role="listbox" aria-label="可选已发布资源">
                  {activeKind === 'objectType' &&
                    (objectItems.length === 0 ? (
                      <div className={styles.inlineEmpty}>没有可开放的已发布对象类型。</div>
                    ) : (
                      objectItems.map((item) => {
                        const existing = grantedMap.get(item.id);
                        const blockedDeprecated = item.status === 'deprecated' && !existing;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={false}
                            disabled={blockedDeprecated}
                            className={styles.candidateRow}
                            onClick={() => handleSelectCandidate(toSelectedFromObject(item))}
                          >
                            <span className={styles.candidateMain}>
                              <span className={styles.candidateName}>{item.name}</span>
                              {item.apiName && (
                                <code className={styles.monoMuted}>{item.apiName}</code>
                              )}
                            </span>
                            <span className={styles.candidateTags}>
                              {existing && <span className={styles.tagInfo}>已开放</span>}
                              {item.status === 'trial' && (
                                <span className={styles.tagNeutral}>试用</span>
                              )}
                              {item.status === 'deprecated' && (
                                <span className={styles.tagWarn}>已停用</span>
                              )}
                            </span>
                          </button>
                        );
                      })
                    ))}

                  {activeKind === 'linkType' &&
                    (linkItems.length === 0 ? (
                      <div className={styles.inlineEmpty}>没有可开放的已发布链接类型。</div>
                    ) : (
                      linkItems.map((item) => {
                        const existing = grantedMap.get(item.id);
                        const blockedDeprecated = item.status === 'deprecated' && !existing;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={false}
                            disabled={blockedDeprecated}
                            className={styles.candidateRow}
                            onClick={() => handleSelectCandidate(toSelectedFromLink(item))}
                          >
                            <span className={styles.candidateMain}>
                              <span className={styles.candidateName}>{item.name}</span>
                              {item.apiName && (
                                <code className={styles.monoMuted}>{item.apiName}</code>
                              )}
                              <span className={styles.candidateSub}>
                                {item.fromName} → {item.toName}
                              </span>
                            </span>
                            <span className={styles.candidateTags}>
                              {existing && <span className={styles.tagInfo}>已开放</span>}
                              {item.status === 'trial' && (
                                <span className={styles.tagNeutral}>试用</span>
                              )}
                              {item.status === 'deprecated' && (
                                <span className={styles.tagWarn}>已停用</span>
                              )}
                            </span>
                          </button>
                        );
                      })
                    ))}

                  {activeKind === 'interface' &&
                    (interfaceItems.length === 0 ? (
                      <div className={styles.inlineEmpty}>没有可开放的已发布接口。</div>
                    ) : (
                      interfaceItems.map((item) => {
                        const existing = grantedMap.get(item.id);
                        const blockedDeprecated = item.status === 'deprecated' && !existing;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={false}
                            disabled={blockedDeprecated}
                            className={styles.candidateRow}
                            onClick={() => handleSelectCandidate(toSelectedFromInterface(item))}
                          >
                            <span className={styles.candidateMain}>
                              <span className={styles.candidateName}>{item.name}</span>
                              {item.apiName && (
                                <code className={styles.monoMuted}>{item.apiName}</code>
                              )}
                            </span>
                            <span className={styles.candidateTags}>
                              {existing && <span className={styles.tagInfo}>已开放</span>}
                              {item.status === 'trial' && (
                                <span className={styles.tagNeutral}>试用</span>
                              )}
                              {item.status === 'deprecated' && (
                                <span className={styles.tagWarn}>已停用</span>
                              )}
                            </span>
                          </button>
                        );
                      })
                    ))}

                  {(activeKind === 'function' || activeKind === 'query') &&
                    (callableItems.length === 0 ? (
                      <div className={styles.inlineEmpty}>
                        没有可开放的已发布{formatGrantKind(activeKind)}。
                      </div>
                    ) : (
                      callableItems.map((item) => {
                        const existing = grantedMap.get(item.id);
                        const disabled = item.status === 'deprecated' || Boolean(existing);
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={false}
                            disabled={disabled}
                            className={styles.candidateRow}
                            onClick={() => handleSelectCandidate(toSelectedCallable(item))}
                          >
                            <span className={styles.candidateMain}>
                              <span className={styles.candidateName}>{item.name}</span>
                              {item.apiName && (
                                <code className={styles.monoMuted}>{item.apiName}</code>
                              )}
                              {item.objectTypeName && (
                                <span className={styles.candidateSub}>{item.objectTypeName}</span>
                              )}
                            </span>
                            <span className={styles.candidateTags}>
                              <span className={styles.tagNeutral}>
                                {formatImplementationKind(item.implementationKind)}
                              </span>
                              {item.kind === 'function' && item.category && (
                                <span className={styles.tagNeutral}>
                                  {formatFunctionCategory(item.category)}
                                </span>
                              )}
                              {item.kind === 'query' && item.operation && (
                                <span className={styles.tagNeutral}>
                                  {formatQueryOperation(item.operation)}
                                </span>
                              )}
                              {existing && <span className={styles.tagInfo}>已开放</span>}
                              {item.status === 'trial' && (
                                <span className={styles.tagNeutral}>试用</span>
                              )}
                              {item.status === 'deprecated' && (
                                <span className={styles.tagWarn}>已停用</span>
                              )}
                            </span>
                          </button>
                        );
                      })
                    ))}

                  {activeKind === 'actionType' &&
                    (actionItems.length === 0 ? (
                      <div className={styles.inlineEmpty}>没有可开放的已发布行动类型。</div>
                    ) : (
                      actionItems.map((item) => {
                        const existing = grantedMap.get(item.id);
                        const blockedDeprecated = item.status === 'deprecated' && !existing;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="option"
                            aria-selected={false}
                            disabled={blockedDeprecated}
                            className={styles.candidateRow}
                            onClick={() => handleSelectCandidate(toSelectedFromAction(item))}
                          >
                            <span className={styles.candidateMain}>
                              <span className={styles.candidateName}>{item.name}</span>
                              {item.apiName && (
                                <code className={styles.monoMuted}>{item.apiName}</code>
                              )}
                              {item.objectTypeName && (
                                <span className={styles.candidateSub}>{item.objectTypeName}</span>
                              )}
                            </span>
                            <span className={styles.candidateTags}>
                              {existing && <span className={styles.tagInfo}>已开放</span>}
                              {item.status === 'trial' && (
                                <span className={styles.tagNeutral}>试用</span>
                              )}
                              {item.status === 'deprecated' && (
                                <span className={styles.tagWarn}>已停用</span>
                              )}
                            </span>
                          </button>
                        );
                      })
                    ))}
                </div>

                {activeListQuery.hasNextPage && (
                  <div className={styles.loadMoreBar}>
                    <Button
                      size="sm"
                      kind="secondary"
                      loading={activeListQuery.isFetchingNextPage}
                      onClick={() => {
                        void activeListQuery.fetchNextPage();
                      }}
                    >
                      加载更多{formatGrantKind(activeKind)}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : confirmingNarrowing ? (
          <div className={styles.confirmBody}>
            <dl className={styles.confirmMeta}>
              <div>
                <dt>消费应用</dt>
                <dd>
                  <span>{appName}</span>
                  <code className={styles.monoMuted}>{appApiName}</code>
                </dd>
              </div>
              <div>
                <dt>资源</dt>
                <dd>
                  <span>{selectedResource.name}</span>
                  {selectedResource.apiName && (
                    <code className={styles.monoMuted}> {selectedResource.apiName}</code>
                  )}
                  <span className={styles.tagNeutral}>{formatGrantKind(selectedResource.kind)}</span>
                </dd>
              </div>
              {narrowingDiff.removedOperations.length > 0 && (
                <div>
                  <dt>将收回操作</dt>
                  <dd>
                    {narrowingDiff.removedOperations.map(formatGrantOperation).join('、')}
                  </dd>
                </div>
              )}
              {narrowingDiff.removedProperties.length > 0 && (
                <div>
                  <dt>将收回属性 ({narrowingDiff.removedProperties.length})</dt>
                  <dd className={styles.removedPropList}>
                    {narrowingDiff.removedProperties.map((propId) => {
                      const info = propertyLabelMap.get(propId);
                      return (
                        <span key={propId} className={styles.removedPropItem}>
                          <span>{info?.name ?? propId}</span>
                          {info?.apiName && <code className={styles.monoMuted}>{info.apiName}</code>}
                        </span>
                      );
                    })}
                  </dd>
                </div>
              )}
            </dl>
          </div>
        ) : (
          <div className={styles.grantConfigStage}>
            <div className={styles.selectedResourceBar}>
              <div className={styles.selectedResourceMeta}>
                <span className={styles.tagNeutral}>{formatGrantKind(selectedResource.kind)}</span>
                <strong className={styles.selectedResourceName}>{selectedResource.name}</strong>
                {selectedResource.apiName && (
                  <code className={styles.monoMuted}>{selectedResource.apiName}</code>
                )}
                {selectedResource.implementationKind && (
                  <span className={styles.tagNeutral}>
                    {formatImplementationKind(selectedResource.implementationKind)}
                  </span>
                )}
                {selectedResource.category && (
                  <span className={styles.tagNeutral}>
                    {formatFunctionCategory(selectedResource.category)}
                  </span>
                )}
                {selectedResource.queryOperation && (
                  <span className={styles.tagNeutral}>
                    {formatQueryOperation(selectedResource.queryOperation)}
                  </span>
                )}
                {selectedResource.objectTypeName && (
                  <span className={styles.candidateSub}>{selectedResource.objectTypeName}</span>
                )}
                {(selectedResource.status === 'deprecated' || objectDoc?.status === 'deprecated') && (
                  <span className={styles.tagWarn}>已停用</span>
                )}
              </div>
              {!isEditMode && (
                <Button
                  size="sm"
                  kind="ghost"
                  disabled={saving}
                  onClick={() => {
                    setSelectedResource(null);
                    setSubmitError(null);
                    setConfirmingNarrowing(false);
                  }}
                >
                  重选资源
                </Button>
              )}
            </div>

            {selectedResource.kind === 'function' || selectedResource.kind === 'query' ? (
              <div className={styles.readonlyField}>
                <span className={styles.fieldLabel}>允许操作</span>
                <div className={styles.tagRow}>
                  <span className={styles.tagInfo}>{formatGrantOperation('call')}</span>
                </div>
              </div>
            ) : selectedResource.kind === 'actionType' ? (
              <fieldset className={styles.fieldset}>
                <legend className={styles.fieldLabel}>允许操作</legend>
                <div className={styles.checkboxRow}>
                  <label className={styles.checkboxLabel}>
                    <input
                      type="checkbox"
                      checked={actionOperations.includes('validate')}
                      disabled={saving}
                      onChange={() => toggleActionOperation('validate')}
                    />
                    <span>{formatGrantOperation('validate')}</span>
                  </label>

                  <label className={styles.checkboxLabel}>
                    <input
                      type="checkbox"
                      checked={actionOperations.includes('submit')}
                      disabled={saving || !actionOperations.includes('validate')}
                      onChange={() => toggleActionOperation('submit')}
                    />
                    <span>{formatGrantOperation('submit')}</span>
                  </label>
                </div>
              </fieldset>
            ) : (
              <fieldset className={styles.fieldset}>
                <legend className={styles.fieldLabel}>允许操作</legend>
                <div className={styles.checkboxRow}>
                  <label className={styles.checkboxLabel}>
                    <input
                      type="checkbox"
                      checked={operations.includes('read')}
                      disabled={saving || selectedResource.kind === 'linkType'}
                      onChange={() => toggleOperation('read')}
                    />
                    <span>{formatGrantOperation('read')}</span>
                  </label>

                  {(selectedResource.kind === 'objectType' ||
                    selectedResource.kind === 'interface') && (
                    <label className={styles.checkboxLabel}>
                      <input
                        type="checkbox"
                        checked={operations.includes('aggregate')}
                        disabled={saving}
                        onChange={() => toggleOperation('aggregate')}
                      />
                      <span>{formatGrantOperation('aggregate')}</span>
                    </label>
                  )}
                </div>
              </fieldset>
            )}

            {selectedResource.kind === 'objectType' && (
              <div className={styles.propertySection}>
                <div className={styles.propertyHeader}>
                  <span className={styles.fieldLabel}>
                    开放属性（已选 {selectedPropertyIds.length} / {publishedProperties.length}）
                  </span>
                  <div className={styles.rowActions}>
                    {isObjectPropertiesReady && hasUnselectedNonSensitive && (
                      <Button size="sm" kind="ghost" disabled={saving} onClick={selectNonSensitiveProperties}>
                        全选非敏感属性
                      </Button>
                    )}
                    {hasOptionalPropertiesSelected && (
                      <Button size="sm" kind="ghost" disabled={saving} onClick={resetToRequiredProperties}>
                        仅留必选
                      </Button>
                    )}
                  </div>
                </div>

                {objectDetailError ? (
                  <ErrorNotice
                    message={objectDetailError.message}
                    requestId={objectDetailError.requestId ?? undefined}
                    action={
                      <Button
                        size="sm"
                        onClick={() => {
                          void objectDetailQuery.refetch();
                        }}
                      >
                        重试
                      </Button>
                    }
                  />
                ) : objectDetailQuery.isPending || objectDetailQuery.isError ? (
                  <div role="status" className={styles.inlineStatus}>
                    正在加载已发布属性…
                  </div>
                ) : publishedProperties.length === 0 ? (
                  <div className={styles.inlineEmpty}>该对象类型暂无已发布属性。</div>
                ) : (
                  <>
                    {publishedProperties.length > 8 && (
                      <Input
                        size="sm"
                        leadingIcon={GSearch}
                        value={propertyFilter}
                        placeholder="按属性名或 API 名筛选"
                        aria-label="筛选属性"
                        onChange={(event) => setPropertyFilter(event.target.value)}
                      />
                    )}
                    <div className={styles.propertyList}>
                      {filteredProperties.map((prop) => {
                        const isPk = prop.stableId === primaryKeyId;
                        const isTitle = prop.stableId === titlePropId;
                        const required = isPk || isTitle;
                        const checked = selectedPropertySet.has(prop.stableId);
                        const propName = prop.name?.trim() || prop.apiName?.trim() || prop.stableId;

                        return (
                          <label
                            key={prop.stableId}
                            className={cx(
                              styles.propertyItem,
                              checked && styles.propertyItemChecked,
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={saving || required}
                              onChange={() => toggleProperty(prop.stableId)}
                            />
                            <span className={styles.propertyInfo}>
                              <span className={styles.propertyName}>{propName}</span>
                              {prop.apiName && (
                                <code className={styles.monoMuted}>{prop.apiName}</code>
                              )}
                            </span>
                            <span className={styles.propertyTags}>
                              {isPk && <span className={styles.tagInfo}>主键</span>}
                              {isTitle && <span className={styles.tagInfo}>标题</span>}
                              {prop.baseType && (
                                <span className={styles.tagNeutral}>
                                  {formatBaseType(prop.baseType)}
                                </span>
                              )}
                              {prop.searchable && (
                                <span className={styles.tagNeutral}>可搜索</span>
                              )}
                              {prop.sensitive && <span className={styles.tagWarn}>敏感</span>}
                              {prop.status === 'deprecated' && (
                                <span className={styles.tagWarn}>已停用</span>
                              )}
                            </span>
                          </label>
                        );
                      })}
                      {filteredProperties.length === 0 && (
                        <div className={styles.inlineEmpty}>没有匹配的属性。</div>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
