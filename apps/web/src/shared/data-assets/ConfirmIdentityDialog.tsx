// 管理员确认数据表身份弹窗：明确提示不会接回旧映射，校验非空确认依据，携带 If-Match 与幂等键并处理 412 冲突刷新。
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react';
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
  confirmDataTableIdentity,
  type DataTableDetailRecord,
} from '../api/dataTables';
import type { RequestClient } from '../api/requests';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { ErrorNotice } from '../ui/ErrorNotice';
import { IconRefresh } from '../ui/icons';
import { Textarea } from '../ui/Input';
import styles from './TablePicker.module.css';

export interface ConfirmIdentityDialogProps {
  open: boolean;
  detailRecord: DataTableDetailRecord | null;
  requestClient: RequestClient;
  onOpenChange: (open: boolean) => void;
  onReloadLatest: () => Promise<DataTableDetailRecord | null>;
  onConfirmed: (receipt: ChangeReceipt) => Promise<void> | void;
}

/** 管理员核实同名表身份后提交确认依据；412 冲突重载最新详情时保留用户已输入的确认依据。 */
export function ConfirmIdentityDialog({
  open,
  detailRecord,
  requestClient,
  onOpenChange,
  onReloadLatest,
  onConfirmed,
}: ConfirmIdentityDialogProps): ReactElement {
  const idempotentKey = useIdempotentKey();
  const notifyConflict = useVersionConflictToast();

  const [basis, setBasis] = useState('');
  const [basisError, setBasisError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reloading, setReloading] = useState(false);
  const lastTableIdRef = useRef<string | null>(null);

  const table = detailRecord?.data.table ?? null;

  useEffect(() => {
    if (!open) {
      setBasis('');
      setBasisError(null);
      setSubmitError(null);
      setSubmitting(false);
      setReloading(false);
      lastTableIdRef.current = null;
      idempotentKey.resetKey();
      return;
    }
    if (table && lastTableIdRef.current !== table.id) {
      lastTableIdRef.current = table.id;
      setBasis('');
      setBasisError(null);
      setSubmitError(null);
      idempotentKey.resetKey();
    }
  }, [idempotentKey, open, table]);

  async function handleReload(): Promise<void> {
    setReloading(true);
    try {
      const latest = await onReloadLatest();
      if (latest) {
        setSubmitError(null);
        idempotentKey.resetKey();
        if (
          latest.data.table.status !== 'listed' ||
          latest.data.table.identity !== 'pending'
        ) {
          onOpenChange(false);
        }
      }
    } catch (error: unknown) {
      if (!shouldIgnoreReadError(error)) {
        setSubmitError(toUiError(error, '重新载入表详情失败，请稍后重试。'));
      }
    } finally {
      setReloading(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!detailRecord || !table || submitting) {
      return;
    }

    const trimmedBasis = basis.trim();
    if (!trimmedBasis) {
      setBasisError('请填写核实该表身份的具体依据。');
      return;
    }

    setBasisError(null);
    setSubmitError(null);
    setSubmitting(true);

    const key = idempotentKey.resolveKey(
      JSON.stringify({
        op: 'data-table:confirm-identity',
        id: table.id,
        etag: detailRecord.etag,
        basis: trimmedBasis,
      }),
    );

    try {
      const receipt = await confirmDataTableIdentity(
        requestClient,
        table.id,
        { basis: trimmedBasis },
        {
          etag: detailRecord.etag,
          idempotencyKey: key,
        },
      );
      idempotentKey.resetKey();
      await onConfirmed(receipt);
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
      const parsed = toUiError(error, '确认表身份失败，请稍后重试。');
      if (parsed.fieldErrors.basis) {
        setBasisError(parsed.fieldErrors.basis);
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
      title="确认数据表身份"
      size="md"
      closeLabel="关闭确认表身份弹窗"
      footer={
        <div className={styles.dialogFooterActions}>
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
            form="confirm-table-identity-form"
            loading={submitting}
            disabled={reloading}
          >
            确认身份
          </Button>
        </div>
      }
    >
      {table && (
        <form
          id="confirm-table-identity-form"
          className={styles.confirmForm}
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

          <p className={styles.confirmLead}>
            正在确认数据表{' '}
            <code className={styles.monoInline}>
              {table.namespace}.{table.name}
            </code>{' '}
            （来源：{table.connectionName}）的身份：
          </p>

          <ul className={styles.consequenceList}>
            <li>确认后不会自动接回旧映射，受影响的定义需通过改动单核对处理。</li>
            <li>将以当前主分支快照作为新的身份确认基线。</li>
          </ul>

          <Textarea
            label="确认依据"
            required
            placeholder="填写核实记录或变更说明"
            value={basis}
            error={basisError ?? undefined}
            disabled={submitting}
            onChange={(event) => {
              setBasis(event.target.value);
              if (basisError) {
                setBasisError(null);
              }
            }}
          />
        </form>
      )}
    </Dialog>
  );
}
