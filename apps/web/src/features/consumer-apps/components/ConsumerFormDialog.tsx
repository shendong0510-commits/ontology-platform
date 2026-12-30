// 登记与编辑消费应用弹窗：新建默认生成稳定 API 名并收起次要项，校验或接口报错时自动展开定位。
import { type FormEvent, type ReactElement, useEffect, useId, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import {
  getVersionConflictInfo,
  toUiError,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../../shared/api/accessApi';
import {
  type Consumer,
  createConsumer,
  type CreateConsumer,
  updateConsumer,
  type UpdateConsumer,
} from '../../../shared/api/consumers';
import { isAbortOrStaleError, StaleSessionResponseError } from '../../../shared/api/requests';
import {
  Button,
  cx,
  Dialog,
  ErrorNotice,
  IconChevronDown,
  Input,
  Textarea,
  useToast,
} from '../../../shared/ui';
import {
  type ConsumerFormValues,
  generateDefaultConsumerApiName,
  validateConsumerForm,
} from '../model/consumerValidation';
import { MemberPicker } from './MemberPicker';
import styles from '../ConsumerAppsPage.module.css';

export interface ConsumerFormDialogProps {
  open: boolean;
  mode: 'create' | 'edit';
  consumer: Consumer | null;
  etag: string | null;
  defaultOwner: { id: string; name: string };
  onOpenChange: (open: boolean) => void;
  onCreated: (consumerId: string) => void;
  onUpdated: (ack?: { revision: number; etag: string }) => void;
  onReloadConflict: () => void;
}

const ADVANCED_FIELD_NAMES = new Set(['apiName', 'description', 'runUrlTemplate']);

function isApiNameConflictMessage(message: string): boolean {
  return /API\s*名|apiName/i.test(message);
}

/** 渲染登记或编辑消费应用弹窗；失败时保留用户输入并自动展开定位次要项错误。 */
export function ConsumerFormDialog({
  open,
  mode,
  consumer,
  etag,
  defaultOwner,
  onOpenChange,
  onCreated,
  onUpdated,
  onReloadConflict,
}: ConsumerFormDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const { show: showToast } = useToast();
  const showConflictToast = useVersionConflictToast();
  const idempotentKey = useIdempotentKey();
  const formId = useId();
  const advancedPanelId = useId();
  const initializedKeyRef = useRef<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const apiNameInputRef = useRef<HTMLInputElement | null>(null);
  const descriptionInputRef = useRef<HTMLTextAreaElement | null>(null);
  const runUrlTemplateInputRef = useRef<HTMLInputElement | null>(null);

  const [values, setValues] = useState<ConsumerFormValues>({
    apiName: '',
    name: '',
    ownerId: defaultOwner.id,
    description: '',
    runUrlTemplate: '',
  });
  const [ownerDisplay, setOwnerDisplay] = useState<{ name: string; email: string | null }>({
    name: defaultOwner.name,
    email: null,
  });
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<{
    message: string;
    requestId: string | null;
    isConflict: boolean;
  } | null>(null);
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [lockedBaseEtag, setLockedBaseEtag] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 仅在弹窗打开或切换编辑目标时初始化表单与基准修订；新建默认 API 名只生成一次，重试不改写
  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      setLockedBaseEtag(null);
      setStaleNotice(null);
      idempotentKey.resetKey();
      return;
    }

    const sessionKey = mode === 'edit' ? `edit:${consumer?.id ?? ''}` : 'create';
    if (initializedKeyRef.current === sessionKey) {
      return;
    }
    initializedKeyRef.current = sessionKey;

    setFieldErrors({});
    setSubmitError(null);
    setStaleNotice(null);
    idempotentKey.resetKey();

    if (mode === 'edit' && consumer) {
      setLockedBaseEtag(etag);
      setValues({
        apiName: consumer.apiName,
        name: consumer.name,
        ownerId: consumer.ownerId,
        description: consumer.description,
        runUrlTemplate: consumer.runUrlTemplate ?? '',
      });
      setOwnerDisplay({ name: consumer.ownerName, email: null });
      setAdvancedOpen(Boolean(consumer.description.trim() || consumer.runUrlTemplate));
    } else {
      setLockedBaseEtag(null);
      setValues({
        apiName: generateDefaultConsumerApiName(),
        name: '',
        ownerId: defaultOwner.id,
        description: '',
        runUrlTemplate: '',
      });
      setOwnerDisplay({ name: defaultOwner.name, email: null });
      setAdvancedOpen(false);
    }
  }, [open, mode, consumer, etag, defaultOwner.id, defaultOwner.name, idempotentKey]);

  function clearFieldError(field: string): void {
    setFieldErrors((prev) => {
      if (!(field in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  function revealAndFocusFirstError(
    errors: Record<string, string>,
    forceAdvancedApiName = false,
  ): void {
    const hasAdvancedError =
      forceAdvancedApiName || Object.keys(errors).some((field) => ADVANCED_FIELD_NAMES.has(field));

    if (hasAdvancedError) {
      setAdvancedOpen(true);
    }

    window.requestAnimationFrame(() => {
      if ('name' in errors) {
        nameInputRef.current?.focus();
        return;
      }
      if ('apiName' in errors || forceAdvancedApiName) {
        apiNameInputRef.current?.focus();
        return;
      }
      if ('description' in errors) {
        descriptionInputRef.current?.focus();
        return;
      }
      if ('runUrlTemplate' in errors) {
        runUrlTemplateInputRef.current?.focus();
      }
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const validationErrors = validateConsumerForm(values, mode);
    if (Object.keys(validationErrors).length > 0) {
      setFieldErrors(validationErrors);
      setSubmitError(null);
      revealAndFocusFirstError(validationErrors);
      return;
    }

    setFieldErrors({});
    setSubmitError(null);
    setStaleNotice(null);
    setSubmitting(true);

    try {
      if (mode === 'create') {
        const trimmedTemplate = values.runUrlTemplate.trim();
        const payload: CreateConsumer = {
          apiName: values.apiName.trim(),
          name: values.name.trim(),
          ownerId: values.ownerId.trim(),
          ...(values.description.trim() ? { description: values.description.trim() } : {}),
          ...(trimmedTemplate ? { runUrlTemplate: trimmedTemplate } : {}),
        };
        const key = idempotentKey.resolveKey(JSON.stringify({ mode: 'create', payload }));
        const result = await createConsumer(requestClient, payload, { idempotencyKey: key });
        idempotentKey.resetKey();
        showToast({ title: `已登记消费应用「${payload.name}」`, tone: 'ok' });
        onOpenChange(false);
        onCreated(result.receipt.id);
        return;
      }

      if (!consumer || !lockedBaseEtag) {
        setSubmitError({
          message: '应用修订信息尚未就绪，请重新载入后再保存。',
          requestId: null,
          isConflict: true,
        });
        return;
      }

      const trimmedTemplate = values.runUrlTemplate.trim();
      const hadTemplate = Boolean(consumer.runUrlTemplate);
      const payload: UpdateConsumer = {
        name: values.name.trim(),
        description: values.description.trim(),
        ownerId: values.ownerId.trim(),
        ...(trimmedTemplate
          ? { runUrlTemplate: trimmedTemplate }
          : hadTemplate
            ? { runUrlTemplate: null }
            : {}),
      };

      const key = idempotentKey.resolveKey(
        JSON.stringify({ mode: 'edit', id: consumer.id, etag: lockedBaseEtag, payload }),
      );
      const result = await updateConsumer(requestClient, consumer.id, payload, {
        etag: lockedBaseEtag,
        idempotencyKey: key,
      });
      idempotentKey.resetKey();
      showToast({ title: '已保存应用信息', tone: 'ok' });
      onOpenChange(false);
      onUpdated({ revision: result.receipt.revision, etag: result.etag });
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        showConflictToast(conflict, onReloadConflict);
        setSubmitError({
          message: conflict.message,
          requestId: conflict.requestId,
          isConflict: true,
        });
        return;
      }

      if (error instanceof StaleSessionResponseError) {
        setStaleNotice('会话或权限已刷新，正在重新读取最新状态，请核对当前结果。');
        onReloadConflict();
        return;
      }

      if (isAbortOrStaleError(error)) {
        return;
      }

      const parsed = toUiError(error, mode === 'create' ? '登记应用失败。' : '保存应用失败。');
      const nextFieldErrors: Record<string, string> = { ...parsed.fieldErrors };
      const apiNameConflict = mode === 'create' && isApiNameConflictMessage(parsed.message);
      if (apiNameConflict && !nextFieldErrors.apiName) {
        nextFieldErrors.apiName = parsed.message;
      }

      setFieldErrors(nextFieldErrors);
      setSubmitError({
        message: parsed.message,
        requestId: parsed.requestId,
        isConflict: false,
      });
      if (Object.keys(nextFieldErrors).length > 0 || apiNameConflict) {
        revealAndFocusFirstError(nextFieldErrors, apiNameConflict);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          onOpenChange(nextOpen);
        }
      }}
      title={mode === 'create' ? '登记消费应用' : '编辑消费应用'}
      size="md"
      footer={
        <>
          <Button kind="secondary" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form={formId} kind="primary" loading={submitting}>
            {mode === 'create' ? '登记应用' : '保存修改'}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.dialogForm}
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        noValidate
      >
        {staleNotice && (
          <div role="status" className={styles.staleNotice}>
            <span>{staleNotice}</span>
            <Button
              size="sm"
              kind="secondary"
              onClick={() => {
                onReloadConflict();
                onOpenChange(false);
              }}
            >
              重新载入
            </Button>
          </div>
        )}

        {submitError && (
          <ErrorNotice
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
            action={
              submitError.isConflict ? (
                <Button
                  size="sm"
                  onClick={() => {
                    onReloadConflict();
                    onOpenChange(false);
                  }}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}

        <Input
          ref={nameInputRef}
          label="显示名"
          required
          value={values.name}
          error={fieldErrors.name}
          disabled={submitting}
          autoComplete="off"
          onChange={(event) => {
            clearFieldError('name');
            setValues((prev) => ({ ...prev, name: event.target.value }));
          }}
        />

        <MemberPicker
          label="负责人"
          value={values.ownerId}
          selectedName={ownerDisplay.name}
          selectedEmail={ownerDisplay.email}
          enabled={open}
          disabled={submitting}
          error={fieldErrors.ownerId}
          onChange={(member) => {
            clearFieldError('ownerId');
            setValues((prev) => ({ ...prev, ownerId: member.id }));
            setOwnerDisplay({ name: member.name, email: member.email });
          }}
        />

        <div className={styles.advancedSection}>
          <button
            type="button"
            className={styles.advancedToggle}
            aria-expanded={advancedOpen}
            aria-controls={advancedPanelId}
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            <span className={styles.advancedToggleLead}>
              <IconChevronDown
                size={15}
                className={cx(styles.advancedChevron, advancedOpen && styles.advancedChevronOpen)}
              />
              <span>更多设置</span>
            </span>
          </button>

          {advancedOpen && (
            <div id={advancedPanelId} className={styles.advancedFields}>
              {mode === 'create' ? (
                <Input
                  ref={apiNameInputRef}
                  label="API 名"
                  monospace
                  required
                  value={values.apiName}
                  error={fieldErrors.apiName}
                  disabled={submitting}
                  autoComplete="off"
                  onChange={(event) => {
                    clearFieldError('apiName');
                    setValues((prev) => ({ ...prev, apiName: event.target.value }));
                  }}
                />
              ) : (
                <div className={styles.readonlyField}>
                  <span className={styles.fieldLabel}>API 名</span>
                  <code className={styles.readonlyCode}>{consumer?.apiName ?? ''}</code>
                </div>
              )}

              <Textarea
                ref={descriptionInputRef}
                label="说明"
                rows={3}
                value={values.description}
                error={fieldErrors.description}
                disabled={submitting}
                onChange={(event) => {
                  clearFieldError('description');
                  setValues((prev) => ({ ...prev, description: event.target.value }));
                }}
              />

              <Input
                ref={runUrlTemplateInputRef}
                label="运行地址模板"
                monospace
                value={values.runUrlTemplate}
                error={fieldErrors.runUrlTemplate}
                disabled={submitting}
                placeholder="https://agent.example.com/runs/{run}"
                autoComplete="off"
                onChange={(event) => {
                  clearFieldError('runUrlTemplate');
                  setValues((prev) => ({ ...prev, runUrlTemplate: event.target.value }));
                }}
              />
            </div>
          )}
        </div>
      </form>
    </Dialog>
  );
}
