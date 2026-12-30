// 管理员成员预览面板：调用 GET /consumers/{app}/preview?member=...&client=... 呈现服务端计算的权限交集与工具授权上限。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useId, useMemo, useState } from 'react';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { shouldIgnoreReadError, toUiError } from '../../../shared/api/accessApi';
import {
  buildConsumerPreviewQueryKey,
  buildMemberDetailQueryKey,
  type CatalogDefinition,
  type CatalogKind,
  type Consumer,
  type ConsumerClient,
  getMember,
  previewConsumer,
} from '../../../shared/api/consumers';
import { ApiProblemError } from '../../../shared/api/requests';
import {
  Button,
  cx,
  EmptyState,
  ErrorNotice,
  GSearch,
  IconRefresh,
  Input,
  Select,
  type SelectOption,
} from '../../../shared/ui';
import {
  formatBaseType,
  formatCatalogKind,
  formatCatalogStatus,
  formatConsumerPurpose,
  formatFunctionCategory,
  formatImplementationKind,
  formatGrantOperation,
  formatPropertyRole,
  formatQueryOperation,
} from '../model/consumerValidation';
import { MemberPicker, type SelectedMemberSummary } from './MemberPicker';
import styles from '../ConsumerAppsPage.module.css';

/** 只展示服务端为该应用与成员算出的目录，不从有管理权限的工作台补取定义。 */
function CatalogMeaning({definition: item}: {definition: CatalogDefinition}): ReactElement | null {
  const parameters = Object.entries(item.parameters ?? {}).map(([id, value]) =>
    typeof value.name === 'string' && value.name !== id ? `${value.name}（${id}）` : id,
  );
  const conditions = (item.conditions ?? [])
    .map(rule => typeof rule.message === 'string' ? rule.message : '')
    .filter(Boolean);
  const rows: [string, string | undefined][] = [
    ['业务说明', item.description],
    ['别名', item.aliases?.join('、')],
    ['一条记录代表', item.grain],
    ['主键', item.primaryKey?.property],
    ['标题属性', item.displayProperty],
    ['从起点看', item.ends?.from.sentence || item.ends?.from.name],
    ['从终点看', item.ends?.to.sentence || item.ends?.to.name],
    ['工具说明', item.toolDescription],
    ['参数', parameters.join('、')],
    ['提交条件提示', conditions.join('；')],
    ['执行效果', item.effect],
  ];
  const details = rows.filter(([key, value])=>value && !(key === '业务说明' && item.toolDescription === value));
  if (!details.length) return null;
  return (
    <details className={styles.meaning}>
      <summary aria-label={`查看 ${item.name} 的消费定义`}>查看消费定义</summary>
      <dl>{details.map(([key, value]) => (
        <div key={key}><dt>{key}</dt><dd>{value}</dd></div>
      ))}</dl>
    </details>
  );
}

export interface ConsumerPreviewPanelProps {
  app: Consumer;
  clients: readonly ConsumerClient[];
  clientsLoading: boolean;
  clientsError: boolean;
  clientsErrorObj: unknown;
  clientsHasNextPage: boolean;
  clientsFetchingNextPage: boolean;
  onRetryClients: () => void;
  onLoadMoreClients: () => void;
  onGoToClients: () => void;
  selectedMemberId: string;
  selectedMemberSummary: SelectedMemberSummary | null;
  selectedClientId: string;
  onSelectMember: (member: SelectedMemberSummary) => void;
  onHydrateMember: (member: SelectedMemberSummary) => void;
  onInvalidMember: () => void;
  onSelectClientId: (clientId: string) => void;
}

const KNOWN_OTHER_KIND_ORDER = [
  'linkType',
  'interface',
  'function',
  'query',
  'actionType',
  'sharedProperty',
  'valueType',
] as const satisfies readonly CatalogKind[];

function formatRowScope(scope: { rows: string; plants: Array<string> }): string {
  if (scope.rows === 'all') {
    return '全部行';
  }
  if (scope.rows === 'none') {
    return '无可读行';
  }
  if (scope.rows === 'plants') {
    if (scope.plants.length === 0) {
      return '未授予范围值';
    }
    return `授权范围：${scope.plants.join('、')}`;
  }
  return scope.rows;
}

/** 渲染管理员成员权限预览：严格以服务端返回为准，停用应用不发预览请求，切换参数或失败时不残留旧预览。 */
export function ConsumerPreviewPanel({
  app,
  clients,
  clientsLoading,
  clientsError,
  clientsErrorObj,
  clientsHasNextPage,
  clientsFetchingNextPage,
  onRetryClients,
  onLoadMoreClients,
  onGoToClients,
  selectedMemberId,
  selectedMemberSummary,
  selectedClientId,
  onSelectMember,
  onHydrateMember,
  onInvalidMember,
  onSelectClientId,
}: ConsumerPreviewPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();
  const [defFilter, setDefFilter] = useState('');
  const headingPrefix = useId();
  const toolsHeadingId = `${headingPrefix}-tools`;
  const scopesHeadingId = `${headingPrefix}-scopes`;
  const defsHeadingId = `${headingPrefix}-defs`;

  const isAppDisabled = app.status !== 'active';

  const selectedClientValid = useMemo(
    () => clients.some((client) => client.id === selectedClientId),
    [clients, selectedClientId],
  );

  // 恢复的客户端编号位于后续分页时自动续读，避免误清有效选择
  useEffect(() => {
    if (
      !isAppDisabled &&
      selectedClientId &&
      !selectedClientValid &&
      clientsHasNextPage &&
      !clientsFetchingNextPage &&
      !clientsLoading &&
      !clientsError
    ) {
      onLoadMoreClients();
    }
  }, [
    clientsError,
    clientsFetchingNextPage,
    clientsHasNextPage,
    clientsLoading,
    isAppDisabled,
    onLoadMoreClients,
    selectedClientId,
    selectedClientValid,
  ]);

  const needsMemberHydration =
    !isAppDisabled &&
    !clientsLoading &&
    !clientsError &&
    clients.length > 0 &&
    Boolean(selectedMemberId) &&
    selectedMemberSummary?.id !== selectedMemberId;

  const memberDetailQuery = useQuery({
    queryKey: buildMemberDetailQueryKey(queryScope, selectedMemberId),
    enabled: needsMemberHydration,
    staleTime: 0,
    gcTime: 0,
    queryFn: ({ signal }) => getMember(requestClient, selectedMemberId, signal),
  });

  useEffect(() => {
    if (!needsMemberHydration) {
      return;
    }
    if (memberDetailQuery.isSuccess && memberDetailQuery.data.id === selectedMemberId) {
      if (memberDetailQuery.data.status === 'active') {
        onHydrateMember({
          id: memberDetailQuery.data.id,
          name: memberDetailQuery.data.name,
          email: memberDetailQuery.data.email,
        });
      } else {
        onInvalidMember();
      }
      return;
    }
    if (
      memberDetailQuery.isError &&
      memberDetailQuery.error instanceof ApiProblemError &&
      memberDetailQuery.error.problem.status === 404
    ) {
      onInvalidMember();
    }
  }, [
    memberDetailQuery.data,
    memberDetailQuery.error,
    memberDetailQuery.isError,
    memberDetailQuery.isSuccess,
    needsMemberHydration,
    onHydrateMember,
    onInvalidMember,
    selectedMemberId,
  ]);

  const hydratedMember =
    selectedMemberSummary?.id === selectedMemberId
      ? selectedMemberSummary
      : memberDetailQuery.isSuccess &&
          memberDetailQuery.data.id === selectedMemberId &&
          memberDetailQuery.data.status === 'active'
        ? {
            id: memberDetailQuery.data.id,
            name: memberDetailQuery.data.name,
            email: memberDetailQuery.data.email,
          }
        : null;

  const memberValidated = Boolean(selectedMemberId && hydratedMember);
  const memberLookupError =
    needsMemberHydration &&
    memberDetailQuery.isError &&
    !shouldIgnoreReadError(memberDetailQuery.error) &&
    !(
      memberDetailQuery.error instanceof ApiProblemError &&
      memberDetailQuery.error.problem.status === 404
    );
  const memberLookupErrorInfo = memberLookupError
    ? toUiError(memberDetailQuery.error, '已选成员核验失败。')
    : null;
  const hydratingMember =
    needsMemberHydration &&
    !memberValidated &&
    !memberLookupError &&
    (memberDetailQuery.isPending || memberDetailQuery.isFetching || memberDetailQuery.isError);
  const resolvingClient =
    !isAppDisabled &&
    Boolean(selectedClientId) &&
    !selectedClientValid &&
    (clientsHasNextPage || clientsFetchingNextPage);

  const clientOptions = useMemo<SelectOption<string>[]>(
    () =>
      clients.map((client) => ({
        value: client.id,
        label: `${client.clientId} · ${formatConsumerPurpose(client.purpose)}`,
        description: `登记编号 ${client.id}`,
      })),
    [clients],
  );

  const canFetchPreview =
    !isAppDisabled && memberValidated && Boolean(selectedClientId) && selectedClientValid;

  const previewQuery = useQuery({
    queryKey: buildConsumerPreviewQueryKey(queryScope, {
      appId: app.id,
      memberId: selectedMemberId,
      clientId: selectedClientId,
    }),
    enabled: canFetchPreview,
    staleTime: 0,
    gcTime: 0,
    queryFn: ({ signal }) =>
      previewConsumer(
        requestClient,
        app.id,
        {
          memberId: selectedMemberId,
          clientId: selectedClientId,
        },
        signal,
      ),
  });

  // 切换成员、客户端或正在重取时清掉展示数据，杜绝闪现旧权限或他人数据
  const activePreview =
    canFetchPreview && !previewQuery.isFetching && !previewQuery.isError && previewQuery.isSuccess
      ? previewQuery.data
      : null;

  const objectNameById = useMemo<Map<string, string>>(() => {
    const map = new Map<string, string>();
    if (!activePreview) {
      return map;
    }
    for (const def of activePreview.definitions) {
      if (def.kind === 'objectType') {
        map.set(def.id, def.name);
      }
    }
    return map;
  }, [activePreview]);

  const groupedDefinitions = useMemo(() => {
    if (!activePreview) {
      return null;
    }
    const keyword = defFilter.trim().toLowerCase();
    const matchesKeyword = (def: CatalogDefinition): boolean => {
      if (!keyword) {
        return true;
      }
      return [
        def.name, def.id, ...(def.aliases ?? []), def.description, def.toolDescription,
        def.ends?.from.name, def.ends?.to.name, def.ends?.from.apiName, def.ends?.to.apiName,
      ].some(term => term?.toLowerCase().includes(keyword));
    };

    const objectTypes = activePreview.definitions.filter((def) => def.kind === 'objectType');
    const properties = activePreview.definitions.filter((def) => def.kind === 'property');
    const propsByObject = new Map<string, CatalogDefinition[]>();
    const orphanProperties: CatalogDefinition[] = [];
    const objectIdSet = new Set(objectTypes.map((obj) => obj.id));

    for (const prop of properties) {
      if (prop.objectType && objectIdSet.has(prop.objectType)) {
        const list = propsByObject.get(prop.objectType) ?? [];
        list.push(prop);
        propsByObject.set(prop.objectType, list);
      } else {
        orphanProperties.push(prop);
      }
    }

    const filteredObjects = objectTypes
      .map((obj) => {
        const allProps = propsByObject.get(obj.id) ?? [];
        if (!keyword) {
          return { obj, props: allProps };
        }
        const objMatched = matchesKeyword(obj);
        const matchedProps = allProps.filter(matchesKeyword);
        if (!objMatched && matchedProps.length === 0) {
          return null;
        }
        return { obj, props: objMatched ? allProps : matchedProps };
      })
      .filter(
        (entry): entry is { obj: CatalogDefinition; props: CatalogDefinition[] } => entry !== null,
      );

    const filteredOrphans = orphanProperties.filter(matchesKeyword);

    const otherKindsSet = new Set<CatalogKind>();
    for (const def of activePreview.definitions) {
      if (def.kind !== 'objectType' && def.kind !== 'property') {
        otherKindsSet.add(def.kind);
      }
    }
    const orderedOtherKinds: CatalogKind[] = [];
    for (const knownKind of KNOWN_OTHER_KIND_ORDER) {
      if (otherKindsSet.has(knownKind)) {
        orderedOtherKinds.push(knownKind);
        otherKindsSet.delete(knownKind);
      }
    }
    for (const extraKind of otherKindsSet) {
      orderedOtherKinds.push(extraKind);
    }

    const otherGroups = orderedOtherKinds
      .map((kind) => ({
        kind,
        items: activePreview.definitions.filter((def) => def.kind === kind && matchesKeyword(def)),
      }))
      .filter((group) => group.items.length > 0);

    return {
      objects: filteredObjects,
      orphanProperties: filteredOrphans,
      otherGroups,
      totalFiltered:
        filteredObjects.length +
        filteredOrphans.length +
        otherGroups.reduce((sum, group) => sum + group.items.length, 0),
    };
  }, [activePreview, defFilter]);

  if (isAppDisabled) {
    return <EmptyState message="应用已停用，恢复启用后可预览。" />;
  }

  if (clientsError && !shouldIgnoreReadError(clientsErrorObj)) {
    const parsed = toUiError(clientsErrorObj, '客户端列表加载失败。');
    return (
      <ErrorNotice
        message={parsed.message}
        requestId={parsed.requestId ?? undefined}
        action={
          <Button size="sm" onClick={onRetryClients}>
            重试
          </Button>
        }
      />
    );
  }

  if (clientsLoading) {
    return (
      <div role="status" className={styles.loadingState}>
        正在加载应用客户端…
      </div>
    );
  }

  if (clients.length === 0) {
    return (
      <EmptyState
        message="尚未登记客户端。"
        action={
          <Button kind="primary" size="sm" onClick={onGoToClients}>
            登记客户端
          </Button>
        }
      />
    );
  }

  const showPreviewError =
    canFetchPreview && previewQuery.isError && !shouldIgnoreReadError(previewQuery.error);
  const previewErrorInfo = showPreviewError
    ? toUiError(previewQuery.error, '成员预览加载失败。')
    : null;

  const hasPreviewBody =
    hydratingMember ||
    resolvingClient ||
    Boolean(memberLookupError && memberLookupErrorInfo) ||
    canFetchPreview;

  return (
    <div className={styles.sectionBlock}>
      <div className={cx(styles.previewControls, hasPreviewBody && styles.previewControlsWithBody)}>
        <MemberPicker
          label="在用成员"
          value={hydratedMember?.id ?? ''}
          selectedName={hydratedMember?.name}
          selectedEmail={hydratedMember?.email ?? null}
          enabled
          placeholder={hydratingMember ? '正在核验已选成员…' : '选择在用成员'}
          className={styles.previewControlItem}
          onChange={onSelectMember}
        />

        <div className={styles.previewClientControl}>
          <Select
            label="已登记客户端"
            options={clientOptions}
            value={selectedClientValid ? selectedClientId : null}
            placeholder="选择本应用客户端"
            onValueChange={(nextId) => {
              onSelectClientId(nextId ?? '');
            }}
          />
          {clientsHasNextPage && (
            <Button
              size="sm"
              kind="secondary"
              loading={clientsFetchingNextPage}
              onClick={onLoadMoreClients}
            >
              加载更多客户端
            </Button>
          )}
        </div>

        <div className={styles.previewRefreshWrap}>
          <Button
            size="md"
            kind="secondary"
            icon={IconRefresh}
            disabled={!canFetchPreview}
            loading={previewQuery.isFetching}
            onClick={() => {
              void previewQuery.refetch();
            }}
          >
            刷新预览
          </Button>
        </div>
      </div>

      {memberLookupError && memberLookupErrorInfo ? (
        <ErrorNotice
          message={memberLookupErrorInfo.message}
          requestId={memberLookupErrorInfo.requestId ?? undefined}
          action={
            <Button
              size="sm"
              onClick={() => {
                void memberDetailQuery.refetch();
              }}
            >
              重试
            </Button>
          }
        />
      ) : hydratingMember || resolvingClient ? (
        <div role="status" className={styles.loadingState}>
          正在核验预览条件…
        </div>
      ) : !canFetchPreview ? null : previewQuery.isPending ||
        previewQuery.isFetching ||
        (previewQuery.isError && !showPreviewError) ? (
        <div role="status" className={styles.loadingState}>
          正在计算成员预览…
        </div>
      ) : showPreviewError && previewErrorInfo ? (
        <ErrorNotice
          message={previewErrorInfo.message}
          requestId={previewErrorInfo.requestId ?? undefined}
          action={
            <Button
              size="sm"
              onClick={() => {
                void previewQuery.refetch();
              }}
            >
              重试
            </Button>
          }
        />
      ) : activePreview ? (
        <div className={styles.previewResults}>
          <div className={styles.previewSummaryBar}>
            <div className={styles.summaryDatum}>
              <span className={styles.summaryLabel}>发布版本</span>
              <code className={styles.summaryValue}>#{activePreview.release}</code>
            </div>
            <div className={styles.summaryDatum}>
              <span className={styles.summaryLabel}>可见定义</span>
              <span className={styles.summaryValue}>{activePreview.definitions.length}</span>
            </div>
            <div className={styles.summaryDatum}>
              <span className={styles.summaryLabel}>可用工具范围</span>
              <div className={styles.tagRow}>
                <span className={styles.summaryValue}>
                  {activePreview.tools.length > 0 && '最多 '}{activePreview.tools.length} 项
                </span>
                {activePreview.tools.length > 0 && (
                  <span className={styles.summaryLabel}>实际调用还需登录令牌授权</span>
                )}
              </div>
            </div>
          </div>

          <section className={styles.previewSection} aria-labelledby={toolsHeadingId}>
            <h3 id={toolsHeadingId} className={styles.previewHeading}>
              工具清单
            </h3>
            {activePreview.tools.length === 0 ? (
              <div className={styles.inlineEmpty}>无授权工具。</div>
            ) : (
              <div className={styles.toolChips}>
                {activePreview.tools.map((toolName) => (
                  <code key={toolName} className={styles.toolChip}>
                    {toolName}
                  </code>
                ))}
              </div>
            )}
          </section>

          <section className={styles.previewSection} aria-labelledby={scopesHeadingId}>
            <h3 id={scopesHeadingId} className={styles.previewHeading}>
              数据范围与字段
            </h3>
            {activePreview.scopes.length === 0 ? (
              <div className={styles.inlineEmpty}>无可访问对象类型。</div>
            ) : (
              <div className={styles.tableWrap}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">对象类型</th>
                      <th scope="col">允许操作</th>
                      <th scope="col">可见数据范围</th>
                      <th scope="col">未开放字段</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activePreview.scopes.map((scope) => {
                      const displayName = objectNameById.get(scope.objectType);
                      return (
                        <tr key={scope.objectType}>
                          <td>
                            <div className={styles.cellStack}>
                              {displayName && (
                                <span className={styles.cellTitle}>{displayName}</span>
                              )}
                              <code className={styles.monoMuted}>{scope.objectType}</code>
                            </div>
                          </td>
                          <td>
                            <div className={styles.tagRow}>
                              {scope.operations.map((op) => (
                                <span key={op} className={styles.tagInfo}>
                                  {formatGrantOperation(op)}
                                </span>
                              ))}
                            </div>
                          </td>
                          <td>{formatRowScope(scope)}</td>
                          <td>
                            {scope.withheld.length === 0 ? (
                              '无'
                            ) : (
                              <div className={styles.tagRow}>
                                {scope.withheld.map((propName) => (
                                  <code key={propName} className={styles.tagWarnMono}>
                                    {propName}
                                  </code>
                                ))}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className={styles.previewSection} aria-labelledby={defsHeadingId}>
            <div className={styles.previewSectionHeader}>
              <h3 id={defsHeadingId} className={styles.previewHeading}>
                可见定义与属性
              </h3>
              {activePreview.definitions.length > 6 && (
                <div className={styles.toolbarSearch}>
                  <Input
                    size="sm"
                    leadingIcon={GSearch}
                    value={defFilter}
                    placeholder="筛选预览定义"
                    aria-label="筛选预览定义"
                    onChange={(event) => setDefFilter(event.target.value)}
                  />
                </div>
              )}
            </div>

            {activePreview.definitions.length === 0 ? (
              <div className={styles.inlineEmpty}>该成员经此客户端无可访问定义。</div>
            ) : groupedDefinitions && groupedDefinitions.totalFiltered === 0 ? (
              <EmptyState
                message="没有匹配的预览定义。"
                action={
                  <Button size="sm" kind="secondary" onClick={() => setDefFilter('')}>
                    清空筛选
                  </Button>
                }
              />
            ) : groupedDefinitions ? (
              <div className={styles.defGroupStack}>
                {groupedDefinitions.objects.length > 0 && (
                  <div className={styles.defGroup}>
                    <h4 className={styles.defGroupTitle}>
                      对象类型（{groupedDefinitions.objects.length}）
                    </h4>
                    <div className={styles.defObjectList}>
                      {groupedDefinitions.objects.map(({ obj, props }) => (
                        <div key={obj.id} className={styles.defObjectBlock}>
                          <div className={styles.defHeaderRow}>
                            <span className={styles.defIdentity}>
                              <strong className={styles.cellTitle}>{obj.name}</strong>
                              <code className={styles.monoMuted}>{obj.id}</code>
                              <code className={styles.monoMuted}>v{obj.version}</code>
                            </span>
                            <span className={styles.tagRow}>
                              <span
                                className={cx(
                                  obj.status === 'deprecated'
                                    ? styles.tagWarn
                                    : obj.status === 'recommended'
                                      ? styles.tagInfo
                                      : styles.tagNeutral,
                                )}
                              >
                                {formatCatalogStatus(obj.status)}
                              </span>
                              {obj.replacedBy && (
                                <span className={styles.tagWarn}>
                                  替代：<code>{obj.replacedBy}</code>
                                </span>
                              )}
                            </span>
                          </div>

                          <CatalogMeaning definition={obj} />
                          {props.length > 0 && (
                            <div className={styles.defPropGrid}>
                              {props.map((prop) => (
                                <div key={prop.id} className={styles.defPropRow}>
                                  <span className={styles.propertyInfo}>
                                    <span className={styles.propertyName}>{prop.name}</span>
                                    <code className={styles.monoMuted}>{prop.id}</code>
                                  </span>
                                  <span className={styles.propertyTags}>
                                    {prop.baseType && (
                                      <span className={styles.tagNeutral}>
                                        {formatBaseType(prop.baseType)}
                                      </span>
                                    )}
                                    {prop.role && (
                                      <span className={styles.tagNeutral}>
                                        {formatPropertyRole(prop.role)}
                                      </span>
                                    )}
                                    {prop.unit && (
                                      <span className={styles.tagNeutral}>{prop.unit}</span>
                                    )}
                                    {prop.searchable && (
                                      <span className={styles.tagNeutral}>可搜索</span>
                                    )}
                                    {prop.filterable && (
                                      <span className={styles.tagNeutral}>可筛选</span>
                                    )}
                                    {prop.aggregatable && (
                                      <span className={styles.tagNeutral}>可统计</span>
                                    )}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {groupedDefinitions.orphanProperties.length > 0 && (
                  <div className={styles.defGroup}>
                    <h4 className={styles.defGroupTitle}>
                      属性（{groupedDefinitions.orphanProperties.length}）
                    </h4>
                    <div className={styles.defFlatList}>
                      {groupedDefinitions.orphanProperties.map((def) => (
                        <div key={`${def.kind}:${def.id}`} className={styles.defFlatRow}>
                          <span className={styles.defIdentity}>
                            <span className={styles.cellTitle}>{def.name}</span>
                            <code className={styles.monoMuted}>{def.id}</code>
                            <code className={styles.monoMuted}>v{def.version}</code>
                          </span>
                          <span className={styles.tagNeutral}>
                            {formatCatalogStatus(def.status)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {groupedDefinitions.otherGroups.map((group) => (
                  <div key={group.kind} className={styles.defGroup}>
                    <h4 className={styles.defGroupTitle}>
                      {formatCatalogKind(group.kind)}（{group.items.length}）
                    </h4>
                    <div className={styles.defFlatList}>
                      {group.items.map((def) => (
                        <div key={`${def.kind}:${def.id}`} className={styles.defFlatRow}>
                          <span className={styles.defIdentity}>
                            <span className={styles.cellTitle}>{def.name}</span>
                            <code className={styles.monoMuted}>{def.id}</code>
                            <code className={styles.monoMuted}>v{def.version}</code>
                            {def.kind === 'linkType' && def.from && def.to && (
                              <span className={styles.candidateSub}>
                                {def.from} → {def.to}
                              </span>
                            )}
                            {(def.kind === 'actionType' || def.kind === 'query') && def.objectType && (
                              <span className={styles.candidateSub}>
                                {objectNameById.get(def.objectType) ?? def.objectType}
                              </span>
                            )}
                          </span>
                          <span className={styles.tagRow}>
                            {def.kind === 'actionType' && def.template && (
                              <span className={styles.tagNeutral}>
                                {def.template === 'createObject' ? '新建对象' : '修改对象'}
                              </span>
                            )}
                            {(def.kind === 'function' || def.kind === 'query') && def.implementation?.kind && (
                              <span className={styles.tagNeutral}>
                                {formatImplementationKind(def.implementation.kind)}
                              </span>
                            )}
                            {def.kind === 'function' && def.category && (
                              <span className={styles.tagNeutral}>
                                {formatFunctionCategory(def.category)}
                              </span>
                            )}
                            {def.kind === 'query' && def.operation && (
                              <span className={styles.tagNeutral}>
                                {formatQueryOperation(def.operation)}
                              </span>
                            )}
                            <span
                              className={cx(
                                def.status === 'deprecated'
                                  ? styles.tagWarn
                                  : def.status === 'recommended'
                                    ? styles.tagInfo
                                    : styles.tagNeutral,
                              )}
                            >
                              {formatCatalogStatus(def.status)}
                            </span>
                            {def.replacedBy && (
                              <span className={styles.tagWarn}>
                                替代：<code>{def.replacedBy}</code>
                              </span>
                            )}
                          </span>
                          <CatalogMeaning definition={def} />
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
    </div>
  );
}
