// 消费应用开放范围面板：分页列出有权查看的开放定义、操作、属性与警告；管理员可开放、编辑、撤回，域负责人只读。
import { useQuery } from '@tanstack/react-query';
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
import {
  type Consumer,
  type ConsumerGrant,
  revokeConsumerGrant,
} from '../../../shared/api/consumers';
import { getDefinition, type PropertyDraft } from '../../../shared/api/definitions';
import {
  buildQueryKey,
  isAbortOrStaleError,
  StaleSessionResponseError,
} from '../../../shared/api/requests';
import {
  Button,
  cx,
  Dialog,
  EmptyState,
  ErrorNotice,
  GSearch,
  IconPlus,
  Input,
  StatusDot,
  useToast,
} from '../../../shared/ui';
import {
  GRANTABLE_RESOURCE_KINDS,
  type GrantErrorFeedback,
  formatBaseType,
  formatGrantKind,
  formatGrantOperation,
  isEditableConsumerGrant,
  isRevocableConsumerGrant,
  parseGrantWriteError,
} from '../model/consumerValidation';
import { GrantEditorDialog } from './GrantEditorDialog';
import styles from '../ConsumerAppsPage.module.css';

export interface ConsumerGrantsPanelProps {
  app: Consumer;
  canManage: boolean;
  grants: readonly ConsumerGrant[];
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  latestEtag: string | null;
  completeGrantsEtag: string | null | undefined;
  onRetry: () => void;
  onLoadMore: () => void;
  onMutated: (ack?: { revision: number; etag: string }) => void;
  onReloadConflict: () => void;
}

interface RevokingTarget {
  grant: ConsumerGrant;
  etag: string | null;
}

/** 渲染消费应用开放范围表、只读属性查看弹窗、添加/编辑弹窗与撤回确认弹窗。 */
export function ConsumerGrantsPanel({
  app,
  canManage,
  grants,
  isLoading,
  isError,
  error,
  hasNextPage,
  isFetchingNextPage,
  latestEtag,
  completeGrantsEtag,
  onRetry,
  onLoadMore,
  onMutated,
  onReloadConflict,
}: ConsumerGrantsPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();
  const { show: showToast } = useToast();
  const showConflictToast = useVersionConflictToast();
  const revokeKey = useIdempotentKey();

  const [kindFilter, setKindFilter] = useState<'all' | ConsumerGrant['kind']>('all');
  const [filterText, setFilterText] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingGrant, setEditingGrant] = useState<ConsumerGrant | null>(null);
  const [editorBaseEtag, setEditorBaseEtag] = useState<string | null>(null);
  const [inspectingGrant, setInspectingGrant] = useState<ConsumerGrant | null>(null);
  const [revokingTarget, setRevokingTarget] = useState<RevokingTarget | null>(null);
  const [revokeError, setRevokeError] = useState<GrantErrorFeedback | null>(null);
  const [revokeStaleNotice, setRevokeStaleNotice] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);

  useEffect(() => {
    setEditorOpen(false);
    setEditingGrant(null);
    setEditorBaseEtag(null);
    setInspectingGrant(null);
    setRevokingTarget(null);
    setRevokeError(null);
    setRevokeStaleNotice(null);
    setKindFilter('all');
    setFilterText('');
    revokeKey.resetKey();
  }, [app.id, revokeKey]);

  const grantedMap = useMemo<Map<string, ConsumerGrant>>(() => {
    const map = new Map<string, ConsumerGrant>();
    for (const grant of grants) {
      map.set(grant.resource, grant);
    }
    return map;
  }, [grants]);

  const presentKinds = useMemo<ConsumerGrant['kind'][]>(() => {
    const seen = new Set<ConsumerGrant['kind']>();
    for (const grant of grants) {
      seen.add(grant.kind);
    }
    const ordered: ConsumerGrant['kind'][] = [];
    for (const kind of GRANTABLE_RESOURCE_KINDS) {
      if (seen.has(kind)) {
        ordered.push(kind);
        seen.delete(kind);
      }
    }
    for (const kind of seen) {
      ordered.push(kind);
    }
    return ordered;
  }, [grants]);

  useEffect(() => {
    if (kindFilter !== 'all' && !presentKinds.includes(kindFilter)) {
      setKindFilter('all');
    }
  }, [kindFilter, presentKinds]);

  const filteredGrants = useMemo(() => {
    const keyword = filterText.trim().toLowerCase();
    return grants.filter((grant) => {
      if (kindFilter !== 'all' && grant.kind !== kindFilter) {
        return false;
      }
      if (!keyword) {
        return true;
      }
      return (
        grant.name.toLowerCase().includes(keyword) || grant.apiName.toLowerCase().includes(keyword)
      );
    });
  }, [filterText, grants, kindFilter]);

  // 按需加载对象详情以展示已开放属性的真实名称和 API 名（不叠加草稿，不透露未开放属性）
  const inspectDetailQuery = useQuery({
    queryKey: buildQueryKey(
      'consumers:grant-inspect-object',
      {
        memberId: queryScope.memberId,
        authzGeneration: queryScope.authzGeneration,
        domainId: null,
        release: queryScope.release,
        changeSetId: null,
      },
      { id: inspectingGrant?.resource ?? null },
    ),
    enabled: Boolean(inspectingGrant && inspectingGrant.kind === 'objectType'),
    queryFn: ({ signal }) => getDefinition(requestClient, inspectingGrant?.resource ?? '', { signal }),
  });

  const inspectedProperties = useMemo<
    Array<{
      id: string;
      name: string;
      apiName: string;
      baseType: PropertyDraft['baseType'] | undefined;
    }>
  >(() => {
    if (!inspectingGrant) {
      return [];
    }
    const grantedSet = new Set(inspectingGrant.properties);
    const props = inspectDetailQuery.data?.data.document.properties ?? [];
    const matched: Array<{
      id: string;
      name: string;
      apiName: string;
      baseType: PropertyDraft['baseType'] | undefined;
    }> = props
      .filter(
        (prop): prop is PropertyDraft & { stableId: string } =>
          typeof prop.stableId === 'string' && grantedSet.has(prop.stableId),
      )
      .map((prop) => ({
        id: prop.stableId,
        name: prop.name?.trim() || prop.apiName?.trim() || prop.stableId,
        apiName: prop.apiName?.trim() || '',
        baseType: prop.baseType,
      }));
    const matchedIds = new Set(matched.map((item) => item.id));
    for (const id of inspectingGrant.properties) {
      if (!matchedIds.has(id)) {
        matched.push({ id, name: id, apiName: '', baseType: undefined });
      }
    }
    return matched;
  }, [inspectDetailQuery.data, inspectingGrant]);

  function openCreateEditor(): void {
    setEditingGrant(null);
    setEditorBaseEtag(latestEtag);
    setEditorOpen(true);
  }

  function openEditEditor(grant: ConsumerGrant): void {
    setEditingGrant(grant);
    setEditorBaseEtag(latestEtag);
    setEditorOpen(true);
  }

  async function handleConfirmRevoke(): Promise<void> {
    if (!revokingTarget || revoking) {
      return;
    }
    if (!revokingTarget.etag) {
      setRevokeError({
        message: '应用修订尚未就绪，请重新载入后再操作。',
        requestId: null,
        isConflict: true,
      });
      return;
    }

    setRevokeError(null);
    setRevokeStaleNotice(null);
    setRevoking(true);
    const { grant: target, etag: lockedEtag } = revokingTarget;

    try {
      const key = revokeKey.resolveKey(
        JSON.stringify({ appId: app.id, resource: target.resource, etag: lockedEtag }),
      );
      const result = await revokeConsumerGrant(requestClient, app.id, target.resource, {
        etag: lockedEtag,
        idempotencyKey: key,
      });
      revokeKey.resetKey();
      setRevokingTarget(null);
      showToast({ title: `已撤回「${target.name}」的开放范围`, tone: 'ok' });
      onMutated({ revision: result.receipt.revision, etag: result.etag });
    } catch (err: unknown) {
      const conflict = getVersionConflictInfo(err);
      if (conflict) {
        showConflictToast(conflict, onReloadConflict);
        setRevokeError({
          message: conflict.message,
          requestId: conflict.requestId,
          isConflict: true,
        });
        return;
      }

      if (err instanceof StaleSessionResponseError) {
        setRevokeStaleNotice('会话或权限已刷新，正在重新读取最新开放范围，请核对当前结果。');
        onReloadConflict();
        return;
      }

      if (isAbortOrStaleError(err)) {
        return;
      }

      setRevokeError(parseGrantWriteError(err, '撤回开放范围失败。'));
    } finally {
      setRevoking(false);
    }
  }

  if (isError) {
    const parsed = toUiError(error, '开放范围加载失败。');
    return (
      <ErrorNotice
        message={parsed.message}
        requestId={parsed.requestId ?? undefined}
        action={
          <Button size="sm" onClick={onRetry}>
            重试
          </Button>
        }
      />
    );
  }

  const showPropertiesColumn = filteredGrants.some((grant) => grant.kind === 'objectType');
  const showActionsColumn = canManage || showPropertiesColumn;

  return (
    <div className={styles.sectionBlock}>
      {grants.length > 0 && (
        <div className={styles.sectionToolbar}>
          <div className={styles.toolbarFilters}>
            {presentKinds.length > 1 && (
              <div className={styles.segmentedGroup} role="group" aria-label="按资源类型筛选">
                <button
                  type="button"
                  aria-pressed={kindFilter === 'all'}
                  className={cx(
                    styles.segmentedBtn,
                    kindFilter === 'all' && styles.segmentedBtnActive,
                  )}
                  onClick={() => setKindFilter('all')}
                >
                  全部
                </button>
                {presentKinds.map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    aria-pressed={kindFilter === kind}
                    className={cx(
                      styles.segmentedBtn,
                      kindFilter === kind && styles.segmentedBtnActive,
                    )}
                    onClick={() => setKindFilter(kind)}
                  >
                    {formatGrantKind(kind)}
                  </button>
                ))}
              </div>
            )}
            <div className={styles.toolbarSearch}>
              <Input
                size="sm"
                leadingIcon={GSearch}
                value={filterText}
                placeholder="筛选已开放资源"
                aria-label="筛选已开放资源"
                onChange={(event) => setFilterText(event.target.value)}
              />
            </div>
          </div>

          {canManage && (
            <Button kind="primary" size="sm" icon={IconPlus} onClick={openCreateEditor}>
              开放资源
            </Button>
          )}
        </div>
      )}

      {isLoading ? (
        <div role="status" className={styles.loadingState}>
          正在加载开放范围…
        </div>
      ) : grants.length === 0 ? (
        <EmptyState
          message="尚未开放任何资源。"
          action={
            canManage ? (
              <Button kind="primary" size="sm" icon={IconPlus} onClick={openCreateEditor}>
                开放资源
              </Button>
            ) : undefined
          }
        />
      ) : filteredGrants.length === 0 ? (
        <EmptyState
          message="当前筛选条件下没有开放资源。"
          action={
            <Button
              size="sm"
              kind="secondary"
              onClick={() => {
                setKindFilter('all');
                setFilterText('');
              }}
            >
              清空筛选
            </Button>
          }
        />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">资源</th>
                <th scope="col">类型</th>
                <th scope="col">允许操作</th>
                {showPropertiesColumn && <th scope="col">开放属性</th>}
                {showActionsColumn && (
                  <th scope="col" className={styles.actionsCol}>
                    操作
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {filteredGrants.map((grant) => {
                const editable = isEditableConsumerGrant(grant);
                const revocable = isRevocableConsumerGrant(grant);
                return (
                  <tr key={grant.resource}>
                    <td>
                      <div className={styles.cellStack}>
                        <span className={styles.cellTitle}>{grant.name}</span>
                        <code className={styles.monoMuted}>{grant.apiName}</code>
                        {grant.warnings.length > 0 && (
                          <div className={styles.inlineWarning}>
                            {grant.warnings.map((warning) => (
                              <StatusDot
                                key={warning}
                                tone="warn"
                                label={warning === 'no_index' ? '无可搜索属性' : warning}
                              />
                            ))}
                          </div>
                        )}
                      </div>
                    </td>
                    <td>
                      <span className={styles.tagNeutral}>{formatGrantKind(grant.kind)}</span>
                    </td>
                    <td>
                      <div className={styles.tagRow}>
                        {grant.operations.map((op) => (
                          <span key={op} className={styles.tagInfo}>
                            {formatGrantOperation(op)}
                          </span>
                        ))}
                      </div>
                    </td>
                    {showPropertiesColumn && (
                      <td>
                        {grant.kind === 'objectType' ? `${grant.properties.length} 项` : '—'}
                      </td>
                    )}
                    {showActionsColumn && (
                      <td className={styles.actionsCell}>
                        {canManage ? (
                          revocable ? (
                            <div className={styles.rowActions}>
                              {editable && (
                                <Button
                                  size="sm"
                                  kind="ghost"
                                  onClick={() => openEditEditor(grant)}
                                >
                                  编辑
                                </Button>
                              )}
                              <Button
                                size="sm"
                                kind="ghost"
                                onClick={() => {
                                  setRevokeError(null);
                                  setRevokeStaleNotice(null);
                                  revokeKey.resetKey();
                                  setRevokingTarget({ grant, etag: latestEtag });
                                }}
                              >
                                撤回
                              </Button>
                            </div>
                          ) : (
                            <div className={styles.rowActions}>
                              {grant.kind === 'objectType' && (
                                <Button
                                  size="sm"
                                  kind="ghost"
                                  onClick={() => setInspectingGrant(grant)}
                                >
                                  查看属性
                                </Button>
                              )}
                              <span className={styles.readonlyBadge}>只读</span>
                            </div>
                          )
                        ) : grant.kind === 'objectType' ? (
                          <Button
                            size="sm"
                            kind="ghost"
                            onClick={() => setInspectingGrant(grant)}
                          >
                            查看属性
                          </Button>
                        ) : (
                          '—'
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {hasNextPage && (
        <div className={styles.loadMoreBar}>
          <Button size="sm" kind="secondary" loading={isFetchingNextPage} onClick={onLoadMore}>
            加载更多开放范围
          </Button>
        </div>
      )}

      {canManage && (
        <GrantEditorDialog
          open={editorOpen}
          appId={app.id}
          appName={app.name}
          appApiName={app.apiName}
          editingGrant={editingGrant}
          grantedMap={grantedMap}
          baseEtag={editorBaseEtag}
          completeGrantsEtag={completeGrantsEtag}
          onOpenChange={(nextOpen) => {
            setEditorOpen(nextOpen);
            if (!nextOpen) {
              setEditingGrant(null);
              setEditorBaseEtag(null);
            }
          }}
          onMutated={onMutated}
          onReloadConflict={onReloadConflict}
        />
      )}

      <Dialog
        open={Boolean(inspectingGrant)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setInspectingGrant(null);
          }
        }}
        title={inspectingGrant ? `${inspectingGrant.name} · 已开放属性` : '已开放属性'}
        size="md"
        footer={
          <Button kind="secondary" onClick={() => setInspectingGrant(null)}>
            关闭
          </Button>
        }
      >
        {inspectingGrant && (
          <div className={styles.inspectBody}>
            {inspectDetailQuery.isError && !shouldIgnoreReadError(inspectDetailQuery.error) ? (
              <ErrorNotice
                message={toUiError(inspectDetailQuery.error, '属性详情加载失败。').message}
                requestId={
                  toUiError(inspectDetailQuery.error, '属性详情加载失败。').requestId ?? undefined
                }
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      void inspectDetailQuery.refetch();
                    }}
                  >
                    重试
                  </Button>
                }
              />
            ) : inspectDetailQuery.isPending || inspectDetailQuery.isError ? (
              <div role="status" className={styles.inlineStatus}>
                正在加载属性名称…
              </div>
            ) : inspectedProperties.length === 0 ? (
              <div className={styles.inlineEmpty}>无已开放属性。</div>
            ) : (
              <ul className={styles.inspectPropList}>
                {inspectedProperties.map((prop) => (
                  <li key={prop.id} className={styles.inspectPropRow}>
                    <span className={styles.propertyInfo}>
                      <span className={styles.propertyName}>{prop.name}</span>
                      {prop.apiName && <code className={styles.monoMuted}>{prop.apiName}</code>}
                    </span>
                    {prop.baseType && (
                      <span className={styles.tagNeutral}>{formatBaseType(prop.baseType)}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Dialog>

      <Dialog
        open={Boolean(revokingTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !revoking) {
            setRevokingTarget(null);
            setRevokeError(null);
            setRevokeStaleNotice(null);
            revokeKey.resetKey();
          }
        }}
        title="确认撤回开放范围"
        size="sm"
        footer={
          <>
            <Button
              kind="secondary"
              disabled={revoking}
              onClick={() => {
                setRevokingTarget(null);
                setRevokeError(null);
                setRevokeStaleNotice(null);
              }}
            >
              取消
            </Button>
            <Button
              kind="danger"
              loading={revoking}
              onClick={() => {
                void handleConfirmRevoke();
              }}
            >
              确认撤回
            </Button>
          </>
        }
      >
        {revokingTarget && (
          <div className={styles.confirmBody}>
            {revokeStaleNotice && (
              <div role="status" className={styles.staleNotice}>
                <span>{revokeStaleNotice}</span>
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    onReloadConflict();
                    setRevokingTarget(null);
                    setRevokeStaleNotice(null);
                  }}
                >
                  关闭并核对
                </Button>
              </div>
            )}
            {revokeError && (
              <ErrorNotice
                className={styles.grantErrorNotice}
                message={revokeError.message}
                requestId={revokeError.requestId ?? undefined}
                action={
                  revokeError.isConflict ? (
                    <Button
                      size="sm"
                      onClick={() => {
                        onReloadConflict();
                        setRevokingTarget(null);
                        setRevokeError(null);
                      }}
                    >
                      重新载入
                    </Button>
                  ) : undefined
                }
              />
            )}
            <dl className={styles.confirmMeta}>
              <div>
                <dt>消费应用</dt>
                <dd>
                  <span>{app.name}</span>
                  <code className={styles.monoMuted}>{app.apiName}</code>
                </dd>
              </div>
              <div>
                <dt>资源</dt>
                <dd>
                  <span>{revokingTarget.grant.name}</span>
                  <code className={styles.monoMuted}>{revokingTarget.grant.apiName}</code>
                  <span className={styles.tagNeutral}>
                    {formatGrantKind(revokingTarget.grant.kind)}
                  </span>
                </dd>
              </div>
              <div>
                <dt>将收回操作</dt>
                <dd>
                  <div className={styles.tagRow}>
                    {revokingTarget.grant.operations.map((op) => (
                      <span key={op} className={styles.tagInfo}>
                        {formatGrantOperation(op)}
                      </span>
                    ))}
                  </div>
                </dd>
              </div>
              {revokingTarget.grant.kind === 'objectType' &&
                revokingTarget.grant.properties.length > 0 && (
                  <div>
                    <dt>将收回属性</dt>
                    <dd>全部 {revokingTarget.grant.properties.length} 项</dd>
                  </div>
                )}
            </dl>
          </div>
        )}
      </Dialog>
    </div>
  );
}
