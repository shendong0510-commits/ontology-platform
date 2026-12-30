// 可复用定义详情视图：严格按 model 字段区分业务说明书与建模详情，支持草稿与发布基线对照及使用位置/影响范围反查。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, useMemo, useState } from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { resolveDomainName } from '../../shared/api/changes';
import {
  buildReusableDetailQueryKey,
  getReusableDefinition,
  type ReusableDetailRecord,
  type ReusableDraft,
} from '../../shared/api/reusable';
import { ApiProblemError } from '../../shared/api/requests';
import { GroupMark } from '../../shared/visuals';
import { ReusableMark } from './ReusableMark';
import {
  DefinitionUsesSection,
  formatConstraintsSummary,
  getModelingReusableDocument,
  isInterfaceDraft,
  isSharedPropertyDraft,
  isValueTypeDraft,
  REUSABLE_BASE_TYPE_LABELS,
  REUSABLE_KIND_LABELS,
  REUSABLE_ROLE_LABELS,
  REUSABLE_STATUS_LABELS,
  REUSABLE_VISIBILITY_LABELS,
  UNGROUPED_LABEL,
  useModelingReusableCatalog,
  useSelectedReusableEntries,
} from '../../shared/reusable';
import { Button, StatusDot, Tabs, type TabItem } from '../../shared/ui';
import styles from './ReusablePage.module.css';

export interface ReusableDetailPaneProps {
  record: ReusableDetailRecord;
  changeId: string | null;
  canEdit: boolean;
  canRequestChangeForEdit: boolean;
  readonlyReason: string | null;
  onStartEdit: (hasPublishedBaseline: boolean) => void;
  onRequestChangeToEdit: () => void;
}

/** 渲染单条可复用定义详情、与已发布版本对照，以及直接引用/影响清单分页反查。 */
export function ReusableDetailPane({
  record,
  changeId,
  canEdit,
  canRequestChangeForEdit,
  readonlyReason,
  onStartEdit,
  onRequestChangeToEdit,
}: ReusableDetailPaneProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const [usesTab, setUsesTab] = useState<'direct' | 'impact'>('direct');
  const [compareExpanded, setCompareExpanded] = useState(false);

  const detail = record.data;
  const isModelView = detail.model;
  const doc = detail.document;
  const modelDoc = getModelingReusableDocument(detail);
  const stableId = doc.stableId ?? '';
  const hasDraft = typeof detail.revision === 'number';
  const domain = session.domains.find((d) => d.id === doc.domainId);
  const domainName = resolveDomainName(session.domains, doc.domainId);
  const kindLabel = REUSABLE_KIND_LABELS[doc.kind];

  // 草稿存在时按需查询不带 change 的已发布基线，用于清晰对照草稿与原发布，同时判定 baseType 是否锁定
  const baselineQuery = useQuery<ReusableDetailRecord | null>({
    queryKey: buildReusableDetailQueryKey(workspace.queryScope, stableId, null, {
      domainScope: workspace.selectedDomainValue,
    }),
    enabled: Boolean(isModelView && stableId && hasDraft),
    staleTime: 15_000,
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        return await getReusableDefinition(requestClient, stableId, { signal });
      } catch (err) {
        if (err instanceof ApiProblemError && err.problem.status === 404) {
          return null;
        }
        throw err;
      }
    },
  });

  const hasPublishedBaseline = !hasDraft || Boolean(baselineQuery.data);
  const baselineModelDoc = baselineQuery.data
    ? getModelingReusableDocument(baselineQuery.data.data)
    : null;

  // 建模视图下按需拉取名称映射，用于将共享属性/接口里引用的值类型与共享属性编号转为业务名称
  const valueTypeCatalog = useModelingReusableCatalog({
    kind: 'valueType',
    changeId,
    enabled: Boolean(
      isModelView &&
        ((modelDoc && isSharedPropertyDraft(modelDoc) && modelDoc.valueType) ||
          (modelDoc &&
            isInterfaceDraft(modelDoc) &&
            modelDoc.properties.some((p) => Boolean(p.valueType)))),
    ),
  });

  const sharedPropCatalog = useModelingReusableCatalog({
    kind: 'sharedProperty',
    changeId,
    enabled: Boolean(
      isModelView &&
        modelDoc &&
        isInterfaceDraft(modelDoc) &&
        modelDoc.properties.some((p) => Boolean(p.sharedProperty)),
    ),
  });

  const referencedValueTypeIds = useMemo(() => {
    if (!isModelView || !modelDoc) {
      return [];
    }
    if (isSharedPropertyDraft(modelDoc) && modelDoc.valueType) {
      return [modelDoc.valueType];
    }
    if (isInterfaceDraft(modelDoc)) {
      return modelDoc.properties.map((p) => p.valueType);
    }
    return [];
  }, [isModelView, modelDoc]);

  const referencedSharedPropIds = useMemo(() => {
    if (!isModelView || !modelDoc || !isInterfaceDraft(modelDoc)) {
      return [];
    }
    return modelDoc.properties.map((p) => p.sharedProperty);
  }, [isModelView, modelDoc]);

  const offPageValueTypes = useSelectedReusableEntries({
    ids: referencedValueTypeIds,
    catalogItems: valueTypeCatalog.items,
    changeId,
    enabled: Boolean(isModelView && referencedValueTypeIds.length > 0),
  });

  const offPageSharedProps = useSelectedReusableEntries({
    ids: referencedSharedPropIds,
    catalogItems: sharedPropCatalog.items,
    changeId,
    enabled: Boolean(isModelView && referencedSharedPropIds.length > 0),
  });

  const valueTypeNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of valueTypeCatalog.items) {
      map.set(item.id, item.name);
    }
    for (const entry of offPageValueTypes.entries.values()) {
      if (entry.name && !map.has(entry.id)) {
        map.set(entry.id, entry.name);
      }
    }
    return map;
  }, [valueTypeCatalog.items, offPageValueTypes.entries]);

  const sharedPropNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of sharedPropCatalog.items) {
      map.set(item.id, item.name);
    }
    for (const entry of offPageSharedProps.entries.values()) {
      if (entry.name && !map.has(entry.id)) {
        map.set(entry.id, entry.name);
      }
    }
    return map;
  }, [sharedPropCatalog.items, offPageSharedProps.entries]);

  const interfacePropertyNames = useMemo(() => {
    if (!modelDoc || !isInterfaceDraft(modelDoc)) {
      return undefined;
    }
    const map = new Map<string, string>();
    for (const prop of modelDoc.properties) {
      if (prop.stableId) {
        const display =
          prop.name ||
          (prop.sharedProperty ? sharedPropNameMap.get(prop.sharedProperty) : undefined) ||
          prop.apiName ||
          '未命名属性';
        map.set(prop.stableId, display);
      }
    }
    return map;
  }, [modelDoc, sharedPropNameMap]);

  const primaryLabel = doc.labels?.primary?.trim();
  const otherLabels = doc.labels?.others ?? [];
  const findings = isModelView ? (detail.findings ?? []) : [];

  const usesTabs: TabItem[] = [
    { id: 'direct', label: '使用位置' },
    { id: 'impact', label: '改动影响范围' },
  ];

  return (
    <div className={styles.detailInner} data-testid="reusable-detail-pane">
      <header className={styles.detailHeader}>
        <div className={styles.detailTitleBlock}>
          <div className={styles.detailTitleRow}>
            <ReusableMark kind={doc.kind} size={28} />
            <h2 className={styles.detailTitle}>{doc.name || '未命名定义'}</h2>
            <span className={styles.kindChip}>{kindLabel}</span>
            {doc.status && (
              <span className={styles.metaChip}>{REUSABLE_STATUS_LABELS[doc.status]}</span>
            )}
            {isModelView && hasDraft && <StatusDot tone="info" label="本单草稿" />}
          </div>
          <div className={styles.detailSubline}>
            <span className={styles.domainInline}>
              <GroupMark domain={domain ?? null} size={16} />
              <span>{domainName}</span>
            </span>
            {primaryLabel && <span>主标签：{primaryLabel}</span>}
            {isModelView && modelDoc?.apiName && (
              <code className={styles.apiCode}>{modelDoc.apiName}</code>
            )}
            {isModelView && modelDoc?.visibility && (
              <span>可见性：{REUSABLE_VISIBILITY_LABELS[modelDoc.visibility]}</span>
            )}
          </div>
        </div>

        {isModelView && (
          <div className={styles.detailActions}>
            {canEdit ? (
              <Button
                size="sm"
                kind="primary"
                data-testid="reusable-edit-btn"
                onClick={() => onStartEdit(hasPublishedBaseline)}
              >
                编辑
              </Button>
            ) : canRequestChangeForEdit ? (
              <Button
                size="sm"
                kind="primary"
                data-testid="reusable-edit-pick-change-btn"
                onClick={onRequestChangeToEdit}
              >
                编辑
              </Button>
            ) : null}
          </div>
        )}
      </header>

      {isModelView && readonlyReason && (
        <p className={styles.readonlyNote}>{readonlyReason}</p>
      )}

      {isModelView && detail.inOtherDraft && (
        <p className={styles.otherDraftNote}>另一张改动单也在修改此定义。</p>
      )}

      {isModelView && findings.length > 0 && (
        <details className={styles.findingsBox}>
          <summary className={styles.findingsSummary}>
            发布前待完善 {findings.length} 项
          </summary>
          <ul className={styles.findingsList}>
            {findings.map((finding, idx) => (
              <li key={`${finding.pointer}-${idx}`} className={styles.findingItem}>
                <StatusDot
                  tone={finding.severity === 'blocking' ? 'bad' : 'warn'}
                  label={finding.severity === 'blocking' ? '阻断' : '提醒'}
                />
                <span>{finding.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <section className={styles.detailSection}>
        {doc.description && <p className={styles.descriptionText}>{doc.description}</p>}
        {((doc.aliases && doc.aliases.length > 0) || otherLabels.length > 0) && (
          <dl className={styles.kvGrid}>
            {doc.aliases && doc.aliases.length > 0 && (
              <>
                <dt>别名</dt>
                <dd>{doc.aliases.join('、')}</dd>
              </>
            )}
            {otherLabels.length > 0 && (
              <>
                <dt>辅助标签</dt>
                <dd>{otherLabels.join('、')}</dd>
              </>
            )}
          </dl>
        )}
      </section>

      {isModelView && modelDoc && isValueTypeDraft(modelDoc) && (
        <section className={styles.detailSection}>
          <h3 className={styles.sectionHeading}>类型与取值约束</h3>
          <dl className={styles.kvGrid}>
            <dt>基础类型</dt>
            <dd>{REUSABLE_BASE_TYPE_LABELS[modelDoc.baseType]}</dd>
            {modelDoc.namespace && (
              <>
                <dt>取值命名空间</dt>
                <dd>{modelDoc.namespace}</dd>
              </>
            )}
            {typeof modelDoc.scale === 'number' && (
              <>
                <dt>小数位数</dt>
                <dd>{modelDoc.scale}</dd>
              </>
            )}
            {modelDoc.range && (modelDoc.range.min || modelDoc.range.max) && (
              <>
                <dt>取值范围</dt>
                <dd>
                  {modelDoc.range.min ?? '无下限'} ~ {modelDoc.range.max ?? '无上限'}
                </dd>
              </>
            )}
            {modelDoc.pattern && (
              <>
                <dt>整值正则</dt>
                <dd>
                  <code className={styles.apiCode}>{modelDoc.pattern}</code>
                </dd>
              </>
            )}
          </dl>

          {modelDoc.oneOf && modelDoc.oneOf.length > 0 && (
            <div className={styles.oneOfTableWrap}>
              <h4 className={styles.subHeading}>可选值列表</h4>
              <ul className={styles.oneOfDisplayList}>
                {modelDoc.oneOf.map((entry, idx) => (
                  <li key={`${entry.value}-${idx}`} className={styles.oneOfDisplayRow}>
                    <code className={styles.apiCode}>{entry.value}</code>
                    {entry.label && (
                      <span className={styles.oneOfDisplayLabel}>{entry.label}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {isModelView && modelDoc && isSharedPropertyDraft(modelDoc) && (
        <section className={styles.detailSection}>
          <h3 className={styles.sectionHeading}>共享属性配置</h3>
          <dl className={styles.kvGrid}>
            <dt>基础类型</dt>
            <dd>{REUSABLE_BASE_TYPE_LABELS[modelDoc.baseType]}</dd>
            <dt>关联值类型</dt>
            <dd>
              {modelDoc.valueType
                ? (valueTypeNameMap.get(modelDoc.valueType) ?? '已关联值类型')
                : '未指定'}
            </dd>
            <dt>固定单位</dt>
            <dd>{modelDoc.unit?.fixed || '未指定'}</dd>
            <dt>语义角色</dt>
            <dd>{modelDoc.role ? REUSABLE_ROLE_LABELS[modelDoc.role] : '未指定'}</dd>
            <dt>显示格式</dt>
            <dd>{modelDoc.displayFormat || '默认'}</dd>
          </dl>
        </section>
      )}

      {doc.kind === 'interface' && (
        <section className={styles.detailSection}>
          <h3 className={styles.sectionHeading}>接口属性</h3>
          {isModelView && modelDoc && isInterfaceDraft(modelDoc) ? (
            modelDoc.properties.length === 0 ? (
              <p className={styles.emptyInline}>暂无接口属性</p>
            ) : (
              <ul className={styles.ifaceDetailList}>
                {modelDoc.properties.map((prop, idx) => {
                  const displayName =
                    prop.name ||
                    (prop.sharedProperty ? sharedPropNameMap.get(prop.sharedProperty) : undefined) ||
                    '未命名属性';
                  return (
                    <li
                      key={prop.stableId ?? `iface-${idx}`}
                      className={styles.ifaceDetailRow}
                    >
                      <div className={styles.ifaceDetailMain}>
                        <span className={styles.ifaceDetailName}>{displayName}</span>
                        <span className={styles.metaChip}>
                          {prop.required ? '必填' : '可选'}
                        </span>
                        {prop.sharedProperty && (
                          <span aria-label="共享属性" role="img"><ReusableMark kind="sharedProperty" size={18} /></span>
                        )}
                      </div>
                      <div className={styles.ifaceDetailMeta}>
                        {prop.apiName && <code className={styles.apiCode}>{prop.apiName}</code>}
                        {prop.baseType && (
                          <span>{REUSABLE_BASE_TYPE_LABELS[prop.baseType]}</span>
                        )}
                        {prop.valueType && (
                          <span>
                            值类型：{valueTypeNameMap.get(prop.valueType) ?? '已指定'}
                          </span>
                        )}
                        {prop.role && <span>角色：{REUSABLE_ROLE_LABELS[prop.role]}</span>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )
          ) : (
            // 业务说明书视图仅展示可读属性名称，不泄露任何技术字段
            'properties' in doc && Array.isArray(doc.properties) && doc.properties.length > 0 ? (
              <ul className={styles.manualPropList}>
                {doc.properties.map((prop, idx) => (
                  <li key={`manual-prop-${idx}`}>{prop.name || '未命名属性'}</li>
                ))}
              </ul>
            ) : (
              <p className={styles.emptyInline}>暂无接口属性</p>
            )
          )}
        </section>
      )}

      {isModelView && hasDraft && stableId && (
        <details
          className={styles.compareBox}
          open={compareExpanded}
          onToggle={(event) => setCompareExpanded(event.currentTarget.open)}
        >
          <summary className={styles.moreSummary}>与当前发布对照</summary>
          <div className={styles.moreBody}>
            {baselineQuery.isPending ? (
              <p className={styles.emptyInline}>正在读取已发布版本…</p>
            ) : !baselineModelDoc ? (
              <p className={styles.emptyInline}>本改动单新建，尚无已发布版本。</p>
            ) : modelDoc ? (
              <DraftBaselineCompare published={baselineModelDoc} draft={modelDoc} />
            ) : null}
          </div>
        </details>
      )}

      {isModelView && stableId && (
        <section className={styles.detailSection}>
          <div className={styles.usesHeader}>
            <Tabs
              aria-label="引用与影响视图"
              items={usesTabs}
              value={usesTab}
              onValueChange={(next) => {
                if (next === 'direct' || next === 'impact') {
                  setUsesTab(next);
                }
              }}
            />
          </div>
          <DefinitionUsesSection
            definitionId={stableId}
            changeId={changeId}
            view={usesTab}
            interfacePropertyNames={interfacePropertyNames}
          />
        </section>
      )}
    </div>
  );
}

function summarizeReusableForCompare(doc: ReusableDraft): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [
    { label: '名称', value: doc.name || '—' },
    { label: 'API 名', value: doc.apiName || '—' },
    { label: '说明', value: doc.description || '—' },
    { label: '主标签', value: doc.labels?.primary || UNGROUPED_LABEL },
  ];
  if (isValueTypeDraft(doc)) {
    rows.push({
      label: '类型与约束',
      value: [
        REUSABLE_BASE_TYPE_LABELS[doc.baseType],
        doc.namespace ? `命名空间 ${doc.namespace}` : '',
        formatConstraintsSummary(
          { oneOf: doc.oneOf, range: doc.range, pattern: doc.pattern },
          doc.scale,
        ),
      ]
        .filter(Boolean)
        .join(' · '),
    });
  } else if (isSharedPropertyDraft(doc)) {
    rows.push({
      label: '共享配置',
      value: [
        REUSABLE_BASE_TYPE_LABELS[doc.baseType],
        doc.unit?.fixed ? `单位 ${doc.unit.fixed}` : '',
        doc.role ? `角色 ${REUSABLE_ROLE_LABELS[doc.role]}` : '',
        doc.displayFormat ? `格式 ${doc.displayFormat}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    });
  } else if (isInterfaceDraft(doc)) {
    rows.push({
      label: '接口属性数',
      value: `${doc.properties.length} 项（必填 ${doc.properties.filter((p) => p.required).length} 项）`,
    });
  }
  return rows;
}

function DraftBaselineCompare({
  published,
  draft,
}: {
  published: ReusableDraft;
  draft: ReusableDraft;
}): ReactElement {
  const pubRows = summarizeReusableForCompare(published);
  const draftRows = summarizeReusableForCompare(draft);

  return (
    <div className={styles.compareTable} data-testid="reusable-baseline-compare">
      <div className={styles.compareRowHead}>
        <span>字段</span>
        <span>已发布版本</span>
        <span>本改动单草稿</span>
      </div>
      {draftRows.map((draftRow, idx) => {
        const pubVal = pubRows[idx]?.value ?? '—';
        const changed = pubVal !== draftRow.value;
        return (
          <div
            key={draftRow.label}
            className={changed ? styles.compareRowChanged : styles.compareRow}
          >
            <span className={styles.compareField}>{draftRow.label}</span>
            <span>{pubVal}</span>
            <span>{draftRow.value}</span>
          </div>
        );
      })}
    </div>
  );
}
