// 从表建对象向导：对象命名与可选设置、数据范围选择与最终事实确认页。
import { type KeyboardEvent, type ReactElement, useMemo, useState } from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { VisualMark } from '../../../shared/visuals';
import { ObjectVisualField } from '../components/ObjectVisualField';
import type {
  DataProfile,
  DefinitionVisibility,
  ObjectProposal,
  SourceColumn,
} from '../../../shared/api/definitions';
import {
  cx,
  GMembers,
  GObject,
  IconAlertCircle,
  IconAlertTriangle,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  Input,
  Select,
  type SelectOption,
  Textarea,
} from '../../../shared/ui';
import {
  DEFINITION_VISIBILITY_LABELS,
  getPlantPropertyEligibility,
  resolvePropertyRef,
  validateObjectApiNameFormat,
} from '../model/draftModel';
import {
  buildDraftFromWizardState,
  formatMainKeySampleStatus,
  type MappingWizardState,
  type MappingWizardStepId,
  resolveEffectiveGrain,
  type WizardCommitValidation,
} from './mappingModel';
import { formatWizardRowEstimate } from './TablePickStep';
import styles from './TableMappingWizard.module.css';

const EMPTY_VALUE = '__empty__';

const VISIBILITY_OPTIONS: readonly SelectOption<string>[] = [
  { value: EMPTY_VALUE, label: '默认' },
  { value: 'prominent', label: DEFINITION_VISIBILITY_LABELS.prominent },
  { value: 'normal', label: DEFINITION_VISIBILITY_LABELS.normal },
  { value: 'hidden', label: DEFINITION_VISIBILITY_LABELS.hidden },
];

export type WizardObjectFieldPatch = Partial<Pick<
  MappingWizardState,
  'name' | 'apiName' | 'icon' | 'colorHue' | 'description' | 'grain' | 'systemOfRecord' |
  'aliases' | 'visibility' | 'dataScope' | 'primaryKeyRowKey' | 'titleRowKey' | 'plantRowKey'
>>;

export type WizardFocusTarget =
  | 'name'
  | 'apiName'
  | 'title'
  | 'dataScope'
  | 'plantProperty'
  | 'systemOfRecord';

export interface NamingStepProps {
  readonly state: MappingWizardState;
  readonly focusTarget?: WizardFocusTarget | null;
  readonly onSetObjectField: (patch: WizardObjectFieldPatch) => void;
}

/** 名称旁可按需选择图标和配色，自动填入的技术标识默认收起。 */
export function NamingStep({
  state,
  focusTarget = null,
  onSetObjectField,
}: NamingStepProps): ReactElement {
  const [aliasDraft, setAliasDraft] = useState('');
  const [moreOpen, setMoreOpen] = useState(
    focusTarget === 'apiName' || focusTarget === 'systemOfRecord',
  );

  const objectApiError = useMemo(
    () => validateObjectApiNameFormat(state.apiName) ?? undefined,
    [state.apiName],
  );

  const commitAlias = (raw: string): void => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setAliasDraft('');
      return;
    }
    if (!state.aliases.includes(trimmed)) {
      onSetObjectField({ aliases: [...state.aliases, trimmed] });
    }
    setAliasDraft('');
  };

  const handleAliasKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      commitAlias(aliasDraft);
      return;
    }
    if (event.key === 'Backspace' && !aliasDraft && state.aliases.length > 0) {
      onSetObjectField({ aliases: state.aliases.slice(0, -1) });
    }
  };

  return (
    <div className={styles.stepContent} data-testid="mapping-step-naming">
      <div className={styles.namingRow}>
        <ObjectVisualField
          value={{ icon: state.icon, colorHue: state.colorHue }}
          domainId={state.domainId}
          onChange={({ icon, colorHue }) => onSetObjectField({ icon, colorHue })}
        />
        <Input
          label={state.mode === 'create' ? '显示名称 *' : '显示名称'}
          name="wizardName"
          required={state.mode === 'create'}
          aria-required={state.mode === 'create'}
          value={state.name}
          autoFocus={!focusTarget || focusTarget === 'name'}
          onChange={(event) => onSetObjectField({ name: event.target.value })}
        />
      </div>

      <Textarea
        label="说明"
        name="wizardDescription"
        rows={2}
        value={state.description}
        placeholder="选填，简述业务含义"
        onChange={(event) => onSetObjectField({ description: event.target.value })}
      />

      <section className={styles.disclosure}>
        <button
          type="button"
          className={styles.disclosureTrigger}
          aria-expanded={moreOpen || Boolean(objectApiError)}
          onClick={() => setMoreOpen((open) => !open)}
        >
          <span className={styles.disclosureHeading}>
            {moreOpen || objectApiError ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
            <span>更多设置</span>
          </span>
          {(state.aliases.length > 0 || state.systemOfRecord.trim() || state.visibility) && (
            <span className={styles.disclosureMeta}>已填写</span>
          )}
        </button>
        {(moreOpen || objectApiError) && (
          <div className={styles.disclosureBody}>
            <Input
              label="API 名"
              name="wizardApiName"
              disabled={state.existingBaseDraft?.status === 'active' ||
                state.existingBaseDraft?.status === 'deprecated'}
              monospace
              value={state.apiName}
              autoFocus={focusTarget === 'apiName'}
              placeholder="自动生成，可修改"
              error={objectApiError}
              onFocus={() => setMoreOpen(true)}
              onChange={(event) => onSetObjectField({ apiName: event.target.value })}
            />
            <div className={styles.aliasField}>
              <label htmlFor="wizard-alias-input" className={styles.fieldLabel}>
                别名
              </label>
              <div className={styles.chipBox}>
                {state.aliases.map((alias) => (
                  <span key={alias} className={styles.aliasChip}>
                    <span>{alias}</span>
                    <button
                      type="button"
                      className={styles.aliasRemoveBtn}
                      aria-label={`移除别名 ${alias}`}
                      onClick={() =>
                        onSetObjectField({
                          aliases: state.aliases.filter((item) => item !== alias),
                        })
                      }
                    >
                      <IconClose size={12} />
                    </button>
                  </span>
                ))}
                <input
                  id="wizard-alias-input"
                  type="text"
                  className={styles.aliasInput}
                  value={aliasDraft}
                  placeholder={state.aliases.length === 0 ? '回车添加别名' : '继续添加'}
                  onChange={(event) => setAliasDraft(event.target.value)}
                  onKeyDown={handleAliasKeyDown}
                  onBlur={() => {
                    if (aliasDraft.trim()) {
                      commitAlias(aliasDraft);
                    }
                  }}
                />
              </div>
            </div>

            <div className={styles.fieldRow}>
              <Input
                label="权威来源"
                name="wizardSystemOfRecord"
                value={state.systemOfRecord}
                autoFocus={focusTarget === 'systemOfRecord'}
                placeholder="选填，权威业务系统"
                onChange={(event) => onSetObjectField({ systemOfRecord: event.target.value })}
              />
              <Select
                label="可见性"
                options={VISIBILITY_OPTIONS}
                value={state.visibility || EMPTY_VALUE}
                onValueChange={(next) =>
                  onSetObjectField({
                    visibility:
                      !next || next === EMPTY_VALUE ? '' : (next as DefinitionVisibility),
                  })
                }
              />
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

export interface DataScopeStepProps {
  readonly state: MappingWizardState;
  readonly domainName: string;
  readonly proposal: ObjectProposal | null;
  readonly validation?: WizardCommitValidation;
  readonly focusTarget?: WizardFocusTarget | null;
  readonly onSetObjectField: (patch: WizardObjectFieldPatch) => void;
}

/** 第 4 步：两张直白卡片选择按授权范围或组内共享；不默认组内共享，可直接留空保存草稿。 */
export function DataScopeStep({
  state,
  domainName,
  proposal,
  validation,
  focusTarget = null,
  onSetObjectField,
}: DataScopeStepProps): ReactElement {
  const candidateDraft = useMemo(() => buildDraftFromWizardState(state), [state]);
  const selectedProps = useMemo(
    () => state.properties.filter((prop) => prop.selected),
    [state.properties],
  );

  const eligiblePlantProps = useMemo(() => {
    return selectedProps.filter((prop) => {
      const editable = candidateDraft.properties.find((p) => p.rowKey === prop.rowKey);
      return Boolean(editable && getPlantPropertyEligibility(candidateDraft, editable).eligible);
    });
  }, [candidateDraft, selectedProps]);

  const plantOptions = useMemo<SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = [{ value: EMPTY_VALUE, label: '暂不指定' }];
    for (const prop of selectedProps) {
      const editable = candidateDraft.properties.find((p) => p.rowKey === prop.rowKey);
      const check = editable
        ? getPlantPropertyEligibility(candidateDraft, editable)
        : { eligible: false, reason: '暂不可选' };
      const label = prop.name.trim() || prop.columnBinding?.name || prop.apiName || '未命名属性';
      options.push({
        value: prop.rowKey,
        label,
        description: check.eligible
          ? prop.columnBinding?.name || '主表列'
          : (check.reason ?? '不可作为范围属性'),
        disabled: !check.eligible && prop.rowKey !== state.plantRowKey,
      });
    }
    return options;
  }, [candidateDraft, selectedProps, state.plantRowKey]);

  const quickPlantCandidates = useMemo(() => {
    if (!proposal || proposal.plantCandidates.length === 0) {
      return [];
    }
    const items: Array<{ rowKey: string; label: string }> = [];
    const seen = new Set<string>();
    for (const colName of proposal.plantCandidates) {
      const prop = eligiblePlantProps.find((p) => p.columnBinding?.name === colName);
      if (!prop || seen.has(prop.rowKey)) {
        continue;
      }
      seen.add(prop.rowKey);
      items.push({ rowKey: prop.rowKey, label: prop.name.trim() || colName });
    }
    return items;
  }, [eligiblePlantProps, proposal]);

  const canUsePlant = eligiblePlantProps.length > 0;
  const hasScopedIdentifier = Boolean(candidateDraft.scopedIdentifier);
  const scopeBlockingMessages = useMemo(
    () =>
      (validation?.blockingItems ?? [])
        .filter((item) => item.step === 'scope')
        .map((item) => item.message),
    [validation?.blockingItems],
  );

  const handleSelectPlantScope = (): void => {
    if (!canUsePlant) {
      return;
    }
    if (state.dataScope === 'plant') {
      if (!hasScopedIdentifier) {
        onSetObjectField({ dataScope: '', plantRowKey: null });
      }
      return;
    }
    const existingPlantRowKey =
      hasScopedIdentifier && state.existingBaseDraft
        ? (resolvePropertyRef(state.existingBaseDraft, state.existingBaseDraft.plantProperty)
            ?.rowKey ?? null)
        : null;
    const restoredExistingPlantRowKey =
      existingPlantRowKey && eligiblePlantProps.some((prop) => prop.rowKey === existingPlantRowKey)
        ? existingPlantRowKey
        : null;
    const autoPlantRowKey =
      state.plantRowKey ??
      restoredExistingPlantRowKey ??
      (quickPlantCandidates.length === 1 ? (quickPlantCandidates[0]?.rowKey ?? null) : null);
    onSetObjectField({
      dataScope: 'plant',
      plantRowKey: autoPlantRowKey,
    });
  };

  const handleSelectDomainScope = (): void => {
    if (state.dataScope === 'domain') {
      if (!hasScopedIdentifier) {
        onSetObjectField({ dataScope: '', plantRowKey: null });
      }
      return;
    }
    onSetObjectField({ dataScope: 'domain', plantRowKey: null });
  };

  return (
    <div className={styles.stepContent} data-testid="mapping-step-scope">
      <div className={styles.scopeCards}>
        <button
          type="button"
          disabled={!canUsePlant}
          autoFocus={focusTarget === 'dataScope' && canUsePlant}
          aria-pressed={state.dataScope === 'plant'}
          data-testid="mapping-scope-plant"
          className={cx(styles.scopeCard, state.dataScope === 'plant' && styles.scopeCardOn)}
          onClick={handleSelectPlantScope}
        >
          <GObject size={20} className={styles.scopeGlyph} />
          <span className={styles.scopeTitle}>按授权范围</span>
          <span className={styles.scopeDesc}>
            {canUsePlant
              ? '只显示范围值已获授权的行，缺少范围值的行不可见'
              : '需要一个非敏感的文本或整数主表列'}
          </span>
        </button>

        <button
          type="button"
          autoFocus={focusTarget === 'dataScope' && !canUsePlant}
          aria-pressed={state.dataScope === 'domain'}
          data-testid="mapping-scope-domain"
          className={cx(styles.scopeCard, state.dataScope === 'domain' && styles.scopeCardOn)}
          onClick={handleSelectDomainScope}
        >
          <GMembers size={20} className={styles.scopeGlyph} />
          <span className={styles.scopeTitle}>组内共享</span>
          <span className={styles.scopeDesc}>{domainName}中有数据读取权限的成员可查看全部行</span>
        </button>
      </div>

      {state.dataScope === 'plant' && (
        <div className={styles.plantSelectArea} data-focus-target="plantProperty">
          <Select
            label="范围属性"
            options={plantOptions}
            value={state.plantRowKey ?? EMPTY_VALUE}
            onValueChange={(next) =>
              onSetObjectField({ plantRowKey: !next || next === EMPTY_VALUE ? null : next })
            }
          />
          {quickPlantCandidates.length > 1 && (
            <div className={styles.candidateRow}>
              <span className={styles.candidateLabel}>候选列：</span>
              <div className={styles.candidateGrid}>
                {quickPlantCandidates.map((item) => (
                  <button
                    key={item.rowKey}
                    type="button"
                    className={cx(
                      styles.candidateChip,
                      state.plantRowKey === item.rowKey && styles.candidateChipActive,
                    )}
                    onClick={() => onSetObjectField({ plantRowKey: item.rowKey })}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {state.dataScope !== '' && !hasScopedIdentifier && (
        <div className={styles.scopeClearRow}>
          <button
            type="button"
            className={styles.inlineLink}
            onClick={() => onSetObjectField({ dataScope: '', plantRowKey: null })}
          >
            暂不选择，先存草稿
          </button>
        </div>
      )}

      {scopeBlockingMessages.length > 0 && (
        <ul className={styles.checkList} role="alert" data-testid="mapping-scope-blocking">
          {scopeBlockingMessages.map((msg) => (
            <li key={msg} className={styles.checkItemBad}>
              <IconAlertCircle size={15} className={styles.iconBad} />
              <span className={styles.checkItemText}>{msg}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface MissingBeforeReviewItem {
  readonly key: WizardFocusTarget;
  readonly label: string;
  readonly step: MappingWizardStepId;
}

export interface ConfirmStepProps {
  readonly state: MappingWizardState;
  readonly domainName: string;
  readonly mainProfile: DataProfile | null;
  readonly proposalLoading: boolean;
  readonly validation: WizardCommitValidation;
  readonly committing?: boolean;
  readonly onGoToStep: (step: MappingWizardStepId, focusTarget?: WizardFocusTarget) => void;
}

/** 第 5 步：呈现配置摘要、真实主键样本统计、阻断校验与送审前补充项。 */
export function ConfirmStep({
  state,
  domainName,
  mainProfile,
  proposalLoading,
  validation,
  committing = false,
  onGoToStep,
}: ConfirmStepProps): ReactElement {
  const session = useAuthenticatedSession();
  const domain = session.domains.find((item) => item.id === state.domainId);
  const selectedProps = useMemo(
    () => state.properties.filter((prop) => prop.selected),
    [state.properties],
  );

  const pkProp = useMemo(
    () => selectedProps.find((prop) => prop.rowKey === state.primaryKeyRowKey) ?? null,
    [selectedProps, state.primaryKeyRowKey],
  );
  const titleProp = useMemo(
    () => selectedProps.find((prop) => prop.rowKey === state.titleRowKey) ?? null,
    [selectedProps, state.titleRowKey],
  );
  const plantProp = useMemo(
    () => selectedProps.find((prop) => prop.rowKey === state.plantRowKey) ?? null,
    [selectedProps, state.plantRowKey],
  );

  const pkSourceColumn = useMemo<SourceColumn | null>(() => {
    if (!pkProp?.columnBinding || !state.mainTableDetail) {
      return null;
    }
    const binding = pkProp.columnBinding;
    if (typeof binding.fieldId === 'number') {
      const byId = state.mainTableDetail.columns.find((col) => col.fieldId === binding.fieldId);
      if (byId) {
        return byId;
      }
    }
    return state.mainTableDetail.columns.find((col) => col.name === binding.name) ?? null;
  }, [pkProp?.columnBinding, state.mainTableDetail]);

  const mainKeySample = useMemo(
    () => formatMainKeySampleStatus(pkSourceColumn, mainProfile),
    [mainProfile, pkSourceColumn],
  );

  const effectiveGrain = useMemo(() => resolveEffectiveGrain(state), [state]);
  const rowEstimate = formatWizardRowEstimate(state.mainTableDetail?.table.estimatedRows);
  const hasSnapshot = Boolean(state.mainTableDetail?.table.snapshotId?.trim());

  const pkLabel = pkProp?.name.trim() || pkProp?.columnBinding?.name || '未指定';
  const titleLabel = titleProp?.name.trim() || titleProp?.columnBinding?.name || '未指定';
  const plantLabel = plantProp?.name.trim() || plantProp?.columnBinding?.name || '';

  const missingBeforeReview = useMemo<readonly MissingBeforeReviewItem[]>(() => {
    const items: MissingBeforeReviewItem[] = [];
    if (!state.name.trim()) {
      items.push({ key: 'name', label: '对象名称', step: 'naming' });
    }
    if (!state.apiName.trim() && !validateObjectApiNameFormat(state.apiName)) {
      items.push({ key: 'apiName', label: '对象 API 名', step: 'naming' });
    }
    if (!state.titleRowKey) {
      items.push({ key: 'title', label: '标题属性', step: 'properties' });
    }
    if (!state.dataScope) {
      items.push({ key: 'dataScope', label: '数据范围', step: 'scope' });
    } else if (state.dataScope === 'plant' && !state.plantRowKey) {
      items.push({ key: 'plantProperty', label: '范围属性', step: 'scope' });
    }
    if (!state.systemOfRecord.trim()) {
      items.push({ key: 'systemOfRecord', label: '权威来源', step: 'naming' });
    }
    return items;
  }, [
    state.apiName,
    state.dataScope,
    state.name,
    state.plantRowKey,
    state.systemOfRecord,
    state.titleRowKey,
  ]);

  const hasCheckItems = Boolean(pkProp) || validation.blockingItems.length > 0;

  return (
    <div className={styles.stepContent} data-testid="mapping-step-confirm">
      <div className={styles.summaryCard}>
        <VisualMark icon={state.icon} colorHue={state.colorHue} domain={domain} size={36} />
        <div className={styles.summaryText}>
          <strong className={styles.summaryName}>
            {state.name.trim() || '未命名对象类型'}
          </strong>
          <code className={styles.summaryApi}>
            {state.apiName.trim() || '未填写 API 名'}
          </code>
        </div>
        <span className={styles.chip}>草稿</span>
      </div>

      <dl className={styles.facts}>
        <dt>数据来源</dt>
        <dd>
          {state.mainTableBinding ? (
            <>
              <code className={styles.factCode}>
                {state.mainTableBinding.namespace}.{state.mainTableBinding.name}
              </code>
              {rowEstimate && <span className={styles.factMuted}>{rowEstimate}</span>}
              {state.extensions.length > 0 && (
                <span className={styles.factMuted}>扩展表 {state.extensions.length} 张</span>
              )}
            </>
          ) : (
            <span className={styles.textWarn}>未选择</span>
          )}
        </dd>

        <dt>属性</dt>
        <dd>
          {selectedProps.length} 个 · 主键 {pkLabel} · 标题 {titleLabel}
        </dd>

        <dt>分组</dt>
        <dd>{domainName}</dd>

        {state.dataScope !== '' && (
          <>
            <dt>数据范围</dt>
            <dd>
              {state.dataScope === 'domain'
                ? '组内共享'
                : plantLabel
                  ? `按「${plantLabel}」限制`
                  : '按授权范围'}
            </dd>
          </>
        )}

        {effectiveGrain && (
          <>
            <dt>业务粒度</dt>
            <dd>{effectiveGrain}</dd>
          </>
        )}

        {state.systemOfRecord.trim() && (
          <>
            <dt>权威来源</dt>
            <dd>{state.systemOfRecord.trim()}</dd>
          </>
        )}

        {state.aliases.length > 0 && (
          <>
            <dt>别名</dt>
            <dd>
              {state.aliases.map((alias) => (
                <span key={alias} className={styles.chip}>
                  {alias}
                </span>
              ))}
            </dd>
          </>
        )}

        {missingBeforeReview.length > 0 && (
          <>
            <dt>送审前补充</dt>
            <dd data-testid="mapping-reminders-summary" className={styles.reminderList}>
              {missingBeforeReview.map((item, idx) => (
                <span key={item.key}>
                  <button
                    type="button"
                    disabled={committing}
                    className={cx(styles.inlineLink, styles.reminderLink)}
                    data-testid={`mapping-reminder-${item.key}`}
                    onClick={() => onGoToStep(item.step, item.key)}
                  >
                    {item.label}
                  </button>
                  {idx < missingBeforeReview.length - 1 && <span aria-hidden="true">、</span>}
                </span>
              ))}
            </dd>
          </>
        )}
      </dl>

      {hasCheckItems && (
        <ul className={styles.checkList}>
          {pkProp && (
            <li
              className={cx(
                mainKeySample.tone === 'warn' && styles.checkItemWarn,
              )}
            >
              {mainKeySample.tone === 'ok' ? (
                <IconCheckCircle size={15} className={styles.iconOk} />
              ) : mainKeySample.tone === 'warn' ? (
                <IconAlertTriangle size={15} className={styles.iconWarn} />
              ) : (
                <IconAlertCircle size={15} className={styles.iconMuted} />
              )}
              <span>
                {proposalLoading && !mainProfile
                  ? '正在读取主键样本统计…'
                  : state.mainTableDetail && !hasSnapshot && !mainProfile
                    ? `主键「${pkLabel}」暂无样本快照`
                    : `主键「${pkLabel}」${mainKeySample.summary}`}
              </span>
            </li>
          )}

          {validation.blockingItems.map((item) => (
            <li key={`${item.step}:${item.message}`} className={styles.checkItemBad}>
              <IconAlertCircle size={15} className={styles.iconBad} />
              <span className={styles.checkItemText}>{item.message}</span>
              {item.step !== 'confirm' && (
                <button
                  type="button"
                  className={styles.inlineLink}
                  onClick={() => onGoToStep(item.step)}
                >
                  去修改
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
