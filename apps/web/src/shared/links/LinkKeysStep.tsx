// 链接向导第 2 步：选择两端对象、交换方向、稳定显示双向数量预览，并按所选分支配置外键、关联表或经中间对象路径与按需抽样。
import { type ReactElement, useMemo, useState } from 'react';
import { useRequestClient } from '../../app/session/SessionContext';
import { resolveDomainName } from '../api/changes';
import type { SourceColumn } from '../api/definitions';
import type { QueryKeyScope, SessionDomain } from '../api/requests';
import { mapSourceColumnBaseType, TablePicker } from '../data-assets';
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
} from '../ui';
import { VisualMark } from '../visuals';
import { LinkDiagram, LinkEndpoint } from './LinkEndpoints';
import {
  LINK_CARDINALITY_LABELS,
  isSameColumnSelection,
  LINK_PROPERTY_TYPE_LABELS,
  resolveLinkSentences,
} from './linkModel';
import { LinkSampleSection } from './LinkSampleSection';
import { missingLinkKey, resolveObjectPrimaryKeyInfo } from './linkValidation';
import type { useLinkWizard } from './useLinkWizard';
import styles from './LinkWizard.module.css';

export type LinkWizardController = ReturnType<typeof useLinkWizard>;

function buildJoinColOptions(
  joinColumns: readonly SourceColumn[],
  expectedType: string | null,
): SelectOption<string>[] {
  return joinColumns.map((col) => {
    const colType = mapSourceColumnBaseType(col);
    const colTypeZh = colType ? LINK_PROPERTY_TYPE_LABELS[colType] ?? colType : '不支持';
    const mismatch = Boolean(expectedType && colType !== expectedType);
    return {
      value: typeof col.fieldId === 'number' ? `f:${col.fieldId}` : `n:${col.name}`,
      label: col.name,
      description: `${colTypeZh} · ${col.nativeType}${mismatch ? ' · 与目标主键类型不符' : ''}`,
    };
  });
}

/** 第 2 步：选定两端对象与连接键，并按有效选择异步展示抽样核对。 */
export function LinkKeysStep({
  wizard,
  domains,
  queryScope,
  domainId,
  isAdmin,
  attemptedField,
}: {
  wizard: LinkWizardController;
  domains: readonly SessionDomain[];
  queryScope: QueryKeyScope;
  domainId: string;
  isAdmin: boolean;
  attemptedField: string | null;
}): ReactElement {
  const requestClient = useRequestClient();
  const { state } = wizard;
  const [tablePickerOpen, setTablePickerOpen] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const isVia = state.sourceKind === 'via';
  const isFk = state.sourceKind === 'fk';
  const via = wizard.objectSummaries.find((item) => item.id === state.viaObjectId);

  const { objectOptions, matchCount } = useMemo(() => {
    const q = wizard.objectSearch.trim().toLowerCase();
    const selectedIds = new Set(
      [state.fromObjectId, state.toObjectId, state.viaObjectId].filter((id): id is string =>
        Boolean(id),
      ),
    );
    // 筛选时仍显示已经选择的端点，但不把它计入命中数。
    let matchCount = 0;
    const filtered = wizard.objectSummaries.filter((item) => {
      const matches = !q || item.name.toLowerCase().includes(q) ||
        item.apiName?.toLowerCase().includes(q) ||
        resolveDomainName(domains, item.domainId).toLowerCase().includes(q);
      if (matches) matchCount += 1;
      return matches || selectedIds.has(item.id);
    });

    const groups = new Map(domains.map((group) => [group.id, group]));
    const rank = (id: string): number =>
      id === domainId ? 0 : groups.get(id)?.isPublic ? 1 : 2;
    const objectOptions: SelectOption<string>[] = [...filtered]
      .sort((a, b) => rank(a.domainId) - rank(b.domainId))
      .map((item) => ({
        value: item.id,
        label: item.domainId === domainId
          ? item.name
          : `${item.name} · ${resolveDomainName(domains, item.domainId)}`,
        leading: (
          <VisualMark
            icon={item.icon}
            colorHue={item.colorHue}
            domain={groups.get(item.domainId)}
            size={18}
          />
        ),
        description: item.apiName,
      }));
    return { objectOptions, matchCount };
  }, [
    domains,
    domainId,
    state.fromObjectId,
    state.toObjectId,
    state.viaObjectId,
    wizard.objectSearch,
    wizard.objectSummaries,
  ]);

  const fromName = wizard.fromSummary?.name ?? '';
  const toName = wizard.toSummary?.name ?? '';
  const fromPk = resolveObjectPrimaryKeyInfo(wizard.fromDetail);
  const toPk = resolveObjectPrimaryKeyInfo(wizard.toDetail);

  const fkPropertyOptions = useMemo<SelectOption<string>[]>(() => {
    const props = wizard.toDetail?.document.properties ?? [];
    return props
      .filter((p): p is typeof p & { stableId: string } => Boolean(p.stableId))
      .map((prop) => {
        const typeLabel = prop.baseType
          ? LINK_PROPERTY_TYPE_LABELS[prop.baseType] ?? prop.baseType
          : '未设类型';
        const mismatch =
          Boolean(fromPk.baseType) && Boolean(prop.baseType) && prop.baseType !== fromPk.baseType;
        const sourceTag =
          prop.source?.kind === 'column'
            ? `列 ${prop.source.name}`
            : prop.source?.kind === 'action'
              ? '行动填写'
              : '未映射';
        return {
          value: prop.stableId,
          label: prop.name?.trim() || prop.apiName?.trim() || '未命名属性',
          description: `${typeLabel} · ${sourceTag}${mismatch ? ' · 与主键类型不符' : ''}`,
        };
      });
  }, [fromPk.baseType, wizard.toDetail?.document.properties]);

  const joinColumns: readonly SourceColumn[] = useMemo(
    () => (state.joinTableDetail?.columns ?? []).filter((col) => col.supported),
    [state.joinTableDetail?.columns],
  );

  const fromJoinColOptions = useMemo(
    () => buildJoinColOptions(joinColumns, fromPk.baseType ?? null),
    [joinColumns, fromPk.baseType],
  );
  const toJoinColOptions = useMemo(
    () => buildJoinColOptions(joinColumns, toPk.baseType ?? null),
    [joinColumns, toPk.baseType],
  );

  const currentJoinFromVal = useMemo(() => {
    const matched = joinColumns.find((c) => isSameColumnSelection(state.joinFromColumn, c));
    if (!matched) {
      return null;
    }
    return typeof matched.fieldId === 'number' ? `f:${matched.fieldId}` : `n:${matched.name}`;
  }, [joinColumns, state.joinFromColumn]);

  const currentJoinToVal = useMemo(() => {
    const matched = joinColumns.find((c) => isSameColumnSelection(state.joinToColumn, c));
    if (!matched) {
      return null;
    }
    return typeof matched.fieldId === 'number' ? `f:${matched.fieldId}` : `n:${matched.name}`;
  }, [joinColumns, state.joinToColumn]);

  const fromLinkOptions = useMemo<SelectOption<string>[]>(
    () =>
      wizard.fromLinkCandidates.map((link) => {
        const sentences = resolveLinkSentences(link);
        return {
          value: link.id,
          label: link.name || `${link.fromName} → ${link.toName}`,
          description: sentences.fromSentence,
        };
      }),
    [wizard.fromLinkCandidates],
  );

  const toLinkOptions = useMemo<SelectOption<string>[]>(
    () =>
      wizard.toLinkCandidates.map((link) => {
        const sentences = resolveLinkSentences(link);
        return {
          value: link.id,
          label: link.name || `${link.fromName} → ${link.toName}`,
          description: sentences.fromSentence,
        };
      }),
    [wizard.toLinkCandidates],
  );

  const attemptedIssue = wizard.blockingIssues.find(
    (issue) => issue.stepId === 'keys' && issue.fieldName === attemptedField,
  );
  const joinFromIssue = wizard.joinTableIssues.find((i) => i.fieldName === 'joinFromColumn');
  const joinToIssue = wizard.joinTableIssues.find((i) => i.fieldName === 'joinToColumn');

  const fkFieldLabel = toName ? `${toName}的外键` : '外键属性';
  const joinFromLabel = fromName ? `对应「${fromName}」主键的列` : '对应起点主键的列';
  const joinToLabel = toName ? `对应「${toName}」主键的列` : '对应终点主键的列';
  const viaFromLabel = fromName ? `从「${fromName}」到中间对象的外键链接` : '起点到中间对象的外键链接';
  const viaToLabel = toName ? `从「${toName}」到中间对象的外键链接` : '终点到中间对象的外键链接';

  const missing = missingLinkKey(state.sourceKind, wizard.fromDetail, wizard.toDetail);
  if (!state.isPublished && !state.fromObjectId && !state.toObjectId && !state.viaObjectId &&
      !wizard.objectsLoading && !wizard.objectsError && !wizard.hasMoreObjects &&
      !wizard.objectSearch.trim() && !wizard.objectSummaries.length) {
    return (
      <div className={styles.stepBody} data-testid="link-step-keys" data-field="fromObjectId">
        <EmptyState
          message="可见分组里还没有可选的对象类型"
          action={wizard.objectDraft.objectShortcut('新建对象类型')}
        />
        {!wizard.canRetryCommit && !wizard.submitting && wizard.objectDraft.picker}
      </div>
    );
  }

  return (
    <div className={styles.stepBody} data-testid="link-step-keys">
      {wizard.objectsError && (
        <ErrorNotice
          message={wizard.objectsError.detail || wizard.objectsError.title}
          requestId={wizard.objectsError.requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={wizard.retryObjects}>
              重试加载对象
            </Button>
          }
        />
      )}

      <div className={styles.sectionHeader}>
        <h3 className={styles.stepTitle}>连接两端对象</h3>
        {(!state.isPublished || isVia) && (
          <Button
            size="sm"
            kind="ghost"
            icon={GSearch}
            aria-expanded={showSearch}
            onClick={() => {
              if (showSearch) wizard.setObjectSearch('');
              setShowSearch(!showSearch);
            }}
          >
            {showSearch ? '收起搜索' : '搜索对象'}
          </Button>
        )}
      </div>
      {!wizard.canRetryCommit && !wizard.submitting && wizard.objectDraft.picker}
      <section className={styles.keysPanel}>
        {(!state.isPublished || isVia) && showSearch && (
          <div className={styles.endpointSearchRow}>
            <Input
              type="search"
              aria-label="搜索可选对象端点（含其他已授权分组）"
              placeholder="搜索对象名称、API 名或分组"
              value={wizard.objectSearch}
              data-testid="link-endpoint-search"
              onChange={(event) => wizard.setObjectSearch(event.target.value)}
            />
            {wizard.objectSearch.trim() && (
              <span className={styles.endpointSearchMeta} role="status">
                {wizard.objectSearchLoading ? '搜索中…' : matchCount ? `匹配 ${matchCount} 项` : '没有匹配的对象'}
                {!wizard.objectSearchLoading && !matchCount && (
                  <Button kind="ghost" size="sm" onClick={() => wizard.setObjectSearch('')}>
                    清空搜索
                  </Button>
                )}
              </span>
            )}
          </div>
        )}

        <LinkDiagram
          from={wizard.fromSummary}
          to={wizard.toSummary}
          via={isVia ? via : null}
          domains={domains}
          sourceKind={state.sourceKind}
          cardinality={state.cardinality}
        />
        <div className={cx(styles.endpointsRow, isVia && styles.threeEnds)}>
          {state.isPublished ? (
            <LinkEndpoint
              object={wizard.fromSummary ?? { name: fromName }}
              domains={domains}
              linkDomainId={domainId}
            />
          ) : (
            <div data-field="fromObjectId">
              <Select
                name="fromObjectId"
                label={isFk ? '起点（主键端）' : '起点'}
                disabled={wizard.objectsLoading}
                options={objectOptions}
                value={state.fromObjectId}
                placeholder={wizard.objectsLoading ? '正在读取对象类型…' : '选择起点对象'}
                onValueChange={(next) => { if (next) wizard.setFromObjectId(next); }}
              />
            </div>
          )}

          {isVia && (
            <div data-field="viaObjectId">
              <Select
                name="viaObjectId"
                label="中间对象"
                options={objectOptions}
                value={state.viaObjectId}
                placeholder="选择中间对象"
                onValueChange={(next) => { if (next) wizard.setViaObjectId(next); }}
              />
            </div>
          )}

          {state.isPublished ? (
            !isVia && <span className={styles.swapWrap} aria-hidden="true">→</span>
          ) : (
            <div className={styles.swapWrap}>
              <Button
                kind="secondary"
                size="sm"
                className={styles.swap}
                aria-label="交换方向"
                title="交换方向"
                disabled={!state.fromObjectId && !state.toObjectId}
                data-testid="link-swap-direction"
                onClick={wizard.swapDirection}
              >
                <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18">
                  <path d="M2 6 H17 L13 2 M18 14 H3 L7 18" fill="none" stroke="currentColor"
                    strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </Button>
            </div>
          )}

          {state.isPublished ? (
            <LinkEndpoint
              object={wizard.toSummary ?? { name: toName }}
              domains={domains}
              linkDomainId={domainId}
            />
          ) : (
            <div data-field="toObjectId">
              <Select
                name="toObjectId"
                label={isFk ? '终点（外键端）' : '终点'}
                disabled={wizard.objectsLoading}
                options={objectOptions}
                value={state.toObjectId}
                placeholder={wizard.objectsLoading ? '正在读取对象类型…' : '选择终点对象'}
                onValueChange={(next) => { if (next) wizard.setToObjectId(next); }}
              />
            </div>
          )}
        </div>

        {wizard.hasMoreObjects && (!state.isPublished || isVia) && (
          <div className={styles.loadMoreRow}>
            <Button
              kind="ghost"
              size="sm"
              disabled={wizard.loadingMoreObjects}
              onClick={() => void wizard.loadMoreObjects()}
            >
              {wizard.loadingMoreObjects ? '正在加载更多对象…' : '加载更多对象类型'}
            </Button>
          </div>
        )}

        {!isVia && (
          <div className={styles.keyRow}>
            <PrimaryKey
              side="from"
              pk={fromPk}
              selected={Boolean(state.fromObjectId)}
              loading={wizard.fromDetailLoading}
            />
            <span className={styles.keyRelation}>{LINK_CARDINALITY_LABELS[state.cardinality]}</span>
            {isFk ? (
              <div data-field="fkPropertyId">
                <Select
                  name="fkPropertyId"
                  label={fkFieldLabel}
                  disabled={!state.toObjectId || wizard.toDetailLoading}
                  options={fkPropertyOptions}
                  value={
                    state.fkPropertyId &&
                    fkPropertyOptions.some((opt) => opt.value === state.fkPropertyId)
                      ? state.fkPropertyId
                      : null
                  }
                  placeholder={
                    !state.toObjectId
                      ? '先选择终点对象'
                      : wizard.toDetailLoading
                        ? '正在读取属性…'
                        : fkPropertyOptions.length === 0
                          ? '该对象尚未定义属性'
                          : '选择存放目标主键的属性'
                  }
                  onValueChange={(next) => { if (next) wizard.setFkPropertyId(next); }}
                />
              </div>
            ) : (
              <PrimaryKey
                side="to"
                pk={toPk}
                selected={Boolean(state.toObjectId)}
                loading={wizard.toDetailLoading}
              />
            )}
          </div>
        )}
      </section>

      {missing && (
        <div className={styles.incompatBox} role="alert" data-testid="link-missing-key">
          <div className={styles.conflictActions}>
            <span>{missing.message}</span>
            {missing.doc.stableId && wizard.objectDraft.objectShortcut(
              missing.action, missing.doc.domainId, missing.doc.stableId,
            )}
          </div>
        </div>
      )}

      {!missing && attemptedIssue && !wizard.fkIssue && !joinFromIssue && !joinToIssue && (
        <div role="alert" className={styles.incompatBox}>{attemptedIssue.message}</div>
      )}

      {!missing && isFk && (wizard.fkIssue || wizard.fkAdvisory) && (
        <section className={styles.branchCard} aria-label="外键连接配置">
          {wizard.fkIssue && (
            <div className={styles.incompatBox} role="alert" data-testid="link-fk-incompat">
              <span>{wizard.fkIssue.message}</span>
              {wizard.fkIssue.fixHint && (
                <span className={styles.incompatFix}>{wizard.fkIssue.fixHint}</span>
              )}
            </div>
          )}

          {!wizard.fkIssue && wizard.fkAdvisory && (
            <div className={styles.advisoryBox} role="status" data-testid="link-fk-advisory">
              {wizard.fkAdvisory}
            </div>
          )}
        </section>
      )}

      {state.sourceKind === 'joinTable' && (
        <section className={styles.branchCard} aria-label="独立关联表配置" data-field="joinTable">
          <div className={styles.joinTableBar}>
            <span>
              {state.joinTable
                ? `关联表：${state.joinTable.namespace ? `${state.joinTable.namespace}.` : ''}${state.joinTable.name}`
                : '尚未选择独立关联表'}
            </span>
            <Button
              kind="secondary"
              size="sm"
              data-testid="link-toggle-join-table-picker"
              onClick={() => setTablePickerOpen((prev) => !prev)}
            >
              {tablePickerOpen ? '收起选表器' : state.joinTable ? '更换关联表' : '选择关联表'}
            </Button>
          </div>

          {tablePickerOpen && (
            <div className={styles.joinPickerFrame}>
              <TablePicker
                mode="select"
                requestClient={requestClient}
                queryScope={queryScope}
                domainId={domainId}
                isAdmin={isAdmin}
                stateKey={`link-join-table:${domainId}`}
                initialTableId={state.joinTable?.tableId ?? null}
                allowedInUseTableId={
                  state.mode === 'edit' ? (state.joinTable?.tableId ?? null) : null
                }
                selectActionLabel="选用此关联表"
                onSelect={(payload) => {
                  wizard.selectJoinTable(payload);
                  setTablePickerOpen(false);
                }}
              />
            </div>
          )}

          {state.joinTable && (
            <>
              {wizard.joinTableReviewLoading ? (
                <p className={styles.mutedText} role="status">
                  正在读取关联表列结构…
                </p>
              ) : (
                <div className={styles.twoColGrid}>
                  <div data-field="joinFromColumn">
                    <Select
                      name="joinFromColumn"
                      label={`${joinFromLabel}${
                        fromPk.baseType
                          ? `（${LINK_PROPERTY_TYPE_LABELS[fromPk.baseType] ?? fromPk.baseType}）`
                          : ''
                      }`}
                      options={fromJoinColOptions}
                      value={currentJoinFromVal}
                      placeholder="选择左端键列"
                      onValueChange={(val) => {
                        const matched = joinColumns.find(
                          (c) =>
                            (typeof c.fieldId === 'number' ? `f:${c.fieldId}` : `n:${c.name}`) ===
                            val,
                        );
                        wizard.setJoinColumn('from', matched ?? null);
                      }}
                    />
                    {joinFromIssue && (
                      <div className={styles.incompatBox} role="alert">
                        <span>{joinFromIssue.message}</span>
                        {joinFromIssue.fixHint && (
                          <span className={styles.incompatFix}>{joinFromIssue.fixHint}</span>
                        )}
                      </div>
                    )}
                  </div>

                  <div data-field="joinToColumn">
                    <Select
                      name="joinToColumn"
                      label={`${joinToLabel}${
                        toPk.baseType
                          ? `（${LINK_PROPERTY_TYPE_LABELS[toPk.baseType] ?? toPk.baseType}）`
                          : ''
                      }`}
                      options={toJoinColOptions}
                      value={currentJoinToVal}
                      placeholder="选择右端键列"
                      onValueChange={(val) => {
                        const matched = joinColumns.find(
                          (c) =>
                            (typeof c.fieldId === 'number' ? `f:${c.fieldId}` : `n:${c.name}`) ===
                            val,
                        );
                        wizard.setJoinColumn('to', matched ?? null);
                      }}
                    />
                    {joinToIssue && (
                      <div className={styles.incompatBox} role="alert">
                        <span>{joinToIssue.message}</span>
                        {joinToIssue.fixHint && (
                          <span className={styles.incompatFix}>{joinToIssue.fixHint}</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {isVia && state.viaObjectId && (
        <section className={styles.branchCard} aria-label="经中间对象路径配置">
          {wizard.viaLinksError ? (
            <ErrorNotice
              message={wizard.viaLinksError.detail || wizard.viaLinksError.title}
              action={<Button onClick={wizard.retryViaLinks}>重试</Button>}
            />
          ) : (
            <>
              <div className={styles.twoColGrid}>
                <div data-field="viaFromLinkId">
                  <Select
                    name="viaFromLinkId"
                    label={viaFromLabel}
                    disabled={wizard.viaLinksLoading || !state.fromObjectId}
                    options={fromLinkOptions}
                    value={state.viaFromLinkId}
                    placeholder={
                      wizard.viaLinksLoading
                        ? '正在读取外键路径…'
                        : fromLinkOptions.length === 0
                          ? '未找到对应外键链接'
                          : '选择第一条外键路径'
                    }
                    onValueChange={(next) => wizard.setViaLink('from', next)}
                  />
                  {!wizard.viaLinksLoading && state.fromObjectId && fromLinkOptions.length === 0 && (
                    <p className={styles.mutedText}>
                      请先建立从「{fromName || '起点对象'}」指向该中间对象的外键链接。
                    </p>
                  )}
                </div>

                <div data-field="viaToLinkId">
                  <Select
                    name="viaToLinkId"
                    label={viaToLabel}
                    disabled={wizard.viaLinksLoading || !state.toObjectId}
                    options={toLinkOptions}
                    value={state.viaToLinkId}
                    placeholder={
                      wizard.viaLinksLoading
                        ? '正在读取外键路径…'
                        : toLinkOptions.length === 0
                          ? '未找到对应外键链接'
                          : '选择第二条外键路径'
                    }
                    onValueChange={(next) => wizard.setViaLink('to', next)}
                  />
                  {!wizard.viaLinksLoading && state.toObjectId && toLinkOptions.length === 0 && (
                    <p className={styles.mutedText}>
                      请先建立从「{toName || '终点对象'}」指向该中间对象的外键链接。
                    </p>
                  )}
                </div>
              </div>

              {wizard.hasMoreViaLinks && (
                <div className={styles.loadMoreRow}>
                  <Button
                    kind="ghost"
                    size="sm"
                    disabled={wizard.loadingMoreViaLinks}
                    onClick={() => void wizard.loadMoreViaLinks()}
                  >
                    {wizard.loadingMoreViaLinks ? '正在加载更多路径…' : '加载更多外键路径'}
                  </Button>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {wizard.canPrepareSample && (
        <div className={styles.conflictActions}>
          <Button
            size="sm"
            kind="secondary"
            loading={wizard.objectDraft.preparing}
            onClick={() => void wizard.objectDraft.prepareSample()}
          >
            使用工作草稿抽样
          </Button>
          {wizard.objectDraft.error && <ErrorNotice message={wizard.objectDraft.error.message} />}
        </div>
      )}

      {wizard.canSample && (
        <LinkSampleSection
          sampleState={wizard.sampleState}
          canSample
          fromObjectName={fromName || '起点对象'}
          toObjectName={toName || '终点对象'}
          sourceKind={state.sourceKind}
          cardinality={state.cardinality}
          onRetry={wizard.retrySample}
        />
      )}
    </div>
  );
}

function PrimaryKey({
  side, pk, selected, loading,
}: {
  side: 'from' | 'to';
  pk: ReturnType<typeof resolveObjectPrimaryKeyInfo>;
  selected: boolean;
  loading: boolean;
}): ReactElement {
  const type = pk.baseType && (LINK_PROPERTY_TYPE_LABELS[pk.baseType] ?? pk.baseType);
  return (
    <div className={styles.pkReadonlyBox} data-testid={`link-${side}-pk-display`}>
      <span>
        {!selected ? '—' : loading ? '正在读取…' : pk.propertyId
          ? [pk.name, type].filter(Boolean).join(' · ')
          : '未设置主键'}
      </span>
      <span className={styles.typeBadge}>主键</span>
    </div>
  );
}
