// 管理员表级设置弹窗：配置水位来源（不设置 / 控制表 / 专用时间列）、陈旧阈值分钟与可清空的表级源端时区。
import {
  type FormEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
  useVersionConflictToast,
} from '../api/accessApi';
import {
  type ChangeReceipt,
  type DataTableSettings,
  type DataWatermark,
  updateDataTableSettings,
} from '../api/dataStatus';
import type { DataTableDetailRecord } from '../api/dataTables';
import type { QueryKeyScope, RequestClient } from '../api/requests';
import { getIanaTimezoneSuggestions, isValidIanaTimezone } from '../timezone';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { Input } from '../ui/Input';
import { Select, type SelectOption } from '../ui/Select';
import { ControlTablePicker } from './ControlTablePicker';
import styles from './DataStatusShared.module.css';
import {
  hasEffectiveTimezoneForTimestampColumn,
  matchWatermarkColumnOption,
  resolveStaleAfterMinutes,
  resolveWatermarkColumns,
  type WatermarkColumnIdentity,
  type WatermarkColumnOption,
} from './statusModel';

type WatermarkKind = DataWatermark['kind'];

const INVALID_WATERMARK_COLUMN_VALUE = '__invalid_watermark_column__';

const WATERMARK_KIND_OPTIONS: readonly SelectOption<WatermarkKind>[] = [
  {
    value: 'none',
    label: '不设置水位',
    description: '不判定业务覆盖陈旧',
  },
  {
    value: 'control',
    label: '同连接控制表（推荐）',
    description: '按快照号读取覆盖时刻声明',
  },
  {
    value: 'column',
    label: '专用时间列',
    description: '取已验证快照该列最大值（仅用于全表进度）',
  },
];

export interface TableSettingsDialogProps {
  open: boolean;
  detailRecord: DataTableDetailRecord | null;
  requestClient: RequestClient;
  queryScope: QueryKeyScope;
  domainId: string | null;
  onOpenChange: (open: boolean) => void;
  onReloadLatest: () => Promise<DataTableDetailRecord | null>;
  onSaved: (receipt: ChangeReceipt) => Promise<void> | void;
}

/** 渲染管理员表级设置弹窗，复用 shared/timezone 校验并携带 If-Match 与幂等键提交 PATCH /tables/{id}。 */
export function TableSettingsDialog({
  open,
  detailRecord,
  requestClient,
  queryScope,
  domainId,
  onOpenChange,
  onReloadLatest,
  onSaved,
}: TableSettingsDialogProps): ReactElement {
  const tzDatalistId = useId();
  const idempotentKey = useIdempotentKey();
  const notifyConflict = useVersionConflictToast();
  const tzSuggestions = useMemo(() => getIanaTimezoneSuggestions(), []);

  const [watermarkKind, setWatermarkKind] = useState<WatermarkKind>('none');
  const [controlTableId, setControlTableId] = useState<string | null>(null);
  const [controlTableLabel, setControlTableLabel] = useState<string | null>(null);
  const [selectedColumnKey, setSelectedColumnKey] = useState<string | null>(null);
  const [staleAfterInput, setStaleAfterInput] = useState('30');
  const [sourceTimezoneInput, setSourceTimezoneInput] = useState('');

  const [controlError, setControlError] = useState<string | null>(null);
  const [columnError, setColumnError] = useState<string | null>(null);
  const [staleError, setStaleError] = useState<string | null>(null);
  const [timezoneError, setTimezoneError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reloading, setReloading] = useState(false);
  /** 锁定打开弹窗或显式重新载入时的表修订 ETag，防止后台刷新导致旧编辑静默覆盖新版本。 */
  const [baseEtag, setBaseEtag] = useState<string | null>(null);
  /** 记录打开或显式重载时的原专用水位列身份，用于辨识失效列或更名列，避免被同名新列静默替代。 */
  const [baseWatermarkColumn, setBaseWatermarkColumn] =
    useState<WatermarkColumnIdentity | null>(null);

  const hydratedKeyRef = useRef<string | null>(null);
  const detail = detailRecord?.data ?? null;
  const table = detail?.table ?? null;

  const hydrateFromRecord = useCallback(
    (record: DataTableDetailRecord): void => {
      const data = record.data;
      const wm = data.watermark;
      if (wm?.kind === 'control') {
        setWatermarkKind('control');
        setControlTableId(wm.table);
        setControlTableLabel(null);
        setSelectedColumnKey(null);
        setBaseWatermarkColumn(null);
      } else if (wm?.kind === 'column') {
        const currentColumns = resolveWatermarkColumns(data.columns);
        const matched = matchWatermarkColumnOption(currentColumns, wm.column);
        setWatermarkKind('column');
        setSelectedColumnKey(matched ? matched.key : INVALID_WATERMARK_COLUMN_VALUE);
        setBaseWatermarkColumn(wm.column);
        setControlTableId(null);
        setControlTableLabel(null);
      } else {
        setWatermarkKind('none');
        setControlTableId(null);
        setControlTableLabel(null);
        setSelectedColumnKey(null);
        setBaseWatermarkColumn(null);
      }
      setBaseEtag(record.etag);
      setStaleAfterInput(String(resolveStaleAfterMinutes(data)));
      setSourceTimezoneInput(data.sourceTimezone?.trim() ?? '');
      setControlError(null);
      setColumnError(null);
      setStaleError(null);
      setTimezoneError(null);
      setSubmitError(null);
      idempotentKey.resetKey();
    },
    [idempotentKey],
  );

  useEffect(() => {
    if (!open) {
      hydratedKeyRef.current = null;
      setBaseEtag(null);
      setBaseWatermarkColumn(null);
      setSelectedColumnKey(null);
      setSubmitting(false);
      setReloading(false);
      setSubmitError(null);
      idempotentKey.resetKey();
      return;
    }
    if (!detailRecord) {
      return;
    }
    // 仅在弹窗打开或切换目标表时初始化表单，避免后台刷新覆盖用户正在编辑的新输入
    const targetTableKey = detailRecord.data.table.id;
    if (hydratedKeyRef.current !== targetTableKey) {
      hydratedKeyRef.current = targetTableKey;
      hydrateFromRecord(detailRecord);
    }
  }, [detailRecord, hydrateFromRecord, idempotentKey, open]);

  const watermarkColumns = useMemo(
    () => (detail ? resolveWatermarkColumns(detail.columns) : []),
    [detail],
  );

  const matchedSavedColumn = useMemo<WatermarkColumnOption | null>(
    () =>
      baseWatermarkColumn
        ? matchWatermarkColumnOption(watermarkColumns, baseWatermarkColumn)
        : null,
    [baseWatermarkColumn, watermarkColumns],
  );

  const missingSavedColumn =
    baseWatermarkColumn && !matchedSavedColumn ? baseWatermarkColumn : null;

  const columnSelectOptions = useMemo<SelectOption<string>[]>(() => {
    const options: SelectOption<string>[] = watermarkColumns.map((col) => {
      const showFieldId = Boolean(
        col.fieldId !== null && missingSavedColumn && missingSavedColumn.name === col.name,
      );
      const descParts = [col.rawNativeType];
      if (showFieldId && col.fieldId !== null) {
        descParts.push(`新列 ID ${col.fieldId}`);
      }
      if (col.comment) {
        descParts.push(col.comment);
      }
      return {
        value: col.key,
        label: col.name,
        description: descParts.join(' · '),
      };
    });
    if (missingSavedColumn) {
      const hasSavedId =
        typeof missingSavedColumn.fieldId === 'number' &&
        Number.isFinite(missingSavedColumn.fieldId);
      options.unshift({
        value: INVALID_WATERMARK_COLUMN_VALUE,
        label: `${missingSavedColumn.name}（原列已失效）`,
        description: hasSavedId
          ? `原列 ID ${missingSavedColumn.fieldId} · ${missingSavedColumn.nativeType}，已不在当前有效时间列中，请重选`
          : `原列 ${missingSavedColumn.nativeType} 已不在当前有效时间列中，请重选`,
      });
    }
    return options;
  }, [missingSavedColumn, watermarkColumns]);

  const selectedColumnMeta = useMemo<WatermarkColumnOption | null>(() => {
    if (!selectedColumnKey || selectedColumnKey === INVALID_WATERMARK_COLUMN_VALUE) {
      return null;
    }
    return watermarkColumns.find((col) => col.key === selectedColumnKey) ?? null;
  }, [selectedColumnKey, watermarkColumns]);

  const isSelectedColumnInvalid =
    watermarkKind === 'column' &&
    (selectedColumnKey === INVALID_WATERMARK_COLUMN_VALUE ||
      (Boolean(selectedColumnKey) && !selectedColumnMeta));

  const renamedSavedColumnNotice =
    watermarkKind === 'column' &&
    baseWatermarkColumn &&
    matchedSavedColumn &&
    selectedColumnKey === matchedSavedColumn.key &&
    matchedSavedColumn.name !== baseWatermarkColumn.name
      ? `原水位列“${baseWatermarkColumn.name}”已更名为“${matchedSavedColumn.name}”，保存后将更新列名。`
      : null;

  const needsTimezoneForSelectedColumn = Boolean(
    watermarkKind === 'column' &&
      selectedColumnMeta?.nativeType === 'timestamp' &&
      !hasEffectiveTimezoneForTimestampColumn(sourceTimezoneInput, detail?.connectionTimezone),
  );

  async function handleReload(): Promise<void> {
    setReloading(true);
    try {
      const fresh = await onReloadLatest();
      if (fresh) {
        hydratedKeyRef.current = fresh.data.table.id;
        hydrateFromRecord(fresh);
      }
    } catch (error: unknown) {
      if (!shouldIgnoreReadError(error)) {
        setSubmitError(toUiError(error, '重新载入表设置失败，请稍后重试。'));
      }
    } finally {
      setReloading(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!detailRecord || !detail || !table || submitting) {
      return;
    }

    setControlError(null);
    setColumnError(null);
    setStaleError(null);
    setTimezoneError(null);
    setSubmitError(null);

    let hasError = false;

    const trimmedTz = sourceTimezoneInput.trim();
    if (trimmedTz && !isValidIanaTimezone(trimmedTz)) {
      setTimezoneError('请输入合法的 IANA 时区名称（例如 Asia/Shanghai 或 UTC），不要使用固定偏移量。');
      hasError = true;
    }

    const parsedMinutes = Number(staleAfterInput.trim());
    if (
      !staleAfterInput.trim() ||
      !Number.isFinite(parsedMinutes) ||
      !Number.isInteger(parsedMinutes) ||
      parsedMinutes < 1
    ) {
      setStaleError('陈旧阈值须为不少于 1 的整数分钟。');
      hasError = true;
    }

    let watermark: DataWatermark = { kind: 'none' };
    if (watermarkKind === 'control') {
      const targetTable = controlTableId?.trim() ?? '';
      if (!targetTable) {
        setControlError('请从同连接下选择一张控制表。');
        hasError = true;
      } else if (targetTable === table.id) {
        setControlError('不能选择当前表自身作为控制表，请选择同连接下的另一张表。');
        hasError = true;
      } else {
        watermark = { kind: 'control', table: targetTable };
      }
    } else if (watermarkKind === 'column') {
      if (isSelectedColumnInvalid) {
        setColumnError('原专用水位列已失效，请重新选择有效时间列，或改用其他水位来源。');
        hasError = true;
      } else if (!selectedColumnMeta) {
        setColumnError('请选择一个受支持的 timestamp 或 timestamptz 列作为专用水位列。');
        hasError = true;
      } else {
        if (
          selectedColumnMeta.nativeType === 'timestamp' &&
          !hasEffectiveTimezoneForTimestampColumn(trimmedTz, detail.connectionTimezone)
        ) {
          setTimezoneError(
            '所选专用水位列是不带时区的 timestamp，请在此填写表级源端时区，或先在连接配置中声明源端时区。',
          );
          hasError = true;
        }
        watermark = {
          kind: 'column',
          column: {
            ...(selectedColumnMeta.fieldId !== null
              ? { fieldId: selectedColumnMeta.fieldId }
              : {}),
            name: selectedColumnMeta.name,
            nativeType: selectedColumnMeta.nativeType,
          },
        };
      }
    }

    if (hasError) {
      return;
    }

    const payload: DataTableSettings = {
      sourceTimezone: trimmedTz ? trimmedTz : null,
      staleAfterMinutes: parsedMinutes,
      watermark,
    };

    const submitEtag = baseEtag ?? detailRecord.etag;
    const key = idempotentKey.resolveKey(
      JSON.stringify({
        op: 'data-table:update-settings',
        id: table.id,
        etag: submitEtag,
        payload,
      }),
    );

    setSubmitting(true);
    try {
      const receipt = await updateDataTableSettings(requestClient, table.id, payload, {
        etag: submitEtag,
        idempotencyKey: key,
      });
      idempotentKey.resetKey();
      await onSaved(receipt);
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        idempotentKey.resetKey();
        setSubmitError(toUiError(error));
        notifyConflict(conflict, () => {
          void handleReload();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      const parsed = toUiError(error, '保存表设置失败，请稍后重试。');
      if (parsed.fieldErrors.sourceTimezone) {
        setTimezoneError(parsed.fieldErrors.sourceTimezone);
      }
      if (parsed.fieldErrors.staleAfterMinutes) {
        setStaleError(parsed.fieldErrors.staleAfterMinutes);
      }
      if (parsed.fieldErrors.table || parsed.fieldErrors.watermark) {
        if (watermarkKind === 'control') {
          setControlError(parsed.fieldErrors.table ?? parsed.fieldErrors.watermark ?? null);
        } else if (watermarkKind === 'column') {
          setColumnError(parsed.fieldErrors.column ?? parsed.fieldErrors.watermark ?? null);
        }
      }
      if (parsed.fieldErrors.column) {
        setColumnError(parsed.fieldErrors.column);
      }
      setSubmitError(parsed);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open && Boolean(table)}
      onOpenChange={(nextOpen) => {
        if (submitting) {
          return;
        }
        onOpenChange(nextOpen);
      }}
      title="表级水位与时区设置"
      description={
        table ? `${table.connectionName} · ${table.namespace}.${table.name}` : undefined
      }
      size="md"
      closeLabel="关闭表级设置弹窗"
      footer={
        <div className={styles.dialogFooter}>
          <Button
            kind="secondary"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            kind="primary"
            type="submit"
            form="data-table-settings-form"
            loading={submitting}
            disabled={reloading}
          >
            保存设置
          </Button>
        </div>
      }
    >
      {detail && table && (
        <form
          id="data-table-settings-form"
          className={styles.settingsForm}
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
          noValidate
        >
          {submitError && (
            <ErrorNotice
              message={submitError.message}
              requestId={submitError.requestId ?? undefined}
              action={
                submitError.isConflict ? (
                  <Button
                    kind="secondary"
                    size="sm"
                    icon={IconRefresh}
                    loading={reloading}
                    onClick={() => {
                      void handleReload();
                    }}
                  >
                    重新载入
                  </Button>
                ) : undefined
              }
            />
          )}

          <div className={styles.formGroup}>
            <Select
              label="业务水位来源"
              options={WATERMARK_KIND_OPTIONS}
              value={watermarkKind}
              disabled={submitting}
              onValueChange={(nextValue) => {
                if (
                  nextValue === 'none' ||
                  nextValue === 'control' ||
                  nextValue === 'column'
                ) {
                  setWatermarkKind(nextValue);
                  setControlError(null);
                  setColumnError(null);
                  setTimezoneError(null);
                }
              }}
            />
          </div>

          {watermarkKind === 'control' && (
            <ControlTablePicker
              requestClient={requestClient}
              queryScope={queryScope}
              domainId={domainId}
              connectionId={table.connectionId}
              excludeTableId={table.id}
              value={controlTableId}
              selectedLabelHint={controlTableLabel}
              disabled={submitting}
              error={controlError}
              onChange={(nextId, nextLabel) => {
                setControlTableId(nextId);
                setControlTableLabel(nextLabel);
                if (controlError) {
                  setControlError(null);
                }
              }}
            />
          )}

          {watermarkKind === 'column' && (
            <div className={styles.formGroup}>
              {watermarkColumns.length === 0 ? (
                <p role="alert" className={styles.fieldError}>
                  {missingSavedColumn
                    ? `原专用水位列“${missingSavedColumn.name}”已失效，且当前表没有受支持的 timestamp 或 timestamptz 列，请改用控制表或不设置水位。`
                    : '当前表没有受支持的 timestamp 或 timestamptz 列，无法配置专用水位列，请改用控制表。'}
                </p>
              ) : (
                <Select
                  label="专用水位列"
                  placeholder="选择时间列"
                  options={columnSelectOptions}
                  value={selectedColumnKey}
                  disabled={submitting}
                  error={columnError ?? undefined}
                  onValueChange={(nextValue) => {
                    setSelectedColumnKey(nextValue);
                    if (columnError) {
                      setColumnError(null);
                    }
                    if (timezoneError) {
                      setTimezoneError(null);
                    }
                  }}
                />
              )}
              {isSelectedColumnInvalid && !columnError && watermarkColumns.length > 0 && (
                <p role="alert" className={styles.fieldError}>
                  原专用水位列已失效，请重新选择有效时间列。
                </p>
              )}
              {renamedSavedColumnNotice && (
                <p role="status" className={styles.fieldHint}>
                  {renamedSavedColumnNotice}
                </p>
              )}
              {watermarkColumns.length > 0 && (
                <p className={styles.fieldHint}>分批独立上报或存在空批次时请选控制表。</p>
              )}
              {needsTimezoneForSelectedColumn && !timezoneError && (
                <p role="note" className={styles.fieldError}>
                  该列为无时区 timestamp，需在下方填写表级源端时区。
                </p>
              )}
            </div>
          )}

          <Input
            label="陈旧阈值（分钟）"
            type="number"
            min={1}
            step={1}
            placeholder="例如 30"
            value={staleAfterInput}
            disabled={submitting}
            error={staleError ?? undefined}
            onChange={(event) => {
              setStaleAfterInput(event.target.value);
              if (staleError) {
                setStaleError(null);
              }
            }}
          />

          <div className={styles.tzRow}>
            <div className={styles.tzInputWrap}>
              <Input
                label="表级源端时区"
                list={tzDatalistId}
                placeholder="例如 Asia/Shanghai 或 UTC"
                value={sourceTimezoneInput}
                disabled={submitting}
                error={timezoneError ?? undefined}
                hint={
                  detail.connectionTimezone
                    ? `留空沿用连接时区（${detail.connectionTimezone}）`
                    : undefined
                }
                onChange={(event) => {
                  setSourceTimezoneInput(event.target.value);
                  if (timezoneError) {
                    setTimezoneError(null);
                  }
                }}
              />
              <datalist id={tzDatalistId}>
                {tzSuggestions.map((tz) => (
                  <option key={tz} value={tz} />
                ))}
              </datalist>
            </div>
            {sourceTimezoneInput.trim() && (
              <Button
                kind="ghost"
                size="sm"
                className={styles.tzClearBtn}
                disabled={submitting}
                onClick={() => {
                  setSourceTimezoneInput('');
                  if (timezoneError) {
                    setTimezoneError(null);
                  }
                }}
              >
                清空
              </Button>
            )}
          </div>
        </form>
      )}
    </Dialog>
  );
}
