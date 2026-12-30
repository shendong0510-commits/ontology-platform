// 单条冲突对照与选择单元：三栏核对原值、当前发布与本单/发布前值，支持文本与非文本手改及占名就地改名。
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import type { MergeBatch, MergeChoice, MergeConflict } from '../../../shared/api/merges';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { Input, Textarea } from '../../../shared/ui/Input';
import { StatusDot } from '../../../shared/ui/StatusDot';
import type { ConflictWriteState } from '../hooks/useMergeBatchFlow';
import {
  type ConflictSide,
  formatConcreteConflictValue,
  formatConflictPointerLabel,
  formatConflictSideValue,
  getConflictReasonMeta,
  hasConflictSide,
  inferManualEditorKind,
  parseManualEditorValue,
  serializeManualInputText,
} from '../model/mergeFormatters';
import { buildDomainNameMap } from '../model/reviewFormatters';
import styles from './MergeConflictCard.module.css';

export interface MergeConflictCardProps {
  conflict: MergeConflict;
  batchKind: MergeBatch['kind'];
  targetRelease: number;
  baseRelease: number;
  rollbackOf?: number;
  disabled: boolean;
  savedDecision?: MergeChoice;
  writeState?: ConflictWriteState;
  onSaveChoice: (conflict: MergeConflict, choice: MergeChoice) => void;
  onRetryChoice: (conflict: MergeConflict) => void;
  onClearConflictError: (conflictId: string) => void;
  onManualDirtyChange: (conflictId: string, dirty: boolean) => void;
}

function areSerializedValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** 渲染单个冲突字段的三方对比与操作行，绝不让旧回执覆盖用户正在键入的手改内容。 */
export function MergeConflictCard({
  conflict,
  batchKind,
  targetRelease,
  baseRelease,
  rollbackOf,
  disabled,
  savedDecision,
  writeState,
  onSaveChoice,
  onRetryChoice,
  onClearConflictError,
  onManualDirtyChange,
}: MergeConflictCardProps): ReactElement {
  const session = useAuthenticatedSession();
  const domainNameMap = useMemo(() => buildDomainNameMap(session.domains), [session.domains]);

  const isNameConflict = conflict.reason === 'name';
  const showReasonTag = conflict.reason !== 'changed';
  const fieldLabel = formatConflictPointerLabel(conflict);
  const reasonMeta = getConflictReasonMeta(conflict.reason);

  const editorMeta = useMemo(() => inferManualEditorKind(conflict), [conflict]);
  const [manualOpen, setManualOpen] = useState<boolean>(isNameConflict);
  const [rawText, setRawText] = useState<string>(() =>
    serializeManualInputText(editorMeta.seedValue, editorMeta.editorKind),
  );
  const [boolValue, setBoolValue] = useState<boolean | null>(() =>
    typeof editorMeta.seedValue === 'boolean' ? editorMeta.seedValue : null,
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const [expandedJsonSides, setExpandedJsonSides] = useState<Record<ConflictSide, boolean>>({
    base: false,
    current: false,
    draft: false,
  });

  const isSaving = writeState?.status === 'saving';
  const isConfirmingPrevious = isSaving && Boolean(writeState?.isConfirmingPrevious);
  const isUncertain = writeState?.status === 'uncertain';
  const hasServerError = writeState?.status === 'error' && Boolean(writeState.error);
  const isChoiceLocked = disabled || isSaving || isUncertain;

  const currentParsedManual = useMemo(
    () => parseManualEditorValue(editorMeta.editorKind, rawText, boolValue, conflict),
    [boolValue, conflict, editorMeta.editorKind, rawText],
  );

  // 计算手动修改表单是否存在尚未保存确认的本地改动，覆盖普通手动输入与占名改名，用于阻止提前完成合并
  const isManualDirty = useMemo(() => {
    if (!manualOpen) {
      return false;
    }
    if (savedDecision?.choice !== 'manual') {
      return (
        !isNameConflict ||
        rawText.trim() !==
          serializeManualInputText(editorMeta.seedValue, editorMeta.editorKind).trim()
      );
    }
    if (!currentParsedManual.ok) {
      return true;
    }
    return !areSerializedValuesEqual(currentParsedManual.value, savedDecision.value);
  }, [
    currentParsedManual,
    editorMeta.editorKind,
    editorMeta.seedValue,
    isNameConflict,
    manualOpen,
    rawText,
    savedDecision,
  ]);

  useEffect(() => {
    onManualDirtyChange(conflict.id, isManualDirty);
    return () => {
      onManualDirtyChange(conflict.id, false);
    };
  }, [conflict.id, isManualDirty, onManualDirtyChange]);

  // 仅当本次新落库的保存值与当前编辑框内容完全一致时才自动收起；若用户已续编新值则保留编辑器与新输入
  const lastHandledSavedSeqRef = useRef<number>(0);
  useEffect(() => {
    if (
      writeState?.status !== 'saved' ||
      typeof writeState.savedSeq !== 'number' ||
      writeState.savedSeq === lastHandledSavedSeqRef.current
    ) {
      return;
    }
    lastHandledSavedSeqRef.current = writeState.savedSeq;
    if (
      !isNameConflict &&
      manualOpen &&
      writeState.savedChoice?.choice === 'manual' &&
      currentParsedManual.ok &&
      areSerializedValuesEqual(currentParsedManual.value, writeState.savedChoice.value)
    ) {
      setManualOpen(false);
      setLocalError(null);
    }
  }, [currentParsedManual, isNameConflict, manualOpen, writeState]);

  const baseTitle =
    batchKind === 'rollback'
      ? typeof rollbackOf === 'number' && rollbackOf >= 1
        ? `原发布（发布 ${rollbackOf}）`
        : '原发布'
      : baseRelease >= 1
        ? `原值（发布 ${baseRelease}）`
        : '原值';
  const currentTitle =
    batchKind === 'rollback'
      ? `当前发布（发布 ${targetRelease}）`
      : `发布 ${targetRelease}`;
  const draftTitle = batchKind === 'rollback' ? '发布前值' : '本单草稿';
  const currentActionLabel =
    batchKind === 'rollback' ? '用当前发布' : `用发布 ${targetRelease}`;
  const draftActionLabel = batchKind === 'rollback' ? '用发布前值' : '用本单草稿';

  const baseFormatted = useMemo(
    () => formatConflictSideValue(conflict, 'base', batchKind, domainNameMap),
    [batchKind, conflict, domainNameMap],
  );
  const currentFormatted = useMemo(
    () => formatConflictSideValue(conflict, 'current', batchKind, domainNameMap),
    [batchKind, conflict, domainNameMap],
  );
  const draftFormatted = useMemo(
    () => formatConflictSideValue(conflict, 'draft', batchKind, domainNameMap),
    [batchKind, conflict, domainNameMap],
  );

  const savedManualFormatted = useMemo(() => {
    if (savedDecision?.choice !== 'manual') {
      return null;
    }
    return formatConcreteConflictValue(savedDecision.value, conflict.pointer, domainNameMap);
  }, [conflict.pointer, domainNameMap, savedDecision]);

  function openManualWithSeed(seed: unknown): void {
    const usableSeed = seed === null ? '' : seed;
    setRawText(serializeManualInputText(usableSeed, editorMeta.editorKind));
    setBoolValue(typeof usableSeed === 'boolean' ? usableSeed : null);
    setLocalError(null);
    setManualOpen(true);
  }

  function handleSaveManual(): void {
    if (isChoiceLocked) {
      return;
    }
    if (!currentParsedManual.ok) {
      setLocalError(currentParsedManual.error);
      return;
    }
    setLocalError(null);
    onSaveChoice(conflict, {
      pointer: conflict.pointer,
      choice: 'manual',
      value: currentParsedManual.value,
    });
  }

  function handlePickSide(side: 'current' | 'draft'): void {
    if (isChoiceLocked) {
      return;
    }
    if (!manualOpen && !hasServerError && savedDecision?.choice === side) {
      return;
    }
    setManualOpen(false);
    setLocalError(null);
    onSaveChoice(conflict, {
      pointer: conflict.pointer,
      choice: side,
    });
  }

  const isConfirmedSaved =
    Boolean(savedDecision) && !isSaving && !isUncertain && !hasServerError && !isManualDirty;

  let statusNode: ReactElement;
  if (isSaving) {
    statusNode = (
      <StatusDot tone="info" label={isConfirmingPrevious ? '正在确认上次保存…' : '正在保存…'} />
    );
  } else if (isUncertain) {
    statusNode = <StatusDot tone="warn" label="上次保存结果待确认" />;
  } else if (hasServerError) {
    statusNode = <StatusDot tone="bad" label="保存失败" />;
  } else if (isManualDirty) {
    statusNode = <StatusDot tone="warn" label="未保存" />;
  } else if (savedDecision) {
    const label =
      savedDecision.choice === 'current'
        ? batchKind === 'rollback'
          ? '已选当前发布'
          : `已选发布 ${targetRelease}`
        : savedDecision.choice === 'draft'
          ? batchKind === 'rollback'
            ? '已选发布前值'
            : '已选本单草稿'
          : '已保存';
    statusNode = <StatusDot tone="ok" label={label} />;
  } else {
    statusNode = <StatusDot tone="idle" label="待选择" />;
  }

  const isCurrentSelected =
    isConfirmedSaved && !manualOpen && savedDecision?.choice === 'current';
  const isDraftSelected =
    isConfirmedSaved && !manualOpen && savedDecision?.choice === 'draft';
  const isManualSelected =
    manualOpen || (isConfirmedSaved && savedDecision?.choice === 'manual');

  const sides: Array<{
    side: ConflictSide;
    title: string;
    formatted: ReturnType<typeof formatConflictSideValue>;
    isChosen: boolean;
  }> = [
    { side: 'base', title: baseTitle, formatted: baseFormatted, isChosen: false },
    {
      side: 'current',
      title: currentTitle,
      formatted: currentFormatted,
      isChosen: isCurrentSelected,
    },
    {
      side: 'draft',
      title: draftTitle,
      formatted: draftFormatted,
      isChosen: isDraftSelected,
    },
  ];

  const inlineFieldError =
    localError ??
    (hasServerError
      ? (writeState?.error?.fieldReason ?? writeState?.error?.message ?? null)
      : null);

  return (
    <div
      className={styles.card}
      data-testid="merge-conflict-card"
      data-conflict-id={conflict.id}
      data-conflict-reason={conflict.reason}
      data-conflict-resolved={isConfirmedSaved ? 'true' : 'false'}
    >
      <div className={styles.header}>
        <div className={styles.headerMain}>
          <span className={styles.fieldLabel}>{fieldLabel}</span>
          {showReasonTag && (
            <span
              className={cx(
                styles.reasonTag,
                reasonMeta.tone === 'bad' && styles.reasonBad,
                reasonMeta.tone === 'warn' && styles.reasonWarn,
              )}
            >
              {reasonMeta.label}
            </span>
          )}
        </div>
        <div className={styles.headerStatus} data-testid="merge-conflict-status">
          {statusNode}
        </div>
      </div>

      <div className={styles.compareGrid}>
        {sides.map(({ side, title, formatted, isChosen }) => {
          const isSpecialMuted =
            formatted.kind === 'missing' ||
            formatted.kind === 'null' ||
            formatted.kind === 'empty_string' ||
            formatted.kind === 'empty_list';
          const isDeleted = formatted.kind === 'deleted';
          const isJsonExpanded = expandedJsonSides[side];

          return (
            <div
              key={side}
              className={cx(styles.sideCol, isChosen && styles.sideColChosen)}
              data-conflict-side={side}
            >
              <div className={styles.sideHeading}>{title}</div>
              <div
                className={cx(
                  styles.sideValue,
                  isSpecialMuted && styles.valueMuted,
                  isDeleted && styles.valueDeleted,
                  (formatted.kind === 'number' || formatted.kind === 'boolean') && styles.mono,
                )}
              >
                {formatted.text}
              </div>
              {formatted.rawJson && formatted.kind === 'complex' && (
                <div className={styles.jsonToggleWrap}>
                  <button
                    type="button"
                    className={styles.jsonToggleButton}
                    aria-expanded={isJsonExpanded}
                    onClick={() =>
                      setExpandedJsonSides((prev) => ({
                        ...prev,
                        [side]: !prev[side],
                      }))
                    }
                  >
                    {isJsonExpanded ? '收起结构值' : '查看结构值'}
                  </button>
                  {isJsonExpanded && <pre className={styles.jsonPre}>{formatted.rawJson}</pre>}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {!isNameConflict && (
        <div className={styles.actionRow}>
          <Button
            size="sm"
            kind="secondary"
            className={isCurrentSelected ? styles.choiceButtonSelected : undefined}
            disabled={isChoiceLocked}
            aria-pressed={isCurrentSelected}
            data-testid="merge-pick-current"
            onClick={() => handlePickSide('current')}
          >
            {currentActionLabel}
          </Button>
          <Button
            size="sm"
            kind="secondary"
            className={isDraftSelected ? styles.choiceButtonSelected : undefined}
            disabled={isChoiceLocked}
            aria-pressed={isDraftSelected}
            data-testid="merge-pick-draft"
            onClick={() => handlePickSide('draft')}
          >
            {draftActionLabel}
          </Button>
          <Button
            size="sm"
            kind="secondary"
            className={isManualSelected ? styles.choiceButtonSelected : undefined}
            disabled={isChoiceLocked}
            aria-pressed={isManualSelected}
            data-testid="merge-pick-manual"
            onClick={() => {
              if (manualOpen) {
                return;
              }
              const seed =
                savedDecision?.choice === 'manual'
                  ? savedDecision.value
                  : editorMeta.seedValue;
              openManualWithSeed(seed);
            }}
          >
            手动修改
          </Button>

          {!manualOpen && (isUncertain || isConfirmingPrevious) && (
            <Button
              size="sm"
              kind="primary"
              loading={isConfirmingPrevious}
              disabled={disabled}
              data-testid="merge-retry-conflict"
              onClick={() => onRetryChoice(conflict)}
            >
              {isConfirmingPrevious ? '正在确认…' : '确认上次保存'}
            </Button>
          )}

          {isConfirmedSaved && savedManualFormatted && !manualOpen && (
            <span className={styles.savedManualPreview} data-testid="merge-saved-manual-value">
              结果：{savedManualFormatted.text}
            </span>
          )}
        </div>
      )}

      {manualOpen && (
        <div className={styles.manualEditor} data-testid="merge-manual-editor">
          {editorMeta.editorKind === 'boolean' ? (
            <div className={styles.boolRow} role="radiogroup" aria-label={`${fieldLabel} 手动修改值`}>
              <Button
                size="sm"
                kind="secondary"
                className={boolValue === true ? styles.choiceButtonSelected : undefined}
                disabled={disabled}
                aria-pressed={boolValue === true}
                onClick={() => {
                  setBoolValue(true);
                  setLocalError(null);
                }}
              >
                是
              </Button>
              <Button
                size="sm"
                kind="secondary"
                className={boolValue === false ? styles.choiceButtonSelected : undefined}
                disabled={disabled}
                aria-pressed={boolValue === false}
                onClick={() => {
                  setBoolValue(false);
                  setLocalError(null);
                }}
              >
                否
              </Button>
            </div>
          ) : editorMeta.editorKind === 'json' ? (
            <div className={styles.jsonEditorBlock}>
              <div className={styles.seedBar}>
                {hasConflictSide(conflict, 'current') && conflict.current !== null && (
                  <button
                    type="button"
                    className={styles.seedButton}
                    disabled={disabled}
                    onClick={() => openManualWithSeed(conflict.current)}
                  >
                    带入{currentTitle}
                  </button>
                )}
                {hasConflictSide(conflict, 'draft') && conflict.draft !== null && (
                  <button
                    type="button"
                    className={styles.seedButton}
                    disabled={disabled}
                    onClick={() => openManualWithSeed(conflict.draft)}
                  >
                    带入{draftTitle}
                  </button>
                )}
                {hasConflictSide(conflict, 'base') && conflict.base !== null && (
                  <button
                    type="button"
                    className={styles.seedButton}
                    disabled={disabled}
                    onClick={() => openManualWithSeed(conflict.base)}
                  >
                    带入原值
                  </button>
                )}
              </div>
              <Textarea
                name={`merge-manual-${conflict.id}`}
                label="结构值（JSON）"
                rows={5}
                monospace
                disabled={disabled}
                value={rawText}
                error={inlineFieldError ?? undefined}
                onChange={(event) => {
                  setRawText(event.target.value);
                  setLocalError(null);
                }}
              />
            </div>
          ) : editorMeta.editorKind === 'string_list' ? (
            <Textarea
              name={`merge-manual-${conflict.id}`}
              label={`${fieldLabel}（每行一项）`}
              rows={3}
              disabled={disabled}
              value={rawText}
              error={inlineFieldError ?? undefined}
              onChange={(event) => {
                setRawText(event.target.value);
                setLocalError(null);
              }}
            />
          ) : editorMeta.editorKind === 'multiline' ? (
            <Textarea
              name={`merge-manual-${conflict.id}`}
              label={fieldLabel}
              rows={3}
              disabled={disabled}
              value={rawText}
              error={inlineFieldError ?? undefined}
              onChange={(event) => {
                setRawText(event.target.value);
                setLocalError(null);
              }}
            />
          ) : (
            <Input
              name={`merge-manual-${conflict.id}`}
              label={isNameConflict ? '新名称' : fieldLabel}
              inputMode={editorMeta.editorKind === 'number' ? 'decimal' : undefined}
              disabled={disabled}
              value={rawText}
              error={inlineFieldError ?? undefined}
              onChange={(event) => {
                setRawText(event.target.value);
                setLocalError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (!isChoiceLocked) {
                    handleSaveManual();
                  }
                }
              }}
            />
          )}

          {editorMeta.editorKind === 'boolean' && inlineFieldError && (
            <div role="alert" className={styles.inlineErrorText}>
              {inlineFieldError}
            </div>
          )}

          <div className={styles.manualActions}>
            {(isUncertain || isConfirmingPrevious) && (
              <Button
                size="sm"
                kind="primary"
                loading={isConfirmingPrevious}
                disabled={disabled}
                data-testid="merge-retry-conflict"
                onClick={() => onRetryChoice(conflict)}
              >
                {isConfirmingPrevious ? '正在确认…' : '确认上次保存'}
              </Button>
            )}
            <Button
              size="sm"
              kind={
                isUncertain || isConfirmingPrevious || (isNameConflict && isConfirmedSaved)
                  ? 'secondary'
                  : 'primary'
              }
              loading={isSaving && !isConfirmingPrevious}
              disabled={disabled || isUncertain || isConfirmingPrevious}
              data-testid="merge-save-manual"
              onClick={handleSaveManual}
            >
              {isSaving && !isConfirmingPrevious
                ? '保存中…'
                : isNameConflict
                  ? '保存改名'
                  : '保存修改'}
            </Button>
            {!isNameConflict && (
              <Button
                size="sm"
                kind="ghost"
                disabled={isSaving || isUncertain}
                onClick={() => {
                  if (isSaving || isUncertain) {
                    return;
                  }
                  setManualOpen(false);
                  setLocalError(null);
                  if (hasServerError && writeState?.pendingChoice?.choice === 'manual') {
                    onClearConflictError(conflict.id);
                  }
                }}
              >
                取消
              </Button>
            )}
          </div>
        </div>
      )}

      {hasServerError && writeState?.error && !manualOpen && (
        <ErrorNotice
          message={writeState.error.message}
          requestId={writeState.error.requestId ?? undefined}
        />
      )}
    </div>
  );
}
