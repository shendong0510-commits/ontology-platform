// 低频设置中的编号末段维护区：局部暂存编辑并显式整项应用或移除，绝不半项发出或静默清掉已有声明。
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../../shared/ui/Button';
import { Input } from '../../../shared/ui/Input';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import type { AnchoredFinding, EditableObjectDraft } from '../model/draftModel';
import {
  areScopedIdentifiersEqual,
  createScopedPropertyDisplayIndex,
  type EditableScopedIdentifier,
  getScopedBusinessDatePropertyEligibility,
  getScopedCodePropertyEligibility,
  getScopedPlantDependencyStatus,
  isPropertyEffectivelyFilterable,
  validateScopedIdentifierCandidate,
} from '../model/scopedIdentifier';
import styles from './ObjectDraftEditor.module.css';

export interface ScopedIdentifierSectionProps {
  readonly draft: EditableObjectDraft;
  readonly disabled: boolean;
  readonly editing: boolean;
  readonly onEditingChange: (editing: boolean) => void;
  readonly findings: readonly AnchoredFinding[];
  readonly onApply: (next: EditableScopedIdentifier) => void;
  readonly onRemove: () => void;
  readonly onJumpToScope?: () => void;
}

function serializeScopedSignature(value: EditableScopedIdentifier | undefined): string {
  if (!value) {
    return '';
  }
  return JSON.stringify([value.code, value.businessDate, value.separator]);
}

/** 按需维护按授权范围和业务日识别编号末段：无声明时不展示额外提示或限制，编辑中凑齐后显式应用。 */
export function ScopedIdentifierSection({
  draft,
  disabled,
  editing,
  onEditingChange,
  findings,
  onApply,
  onRemove,
  onJumpToScope,
}: ScopedIdentifierSectionProps): ReactElement {
  const committed = draft.scopedIdentifier;
  const committedSig = serializeScopedSignature(committed);

  const [stagedCode, setStagedCode] = useState(committed?.code ?? '');
  const [stagedDate, setStagedDate] = useState(committed?.businessDate ?? '');
  const [stagedSeparator, setStagedSeparator] = useState(committed?.separator ?? '');

  const prevCommittedSigRef = useRef(committedSig);
  const prevEditingRef = useRef(editing);

  // 外部更新已提交声明（如冲突采用最新版本）时同步本地暂存，避免残留旧值
  useEffect(() => {
    if (prevCommittedSigRef.current !== committedSig) {
      prevCommittedSigRef.current = committedSig;
      setStagedCode(committed?.code ?? '');
      setStagedDate(committed?.businessDate ?? '');
      setStagedSeparator(committed?.separator ?? '');
    }
  }, [committed, committedSig]);

  // 进入编辑态时从当前已提交声明初始化，未提交的旧暂存不跨次残留
  useEffect(() => {
    if (!prevEditingRef.current && editing) {
      setStagedCode(committed?.code ?? '');
      setStagedDate(committed?.businessDate ?? '');
      setStagedSeparator(committed?.separator ?? '');
    }
    prevEditingRef.current = editing;
  }, [editing, committed]);

  const plantDep = useMemo(() => getScopedPlantDependencyStatus(draft), [draft]);

  const committedValidation = useMemo(
    () => (committed ? validateScopedIdentifierCandidate(draft, committed) : null),
    [draft, committed],
  );

  const stagedCandidate = useMemo(
    () => ({
      code: stagedCode,
      businessDate: stagedDate,
      separator: stagedSeparator,
    }),
    [stagedCode, stagedDate, stagedSeparator],
  );

  const stagedValidation = useMemo(
    () => validateScopedIdentifierCandidate(draft, stagedCandidate),
    [draft, stagedCandidate],
  );

  const hasUnsavedCodeCandidate = useMemo(
    () =>
      draft.properties.some(
        (prop) =>
          !prop.stableId?.trim() &&
          prop.status !== 'deprecated' &&
          !prop.sensitive &&
          prop.baseType === 'string' &&
          prop.role === 'code',
      ),
    [draft.properties],
  );

  const propertyDisplayIndex = useMemo(
    () => createScopedPropertyDisplayIndex(draft.properties),
    [draft.properties],
  );

  const hasUnsavedDateCandidate = useMemo(
    () =>
      draft.properties.some(
        (prop) =>
          !prop.stableId?.trim() &&
          prop.status !== 'deprecated' &&
          !prop.sensitive &&
          prop.baseType === 'date' &&
          isPropertyEffectivelyFilterable(prop),
      ),
    [draft.properties],
  );

  const { codeOptions, eligibleCodeCount } = useMemo(() => {
    const items: SelectOption<string>[] = [];
    const includedIds = new Set<string>();
    for (const prop of draft.properties) {
      const stableId = prop.stableId?.trim();
      if (!stableId) {
        continue;
      }
      if (!getScopedCodePropertyEligibility(prop, plantDep.plantStableId).eligible) {
        continue;
      }
      includedIds.add(stableId);
      items.push({
        value: stableId,
        label: propertyDisplayIndex.get(stableId),
      });
    }
    const eligibleCount = items.length;
    if (stagedCode && !includedIds.has(stagedCode)) {
      items.unshift({
        value: stagedCode,
        label: propertyDisplayIndex.get(stagedCode, {
          missingLabel: '已移除属性',
        }),
      });
    }
    return { codeOptions: items, eligibleCodeCount: eligibleCount };
  }, [draft.properties, propertyDisplayIndex, plantDep.plantStableId, stagedCode]);

  const { dateOptions, eligibleDateCount } = useMemo(() => {
    const items: SelectOption<string>[] = [];
    const includedIds = new Set<string>();
    for (const prop of draft.properties) {
      const stableId = prop.stableId?.trim();
      if (!stableId) {
        continue;
      }
      if (
        !getScopedBusinessDatePropertyEligibility(
          prop,
          plantDep.plantStableId,
          stagedCode || null,
        ).eligible
      ) {
        continue;
      }
      includedIds.add(stableId);
      items.push({
        value: stableId,
        label: propertyDisplayIndex.get(stableId),
      });
    }
    const eligibleCount = items.length;
    if (stagedDate && !includedIds.has(stagedDate)) {
      items.unshift({
        value: stagedDate,
        label: propertyDisplayIndex.get(stagedDate, {
          missingLabel: '已移除属性',
        }),
      });
    }
    return { dateOptions: items, eligibleDateCount: eligibleCount };
  }, [draft.properties, propertyDisplayIndex, plantDep.plantStableId, stagedCode, stagedDate]);

  const rootFinding = findings.find(
    (item) => item.target.kind === 'object' && item.target.field === 'scopedIdentifier',
  );
  const codeFinding = findings.find(
    (item) => item.target.kind === 'object' && item.target.field === 'scopedIdentifier/code',
  );
  const dateFinding = findings.find(
    (item) =>
      item.target.kind === 'object' && item.target.field === 'scopedIdentifier/businessDate',
  );
  const separatorFinding = findings.find(
    (item) => item.target.kind === 'object' && item.target.field === 'scopedIdentifier/separator',
  );

  const visibleCodeError =
    (stagedCode ? stagedValidation.codeError : null) ?? codeFinding?.reason ?? undefined;
  const visibleDateError =
    (stagedDate ? stagedValidation.businessDateError : null) ?? dateFinding?.reason ?? undefined;
  const visibleSeparatorError =
    (stagedSeparator.length > 0 ? stagedValidation.separatorError : null) ??
    separatorFinding?.reason ??
    undefined;

  const plantDisplayName = plantDep.plantProperty
    ? plantDep.plantProperty.stableId
      ? propertyDisplayIndex.get(plantDep.plantProperty.stableId)
      : plantDep.plantProperty.name.trim() || '未命名属性'
    : null;

  const isChangedFromCommitted = !committed || !areScopedIdentifiersEqual(committed, stagedCandidate);
  const canApply = !disabled && stagedValidation.valid && isChangedFromCommitted;

  function handleStartEdit(): void {
    if (disabled) {
      return;
    }
    setStagedCode(committed?.code ?? '');
    setStagedDate(committed?.businessDate ?? '');
    setStagedSeparator(committed?.separator ?? '');
    onEditingChange(true);
  }

  function handleCancelEdit(): void {
    setStagedCode(committed?.code ?? '');
    setStagedDate(committed?.businessDate ?? '');
    setStagedSeparator(committed?.separator ?? '');
    onEditingChange(false);
  }

  function handleApply(): void {
    if (!canApply) {
      return;
    }
    onApply({
      code: stagedCode,
      businessDate: stagedDate,
      separator: stagedSeparator,
    });
    onEditingChange(false);
  }

  function handleRemove(): void {
    if (disabled || !committed) {
      return;
    }
    setStagedCode('');
    setStagedDate('');
    setStagedSeparator('');
    onEditingChange(false);
    onRemove();
  }

  const readonlyIssues = useMemo(() => {
    const messages: string[] = [];
    const seen = new Set<string>();
    const push = (text: string | null | undefined): void => {
      const normalized = text?.trim();
      if (!normalized || seen.has(normalized)) {
        return;
      }
      seen.add(normalized);
      messages.push(normalized);
    };
    for (const err of committedValidation?.allErrors ?? []) {
      push(err);
    }
    for (const finding of findings) {
      push(finding.reason);
    }
    return messages;
  }, [committedValidation, findings]);

  return (
    <div
      className={styles.lookupSection}
      data-field="scopedIdentifier"
      data-testid="object-scoped-identifier"
    >
      <div className={styles.lookupHeader}>
        <span className={styles.lookupTitle}>编号末段</span>
        {!disabled && !editing && (
          <div className={styles.scopedActions}>
            <Button
              size="sm"
              kind="secondary"
              data-testid={committed ? 'scoped-identifier-edit' : 'scoped-identifier-configure'}
              onClick={handleStartEdit}
            >
              {committed ? '编辑' : '设置'}
            </Button>
            {committed && (
              <Button
                size="sm"
                kind="ghost"
                data-testid="scoped-identifier-remove"
                onClick={handleRemove}
              >
                移除
              </Button>
            )}
          </div>
        )}
      </div>

      {!editing && committed && (
        <div className={styles.scopedSummary} data-testid="scoped-identifier-summary">
          <div className={styles.scopedFactList}>
            {draft.dataScope === 'plant' && plantDisplayName && (
              <span>范围属性：{plantDisplayName}</span>
            )}
            <span>
              编号属性：
              {propertyDisplayIndex.get(committed.code, {
                missingLabel: '已移除属性',
              })}
            </span>
            <span>
              业务日属性：
              {propertyDisplayIndex.get(committed.businessDate, {
                missingLabel: '已移除属性',
              })}
            </span>
            <span>
              分隔符：<code className={styles.scopedSepCode}>{committed.separator}</code>
            </span>
          </div>
          {readonlyIssues.length > 0 && (
            <div className={styles.scopedIssue} role="alert">
              <span>{readonlyIssues.join('；')}</span>
              {!disabled &&
                onJumpToScope &&
                (committedValidation?.dataScopeError || committedValidation?.plantPropertyError) && (
                  <Button size="sm" kind="ghost" onClick={onJumpToScope}>
                    去设置范围
                  </Button>
                )}
            </div>
          )}
        </div>
      )}

      {!editing && !committed && readonlyIssues.length > 0 && (
        <div className={styles.lookupFinding} role="alert">
          {readonlyIssues.join('；')}
        </div>
      )}

      {editing && (
        <div className={styles.scopedForm} data-testid="scoped-identifier-form">
          {plantDep.dataScopeError || plantDep.plantPropertyError ? (
            <div className={styles.scopedIssue} role="alert">
              <span>{plantDep.dataScopeError ?? plantDep.plantPropertyError}</span>
              {!disabled && onJumpToScope && (
                <Button size="sm" kind="ghost" onClick={onJumpToScope}>
                  去设置范围
                </Button>
              )}
            </div>
          ) : plantDisplayName ? (
            <div className={styles.scopedFact}>
              <span>范围属性：{plantDisplayName}</span>
            </div>
          ) : null}

          <div className={styles.scopedGrid}>
            <div data-field="scopedIdentifier/code" className={styles.fieldStack}>
              <Select
                size="sm"
                label="编号属性"
                placeholder="选择编号属性"
                disabled={disabled || codeOptions.length === 0}
                options={codeOptions}
                value={stagedCode || null}
                error={visibleCodeError}
                onValueChange={(nextValue) => setStagedCode(nextValue ?? '')}
              />
              {eligibleCodeCount === 0 && !visibleCodeError && (
                <span className={styles.lookupEmpty}>
                  {hasUnsavedCodeCandidate
                    ? '新增属性需先保存草稿后才可选'
                    : '暂无可选属性（须为文本且角色为编号）'}
                </span>
              )}
            </div>

            <div data-field="scopedIdentifier/businessDate" className={styles.fieldStack}>
              <Select
                size="sm"
                label="业务日属性"
                placeholder="选择业务日属性"
                disabled={disabled || dateOptions.length === 0}
                options={dateOptions}
                value={stagedDate || null}
                error={visibleDateError}
                onValueChange={(nextValue) => setStagedDate(nextValue ?? '')}
              />
              {eligibleDateCount === 0 && !visibleDateError && (
                <span className={styles.lookupEmpty}>
                  {hasUnsavedDateCandidate
                    ? '新增属性需先保存草稿后才可选'
                    : '暂无可选属性（须为可筛选的日期）'}
                </span>
              )}
            </div>

            <div data-field="scopedIdentifier/separator" className={styles.fieldStack}>
              <Input
                size="sm"
                name="scopedIdentifierSeparator"
                label="分隔符"
                monospace
                disabled={disabled}
                value={stagedSeparator}
                error={visibleSeparatorError}
                onChange={(event) => setStagedSeparator(event.target.value)}
              />
            </div>
          </div>

          {rootFinding && (
            <div className={styles.lookupFinding} role="alert">
              {rootFinding.reason}
            </div>
          )}

          <div className={styles.scopedFormActions}>
            <Button
              size="sm"
              kind="primary"
              disabled={!canApply}
              data-testid="scoped-identifier-apply"
              onClick={handleApply}
            >
              应用
            </Button>
            <Button
              size="sm"
              kind="secondary"
              data-testid="scoped-identifier-cancel"
              onClick={handleCancelEdit}
            >
              取消
            </Button>
            {committed && !disabled && (
              <Button
                size="sm"
                kind="ghost"
                data-testid="scoped-identifier-remove"
                onClick={handleRemove}
              >
                移除
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
