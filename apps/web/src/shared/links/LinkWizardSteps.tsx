// 链接四步向导其余步骤视图：第 1 步关系类型、第 3 步双向命名与实时预览、第 4 步核对确认与冲突恢复。
import { type ReactElement, useEffect, useId, useLayoutEffect, useState } from 'react';
import type { SessionDomain } from '../api/requests';
import { LabelsEditor } from '../reusable';
import {
  Button,
  cx,
  ErrorNotice,
  GData,
  GObject,
  IconChevronDown,
  IconChevronRight,
  Input,
  Select,
  type SelectOption,
  type StepDialogFocusTarget,
  Textarea,
} from '../ui';
import { GroupMark } from '../visuals';
import { LinkAttributionField } from './LinkAttributionField';
import { LinkDiagram, LinkEndpoint } from './LinkEndpoints';
import type { LinkWizardController } from './LinkKeysStep';
import {
  buildRelativeQuantityPreview,
  computeLinkApprovalScope,
  getAllowedCardinalities,
  LINK_CARDINALITY_LABELS,
  LINK_SOURCE_KIND_LABELS,
  LINK_VISIBILITY_LABELS,
  type LinkSourceKind,
  type LinkWizardStepId,
  resolveLinkSentences,
} from './linkModel';
import { LinkSampleSection } from './LinkSampleSection';
import {
  mapLinkPointerToLocation,
  resolveObjectPrimaryKeyInfo,
  validateLinkApiNameFormat,
  validateLinkEndApiNameFormat,
} from './linkValidation';
import styles from './LinkWizard.module.css';

const UNSET_VISIBILITY = '__unset__';

const VISIBILITY_OPTIONS: readonly SelectOption<string>[] = [
  { value: UNSET_VISIBILITY, label: '暂不指定' },
  { value: 'prominent', label: LINK_VISIBILITY_LABELS.prominent },
  { value: 'normal', label: LINK_VISIBILITY_LABELS.normal },
  { value: 'hidden', label: LINK_VISIBILITY_LABELS.hidden },
];

const SOURCE_CHOICES: readonly {
  kind: LinkSourceKind;
  description: string;
}[] = [
  { kind: 'fk', description: '一个对象的属性记录另一个对象的主键。' },
  { kind: 'joinTable', description: '用一张表记录两端主键的配对，建立多对多关系。' },
  { kind: 'via', description: '通过已有对象连接两端，保留多对多关系本身的属性。' },
];

function SourceIcon({ kind }: { kind: LinkSourceKind }): ReactElement {
  if (kind === 'joinTable') return <GData size={18} />;
  if (kind === 'via') return <GObject size={18} />;
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" aria-hidden="true">
      <circle cx="13.4" cy="6.6" r="4.5" />
      <path d="M10.2 9.8 2 18 M4 16l-1.8-1.8 M6.5 13.5l-1.8-1.8" />
    </svg>
  );
}

export function LinkTypeStep({ wizard }: { wizard: LinkWizardController }): ReactElement {
  const { state } = wizard;
  const groupName = useId();
  return (
    <div className={styles.stepBody} data-testid="link-step-type">
      <h3 className={styles.stepTitle}>选择关系方式</h3>
      {state.isPublished && (
        <div className={styles.lockNotice}>已发布链接的两端对象和数量关系不可更改。</div>
      )}
      <div className={styles.choiceGrid} role="radiogroup" aria-label="关系方式">
        {SOURCE_CHOICES.map(({ kind, description }) => {
          const active = state.sourceKind === kind;
          const allowed = getAllowedCardinalities(kind);
          return (
            <div key={kind} className={cx(styles.choiceCard, active && styles.choiceCardActive)}>
              <label className={styles.choiceLabel}>
                <input
                  type="radio"
                  name={groupName}
                  checked={active}
                  disabled={state.isPublished && !allowed.includes(state.cardinality)}
                  data-testid={`link-source-kind-${kind}`}
                  onChange={() => wizard.setSourceKind(kind)}
                />
                <SourceIcon kind={kind} />
                <span>
                  <strong>{LINK_SOURCE_KIND_LABELS[kind]}</strong>
                  <span className={styles.choiceDesc}>{description}</span>
                </span>
              </label>
              {active && (
                <div className={styles.choicePreview} data-field="cardinality">
                  <LinkDiagram sourceKind={kind} cardinality={state.cardinality} />
                  {allowed.length > 1 && (
                    <div className={styles.cardinalityRow} role="radiogroup" aria-label="数量关系">
                      {allowed.map((card) => (
                        <label key={card}>
                          <input
                            type="radio"
                            name={`${groupName}-cardinality`}
                            checked={state.cardinality === card}
                            disabled={state.isPublished}
                            data-testid={`link-cardinality-${card}`}
                            onChange={() => wizard.setCardinality(card)}
                          />
                          {LINK_CARDINALITY_LABELS[card]}
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const MORE_NAMING_FIELDS = new Set<string>([
  'linkName',
  'linkApiName',
  'fromEndApiName',
  'toEndApiName',
  'fromEndSentence',
  'toEndSentence',
  'linkDescription',
  'attribution',
]);

interface LinkSentenceRowProps {
  readonly directionPrefix?: string;
  readonly from: LinkWizardController['fromSummary'];
  readonly to: LinkWizardController['toSummary'];
  readonly domains: readonly SessionDomain[];
  readonly apiName: string;
  readonly editApiName?: () => void;
  readonly limit: 'one' | 'many';
  readonly nameField: 'fromEndName' | 'toEndName';
  readonly nameLabel: string;
  readonly nameValue: string;
  readonly nameError?: string;
  readonly onNameChange: (value: string) => void;
}

/** 双向命名句行：在一句自然语言内编辑端显示名，技术 API 名收进更多设置。 */
function LinkSentenceRow({
  directionPrefix,
  from,
  to,
  domains,
  apiName,
  editApiName,
  limit,
  nameField,
  nameLabel,
  nameValue,
  nameError,
  onNameChange,
}: LinkSentenceRowProps): ReactElement {
  const uid = useId();
  const nameErrorId = `${uid}-name-error`;
  const fromName = from?.name || '起点对象';
  const toName = to?.name || '终点对象';
  const apiPath = [from?.apiName, apiName].filter(Boolean).join('.');
  const quantityText = limit === 'many' ? '可以对应多个' : '最多对应一个';

  return (
    <div className={cx(styles.sentenceCard, Boolean(nameError) && styles.sentenceCardError)}>
      <div className={styles.sentenceLine}>
        {directionPrefix && <span className={styles.sentenceDirection}>{directionPrefix}</span>}
        <span>每个</span>
        <LinkEndpoint object={from ?? { name: fromName }} domains={domains} size={18} />
        <span>{quantityText}</span>
        <LinkEndpoint object={to ?? { name: toName }} domains={domains} size={18} />
        <span>，叫做</span>
        <input
          type="text"
          name={nameField}
          data-field={nameField}
          aria-label={nameLabel}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? nameErrorId : undefined}
          className={cx(styles.sentenceNameInput, nameError && styles.sentenceInputInvalid)}
          value={nameValue}
          placeholder={toName}
          onChange={(e) => onNameChange(e.target.value)}
        />
      </div>

      {apiName && (
        <div className={styles.sentenceApiRow}>
          <span>API 名</span>
          {editApiName ? (
            <button type="button" className={styles.apiLink} onClick={editApiName}
              aria-label={`修改 API 名 ${apiPath}`}>
              <code>{apiPath}</code>
            </button>
          ) : (
            <code>{apiPath}</code>
          )}
        </div>
      )}

      {nameError && (
        <div id={nameErrorId} role="alert" className={styles.sentenceError}>
          {nameError}
        </div>
      )}
    </div>
  );
}

/** 第 3 步：用两行句式就地编辑两个方向的显示名，已自动生成的技术 API 名与低频配置收进更多设置。 */
export function LinkNamingStep({
  wizard,
  domains,
  focusTarget = null,
  onLocateField,
}: {
  wizard: LinkWizardController;
  domains: readonly SessionDomain[];
  focusTarget?: StepDialogFocusTarget | null;
  onLocateField: (stepId: LinkWizardStepId, fieldName: string) => void;
}): ReactElement {
  const { state } = wizard;
  const [moreOpen, setMoreOpen] = useState(false);
  const [attributionEditedSinceError, setAttributionEditedSinceError] = useState(false);
  const isManyToMany = state.cardinality === 'manyToMany';

  const setAttributionPanelOpen = wizard.setAttributionPanelOpen;
  useEffect(() => {
    setAttributionPanelOpen(moreOpen && isManyToMany);
    return () => {
      setAttributionPanelOpen(false);
    };
  }, [isManyToMany, moreOpen, setAttributionPanelOpen]);

  useEffect(() => {
    setAttributionEditedSinceError(false);
  }, [wizard.commitError]);

  const rawAttributionServerError =
    wizard.commitError?.fieldErrors.find(
      (fe) => mapLinkPointerToLocation(fe.pointer).fieldName === 'attribution',
    )?.reason ?? undefined;
  const attributionServerError = attributionEditedSinceError
    ? undefined
    : rawAttributionServerError;

  const fromName = wizard.fromSummary?.name || '起点对象';
  const toName = wizard.toSummary?.name || '终点对象';
  const fromApi = wizard.fromSummary?.apiName?.trim() || '';
  const toApi = wizard.toSummary?.apiName?.trim() || '';
  const isSelf = Boolean(state.fromObjectId && state.fromObjectId === state.toObjectId);
  const preview = buildRelativeQuantityPreview(fromName, toName, state.cardinality);

  const topFmtErr = validateLinkApiNameFormat(state.apiName);
  const topApiError =
    topFmtErr ??
    (wizard.topNameCheck.status === 'taken' || wizard.topNameCheck.status === 'invalid'
      ? wizard.topNameCheck.message ?? undefined
      : undefined);
  const topApiHint =
    !topApiError &&
    (wizard.topNameCheck.status === 'otherDraft' || wizard.topNameCheck.status === 'checking')
      ? wizard.topNameCheck.message ?? undefined
      : undefined;

  const fromFmtErr = validateLinkEndApiNameFormat(state.fromEndApiName);
  const fromEndApiError =
    fromFmtErr ??
    (wizard.fromEndNameCheck.status === 'taken' || wizard.fromEndNameCheck.status === 'invalid'
      ? wizard.fromEndNameCheck.message ?? undefined
      : wizard.blockingIssues.find((i) => i.fieldName === 'fromEndApiName')?.message);
  const fromEndApiHint =
    !fromEndApiError &&
    (wizard.fromEndNameCheck.status === 'otherDraft' ||
      wizard.fromEndNameCheck.status === 'checking')
      ? wizard.fromEndNameCheck.message ?? undefined
      : undefined;

  const toFmtErr = validateLinkEndApiNameFormat(state.toEndApiName);
  const toEndApiError =
    toFmtErr ??
    (wizard.toEndNameCheck.status === 'taken' || wizard.toEndNameCheck.status === 'invalid'
      ? wizard.toEndNameCheck.message ?? undefined
      : wizard.blockingIssues.find((i) => i.fieldName === 'toEndApiName')?.message);
  const toEndApiHint =
    !toEndApiError &&
    (wizard.toEndNameCheck.status === 'otherDraft' || wizard.toEndNameCheck.status === 'checking')
      ? wizard.toEndNameCheck.message ?? undefined
      : undefined;

  const fromEndNameErr = wizard.blockingIssues.find((i) => i.fieldName === 'fromEndName')?.message;
  const toEndNameErr = wizard.blockingIssues.find((i) => i.fieldName === 'toEndName')?.message;

  const hasFoldedBlockingIssue = wizard.blockingIssues.some((issue) =>
    MORE_NAMING_FIELDS.has(issue.fieldName),
  );
  const hasFoldedServerError = (wizard.commitError?.fieldErrors ?? []).some((fe) =>
    MORE_NAMING_FIELDS.has(mapLinkPointerToLocation(fe.pointer).fieldName),
  );
  const endpointsReady = Boolean(
    wizard.fromSummary && wizard.toSummary && !wizard.fromDetailLoading && !wizard.toDetailLoading,
  );
  const missingAutoDefaults =
    endpointsReady &&
    (!state.name.trim() ||
      !state.apiName.trim() ||
      !state.fromEndApiName.trim() ||
      !state.toEndApiName.trim());
  const focusingFoldedField = Boolean(
    focusTarget?.stepId === 'naming' && MORE_NAMING_FIELDS.has(focusTarget.fieldName),
  );
  const shouldOpenMore =
    focusingFoldedField ||
    (state.step === 'naming' &&
      (Boolean(topApiError) ||
        Boolean(fromEndApiError) ||
        Boolean(toEndApiError) ||
        wizard.topNameCheck.status === 'otherDraft' ||
        wizard.fromEndNameCheck.status === 'otherDraft' ||
        wizard.toEndNameCheck.status === 'otherDraft' ||
        hasFoldedBlockingIssue ||
        hasFoldedServerError ||
        missingAutoDefaults));

  // 需处理折叠区内的缺省、冲突、校验失败或定位字段时自动展开，展开后由用户自行收起，不打断输入
  useLayoutEffect(() => {
    if (shouldOpenMore) {
      setMoreOpen(true);
    }
  }, [focusTarget, shouldOpenMore]);

  return (
    <div className={styles.stepBody} data-testid="link-step-naming">
      <h3 className={styles.stepTitle}>两个方向分别怎么称呼？</h3>
      <div className={styles.sentenceList}>
        <LinkSentenceRow
          directionPrefix={isSelf ? '正向：' : undefined}
          from={wizard.fromSummary}
          to={wizard.toSummary}
          domains={domains}
          apiName={state.mode === 'create' ? state.fromEndApiName : ''}
          editApiName={state.status === 'active' ? undefined : () => onLocateField('naming', 'fromEndApiName')}
          limit={preview.fromLimit}
          nameField="fromEndName"
          nameLabel={
            isSelf
              ? `正向从「${fromName}」看「${toName}」的显示名`
              : `从「${fromName}」看「${toName}」的显示名`
          }
          nameValue={state.fromEndName}
          nameError={fromEndNameErr}
          onNameChange={(value) => wizard.updateNaming({ fromEndName: value })}
        />

        <LinkSentenceRow
          directionPrefix={isSelf ? '反向：' : undefined}
          from={wizard.toSummary}
          to={wizard.fromSummary}
          domains={domains}
          apiName={state.mode === 'create' ? state.toEndApiName : ''}
          editApiName={state.status === 'active' ? undefined : () => onLocateField('naming', 'toEndApiName')}
          limit={preview.toLimit}
          nameField="toEndName"
          nameLabel={
            isSelf
              ? `反向从「${toName}」看「${fromName}」的显示名`
              : `从「${toName}」看「${fromName}」的显示名`
          }
          nameValue={state.toEndName}
          nameError={toEndNameErr}
          onNameChange={(value) => wizard.updateNaming({ toEndName: value })}
        />
      </div>

      {/* 技术 API 名、顶层命名、自定义短句、说明及低频设置折叠区 */}
      <section className={styles.sampleDisclosure}>
        <button
          type="button"
          className={styles.disclosureTrigger}
          aria-expanded={moreOpen}
          data-testid="link-naming-more-toggle"
          onClick={() => setMoreOpen((v) => !v)}
        >
          <span className={styles.disclosureHeading}>
            {moreOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
            <span>更多设置</span>
          </span>
        </button>
        {moreOpen && (
          <div className={styles.disclosureBody}>
            <div className={styles.twoColGrid}>
              <Input
                name="linkName"
                data-field="linkName"
                label="链接名称"
                placeholder="输入链接名称"
                value={state.name}
                onChange={(e) => wizard.updateNaming({ name: e.target.value })}
              />
              <Input
                name="linkApiName"
                data-field="linkApiName"
                label="链接 API 名"
                monospace
                disabled={state.status === 'active'}
                placeholder="自动生成，可修改"
                value={state.apiName}
                error={topApiError}
                hint={topApiHint}
                onChange={(e) => wizard.updateNaming({ apiName: e.target.value })}
              />
            </div>

            <div className={styles.twoColGrid}>
              <Input
                name="fromEndApiName"
                data-field="fromEndApiName"
                label={
                  isSelf
                    ? `正向端 API 名${fromApi ? `（${fromApi}.）` : ''}`
                    : `从「${fromName}」看端 API 名${fromApi ? `（${fromApi}.）` : ''}`
                }
                monospace
                disabled={state.status === 'active'}
                placeholder="自动生成，可修改"
                value={state.fromEndApiName}
                error={fromEndApiError}
                hint={fromEndApiHint}
                onChange={(e) => wizard.updateNaming({ fromEndApiName: e.target.value })}
              />
              <Input
                name="toEndApiName"
                data-field="toEndApiName"
                label={
                  isSelf
                    ? `反向端 API 名${toApi ? `（${toApi}.）` : ''}`
                    : `从「${toName}」看端 API 名${toApi ? `（${toApi}.）` : ''}`
                }
                monospace
                disabled={state.status === 'active'}
                placeholder="自动生成，可修改"
                value={state.toEndApiName}
                error={toEndApiError}
                hint={toEndApiHint}
                onChange={(e) => wizard.updateNaming({ toEndApiName: e.target.value })}
              />
            </div>

            <div className={styles.twoColGrid}>
              <Input
                name="fromEndSentence"
                data-field="fromEndSentence"
                label={isSelf ? '正向业务短句' : `从「${fromName}」看的业务短句`}
                placeholder={preview.fromSentence}
                value={state.fromEndSentence}
                onChange={(e) => wizard.updateNaming({ fromEndSentence: e.target.value })}
              />
              <Input
                name="toEndSentence"
                data-field="toEndSentence"
                label={isSelf ? '反向业务短句' : `从「${toName}」看的业务短句`}
                placeholder={preview.toSentence}
                value={state.toEndSentence}
                onChange={(e) => wizard.updateNaming({ toEndSentence: e.target.value })}
              />
            </div>

            <Textarea
              name="linkDescription"
              data-field="linkDescription"
              label="说明"
              rows={2}
              placeholder="输入关系说明"
              value={state.description}
              onChange={(e) => wizard.updateNaming({ description: e.target.value })}
            />

            <LabelsEditor
              value={state.labels}
              onChange={(nextLabels) => wizard.updateNaming({ labels: nextLabels })}
            />

            <Select
              label="可见性"
              options={VISIBILITY_OPTIONS}
              value={state.visibility || UNSET_VISIBILITY}
              onValueChange={(next) =>
                wizard.updateNaming({
                  visibility:
                    !next || next === UNSET_VISIBILITY
                      ? ''
                      : (next as LinkWizardController['state']['visibility']),
                })
              }
            />

            {isManyToMany && (
              <LinkAttributionField
                value={state.attribution}
                sourceKind={state.sourceKind}
                domains={domains}
                viaObjectDetail={wizard.viaObjectDetail}
                viaObjectDetailLoading={wizard.viaObjectDetailLoading}
                viaObjectDetailError={wizard.viaObjectDetailError}
                onRetryViaObjectDetail={wizard.retryViaObjectDetail}
                attribution={wizard.attribution}
                serverError={attributionServerError}
                onChange={(nextId) => {
                  setAttributionEditedSinceError(true);
                  wizard.setAttribution(nextId);
                }}
              />
            )}
          </div>
        )}
      </section>
    </div>
  );
}

/** 第 4 步：以紧凑业务摘要核对链接配置、跨组预计审批分组与首屏可见抽样结果。 */
export function LinkConfirmStep({
  wizard,
  domains,
  domainName,
  changeTitle,
  onLocateField,
}: {
  wizard: LinkWizardController;
  domains: readonly SessionDomain[];
  domainName: string;
  changeTitle: string;
  onLocateField: (stepId: LinkWizardStepId, fieldName: string) => void;
}): ReactElement {
  const { state } = wizard;
  const fromName = wizard.fromSummary?.name || '未选择起点';
  const toName = wizard.toSummary?.name || '未选择终点';
  const preview = buildRelativeQuantityPreview(fromName, toName, state.cardinality);
  const fromPk = resolveObjectPrimaryKeyInfo(wizard.fromDetail);
  const approvalScope = computeLinkApprovalScope({
    linkDomainId: state.domainId,
    fromDomainId: wizard.fromDetail?.document.domainId ?? wizard.fromSummary?.domainId ?? null,
    toDomainId: wizard.toDetail?.document.domainId ?? wizard.toSummary?.domainId ?? null,
    domains,
  });

  const fkProp = wizard.toDetail?.document.properties?.find(
    (p) => p.stableId === state.fkPropertyId,
  );
  const viaObjName =
    wizard.objectSummaries.find((o) => o.id === state.viaObjectId)?.name || '未选择中间对象';
  const fromLinkSummary = wizard.fromLinkCandidates.find((l) => l.id === state.viaFromLinkId);
  const toLinkSummary = wizard.toLinkCandidates.find((l) => l.id === state.viaToLinkId);

  const basisSummary = (() => {
    if (state.sourceKind === 'fk') {
      const fkLabel = fkProp?.name?.trim() || fkProp?.apiName?.trim() || '未选择外键属性';
      return `「${toName}」.${fkLabel} → 「${fromName}」主键 ${fromPk.name || '未设置'}`;
    }
    if (state.sourceKind === 'joinTable') {
      if (!state.joinTable) {
        return '未选择独立关联表';
      }
      const joinTableLabel = state.joinTable.namespace
        ? `${state.joinTable.namespace}.${state.joinTable.name}`
        : state.joinTable.name;
      return `关联表 ${joinTableLabel}（${state.joinFromColumn?.name ?? '未选左列'} ↔ ${state.joinToColumn?.name ?? '未选右列'}）`;
    }
    return `经中间对象「${viaObjName}」（路径 1：${fromLinkSummary?.name || '未选'}；路径 2：${toLinkSummary?.name || '未选'}）`;
  })();

  const serverFieldErrors = wizard.commitError?.fieldErrors ?? [];

  return (
    <div className={styles.stepBody} data-testid="link-step-confirm">
      <h3 className={styles.stepTitle}>确认保存位置</h3>
      <div className={styles.destination}>
        <GroupMark domain={domains.find((item) => item.id === state.domainId) ?? null} />
        <strong>{domainName}</strong>
        <IconChevronRight size={16} />
        <span>{changeTitle}</span>
      </div>
      {/* 重开编辑基线已过期提醒（不偷换基线版本，禁止直接盲覆盖） */}
      {wizard.staleBaseline && !wizard.canRetryCommit && (
        <div className={styles.staleBaselineBox} role="alert" data-testid="link-stale-baseline">
          <span>该链接草稿已更新，旧配置无法直接保存。重新配置将放弃本次未保存修改。</span>
          <div>
            <Button
              kind="secondary"
              size="sm"
              data-testid="link-reset-latest-baseline"
              onClick={wizard.resetToLatestBaseline}
            >
              按最新草稿重新配置
            </Button>
          </div>
        </div>
      )}

      {/* 首存或重试期间有新增输入待继续保存提醒 */}
      {wizard.followUpNotice && (
        <div className={styles.pendingNotice} role="status">
          {wizard.followUpNotice}
        </div>
      )}

      {/* 待确认提交状态 */}
      {!wizard.submitting && wizard.canRetryCommit && (
        <div className={styles.pendingNotice} role="status" data-testid="link-pending-commit">
          {state.pendingCommitPlan?.kind === 'create'
            ? '保存结果待确认，重试不会重复创建；期间修改会在确认后补存。'
            : '保存结果待确认，重试不会重复写入；期间修改会在确认后补存。'}
        </div>
      )}

      {/* HTTP 412 冲突恢复区（保留本地全部输入） */}
      {wizard.conflict.active && (
        <div className={styles.conflictBox} role="alert" data-testid="link-conflict-panel">
          <span>该链接草稿已被更新，本地输入已保留。请读取最新版本后决定采用最新或覆盖。</span>
          {wizard.conflict.latestDetail && (
            <div className={styles.mutedText}>
              最新版本：修订 {wizard.conflict.latestDetail.revision ?? '—'} ·{' '}
              {wizard.conflict.latestDetail.summary.name}（
              {resolveLinkSentences(wizard.conflict.latestDetail.summary).fromSentence}）
            </div>
          )}
          {wizard.conflict.error && (
            <ErrorNotice
              message={wizard.conflict.error.detail || wizard.conflict.error.title}
              requestId={wizard.conflict.error.requestId ?? undefined}
            />
          )}
          <div className={styles.conflictActions}>
            <Button
              kind="secondary"
              size="sm"
              disabled={wizard.conflict.loadingLatest}
              onClick={() => void wizard.reloadLatestOnConflict()}
            >
              {wizard.conflict.loadingLatest ? '正在读取最新版本…' : '读取最新版本'}
            </Button>
            {wizard.conflict.latestDetail && (
              <>
                <Button kind="primary" size="sm" onClick={wizard.acceptLatestOnConflict}>
                  采用最新版本（放弃本次输入）
                </Button>
                <Button kind="secondary" size="sm" onClick={wizard.rebaseAndKeepLocalOnConflict}>
                  保留我的输入并准备覆盖
                </Button>
              </>
            )}
          </div>
        </div>
      )}

      {/* 明确错误与服务端字段定位 */}
      {!wizard.submitting &&
        (!wizard.canRetryCommit || wizard.commitError !== state.pendingCommitError) &&
        !wizard.conflict.active &&
        wizard.commitError && (
          <ErrorNotice
            message={
              wizard.commitError.detail && wizard.commitError.detail !== wizard.commitError.title
                ? `${wizard.commitError.title}：${wizard.commitError.detail}`
                : wizard.commitError.title
            }
            requestId={wizard.commitError.requestId ?? undefined}
            action={wizard.objectDraft.picker}
          />
        )}

      {serverFieldErrors.length > 0 && (
        <ul className={styles.issueList} aria-label="服务端校验定位">
          {serverFieldErrors.map((fe, idx) => {
            const loc = mapLinkPointerToLocation(fe.pointer);
            return (
              <li key={`${fe.pointer}-${idx}`} className={styles.issueRow}>
                <span>
                  {loc.label}：{fe.reason}
                </span>
                <Button
                  kind="secondary"
                  size="sm"
                  onClick={() => onLocateField(loc.stepId, loc.fieldName)}
                >
                  去修正
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {/* 客户端阻断校验清单（可一键跳步聚焦） */}
      {wizard.blockingIssues.length > 0 && (
        <ul className={styles.issueList} aria-label="待修正阻断项" data-testid="link-blocking-list">
          {wizard.blockingIssues.map((issue, idx) => (
            <li key={`${issue.fieldName}-${idx}`} className={styles.issueRow}>
              <span>{issue.message}</span>
              <Button
                kind="secondary"
                size="sm"
                onClick={() => onLocateField(issue.stepId, issue.fieldName)}
              >
                去修正
              </Button>
            </li>
          ))}
        </ul>
      )}

      <dl className={styles.confirmList}>
        <div className={styles.confirmItem}>
          <dt>链接</dt>
          <dd>
            {state.name.trim() || `${fromName}关联${toName}`}
            {' · '}{LINK_CARDINALITY_LABELS[state.cardinality]}
            {' · '}{LINK_SOURCE_KIND_LABELS[state.sourceKind]}
          </dd>
        </div>
        <div className={styles.confirmItem}>
          <dt>从{fromName}看</dt>
          <dd>
            {state.fromEndName.trim() || toName}
            {' · '}{state.fromEndSentence.trim() || preview.fromSentence}
          </dd>
        </div>
        <div className={styles.confirmItem}>
          <dt>从{toName}看</dt>
          <dd>
            {state.toEndName.trim() || fromName}
            {' · '}{state.toEndSentence.trim() || preview.toSentence}
          </dd>
        </div>
        <div className={styles.confirmItem}>
          <dt>连接键</dt>
          <dd>{basisSummary}</dd>
        </div>
        {state.mode === 'create' && state.apiName && (
          <div className={styles.confirmItem}>
            <dt>API 名</dt>
            <dd><code>{state.apiName}</code></dd>
          </div>
        )}
        {state.cardinality === 'manyToMany' && state.attribution?.trim() && (
          <div className={styles.confirmItem} data-testid="link-confirm-attribution">
            <dt>分摊规则</dt>
            <dd>
              {wizard.attribution.selected.status === 'resolved' &&
              wizard.attribution.selected.name ? (
                wizard.attribution.selected.name
              ) : wizard.attribution.selected.status === 'loading' ? (
                '正在读取分摊规则…'
              ) : wizard.attribution.selected.status === 'error' ? (
                <span className={styles.confirmInlineError}>
                  <span>已绑定分摊规则（读取失败）</span>
                  <Button
                    kind="ghost"
                    size="sm"
                    onClick={wizard.attribution.selected.retry}
                  >
                    重试
                  </Button>
                </span>
              ) : (
                '已绑定分摊规则（当前不可查看）'
              )}
            </dd>
          </div>
        )}
      </dl>

      {approvalScope.isCrossDomain && (
        <div
          className={styles.approvalScopeBox}
          role="note"
          data-testid="link-confirm-approval-scope"
        >
          <span className={styles.approvalScopeLabel}>预计审批分组</span>
          <span className={styles.approvalScopeValue}>
            {approvalScope.involvedDomains.map((d) => d.name).join('、')}
          </span>
        </div>
      )}

      {wizard.fkAdvisory && (
        <div className={styles.advisoryBox} role="status">
          {wizard.fkAdvisory}
        </div>
      )}

      {wizard.canSample && (
        <LinkSampleSection
          sampleState={wizard.sampleState}
          canSample
          fromObjectName={fromName}
          toObjectName={toName}
          sourceKind={state.sourceKind}
          cardinality={state.cardinality}
          variant="confirm"
          onRetry={wizard.retrySample}
        />
      )}
    </div>
  );
}
