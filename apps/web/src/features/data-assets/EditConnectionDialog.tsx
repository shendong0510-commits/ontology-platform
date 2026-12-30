// 修改数据连接配置弹窗：不允许更换 Catalog，支持显式清空时区、命名空间与元数据服务，并携带 If-Match 与 412 冲突恢复。
import { useQuery } from '@tanstack/react-query';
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
import { useRequestClient } from '../../app/session/SessionContext';
import {
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../shared/api/accessApi';
import {
  buildMetadataServicesQueryKey,
  type ChangeReceipt,
  type DataConnection,
  type DataConnectionDetailRecord,
  listMetadataServices,
  updateDataConnection,
} from '../../shared/api/dataConnections';
import type { QueryKeyScope } from '../../shared/api/requests';
import { getIanaTimezoneSuggestions } from '../../shared/timezone';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconChevronDown, IconChevronRight, IconRefresh } from '../../shared/ui/icons';
import { Input, Textarea } from '../../shared/ui/Input';
import { Select, type SelectOption } from '../../shared/ui/Select';
import {
  buildConnectionChange,
  type ConnectionDraftValues,
  type ConnectionFieldErrors,
  createDraftFromConnection,
  createEmptyConnectionDraft,
  extractConnectionFieldErrors,
  parseNamespacesInput,
  validateConnectionDraft,
} from './connectionModel';
import styles from './DataConnectionsPage.module.css';

const NO_METADATA_SERVICE_VALUE = '__none__';

/** 判断字段校验错误是否涉及折叠的高级配置项，用于自动展开以便就地定位错误。 */
function hasAdvancedFieldErrors(errors: ConnectionFieldErrors): boolean {
  return Boolean(errors.sourceTimezone || errors.namespaces || errors.metadataService);
}

export interface EditConnectionDialogProps {
  open: boolean;
  connection: DataConnectionDetailRecord | null;
  queryScope: QueryKeyScope;
  onOpenChange: (open: boolean) => void;
  onReloadLatest: () => Promise<DataConnectionDetailRecord | null>;
  onSaved: (receipt: ChangeReceipt) => Promise<void> | void;
}

/** 修改连接配置弹窗：仅提交变更字段（清除时区与元数据服务传 null，清空命名空间传 []），绝不改变启停状态或更换目录。 */
export function EditConnectionDialog({
  open,
  connection,
  queryScope,
  onOpenChange,
  onReloadLatest,
  onSaved,
}: EditConnectionDialogProps): ReactElement {
  const requestClient = useRequestClient();
  const idempotentKey = useIdempotentKey();
  const notifyConflict = useVersionConflictToast();
  const timezoneListId = useId();
  const timezoneSuggestions = useMemo(() => getIanaTimezoneSuggestions(), []);

  const [values, setValues] = useState<ConnectionDraftValues>(createEmptyConnectionDraft);
  const [baseRecord, setBaseRecord] = useState<DataConnectionDetailRecord | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<ConnectionFieldErrors>({});
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reloading, setReloading] = useState(false);

  const prevOpenRef = useRef(false);
  const hydratedIdRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const scopeSignature = `${queryScope.memberId}:${queryScope.authzGeneration}:${queryScope.domainId ?? '__all__'}:${queryScope.release ?? 'none'}`;
  const scopeSignatureRef = useRef(scopeSignature);
  scopeSignatureRef.current = scopeSignature;

  const metadataServicesQuery = useQuery({
    queryKey: buildMetadataServicesQueryKey(queryScope),
    enabled: open && (advancedOpen || Boolean(values.metadataService.trim())),
    queryFn: () => listMetadataServices(requestClient),
  });

  const hydrateFromRecord = useCallback(
    (record: DataConnectionDetailRecord) => {
      setValues(createDraftFromConnection(record.data));
      setBaseRecord(record);
      setAdvancedOpen(false);
      setFieldErrors({});
      setSubmitError(null);
      hydratedIdRef.current = record.data.id;
      dirtyRef.current = false;
      idempotentKey.resetKey();
    },
    [idempotentKey],
  );

  // 打开时或切换编辑目标时回填服务端最新配置；锁定装载时的基线修订与快照，避免后台刷新绕过 412 冲突检测
  useEffect(() => {
    if (open && connection) {
      const justOpened = !prevOpenRef.current;
      const targetChanged = hydratedIdRef.current !== connection.data.id;
      if (justOpened || targetChanged || !dirtyRef.current) {
        hydrateFromRecord(connection);
      }
    } else if (!open) {
      dirtyRef.current = false;
      hydratedIdRef.current = null;
      setBaseRecord(null);
    }
    prevOpenRef.current = open;
  }, [open, connection, hydrateFromRecord]);

  const handleReload = useCallback(async () => {
    setReloading(true);
    try {
      const latest = await onReloadLatest();
      if (latest) {
        hydrateFromRecord(latest);
      }
    } finally {
      setReloading(false);
    }
  }, [hydrateFromRecord, onReloadLatest]);

  const metadataServiceOptions = useMemo<SelectOption<string>[]>(() => {
    const items = metadataServicesQuery.data?.items ?? [];
    const options: SelectOption<string>[] = [
      {
        value: NO_METADATA_SERVICE_VALUE,
        label: '不使用元数据服务',
      },
      ...items.map((service) => ({
        value: service.name,
        label: service.name,
        description: service.url,
      })),
    ];
    const currentService = values.metadataService.trim();
    if (currentService && !items.some((item) => item.name === currentService)) {
      options.push({
        value: currentService,
        label: currentService,
        description: '当前连接已配置的服务名',
      });
    }
    return options;
  }, [metadataServicesQuery.data?.items, values.metadataService]);

  const effectiveRecord: DataConnectionDetailRecord | null =
    baseRecord && connection && baseRecord.data.id === connection.data.id
      ? baseRecord
      : connection;
  const effectiveBaseData: DataConnection | null = effectiveRecord?.data ?? null;

  const pendingChange = useMemo(() => {
    if (!effectiveBaseData) {
      return {};
    }
    return buildConnectionChange(effectiveBaseData, values);
  }, [effectiveBaseData, values]);

  const hasChanges = Object.keys(pendingChange).length > 0;

  const isClearingTimezone = Boolean(
    effectiveBaseData?.sourceTimezone?.trim() && !values.sourceTimezone.trim(),
  );
  const isClearingNamespaces = Boolean(
    (effectiveBaseData?.namespaces?.length ?? 0) > 0 &&
      parseNamespacesInput(values.namespacesText).length === 0,
  );
  const isClearingMetadataService = Boolean(
    effectiveBaseData?.metadataService?.trim() && !values.metadataService.trim(),
  );

  const advancedSummary = useMemo(() => {
    const parts: string[] = [];
    if (values.sourceTimezone.trim()) {
      parts.push(`时区 ${values.sourceTimezone.trim()}`);
    }
    const namespaces = parseNamespacesInput(values.namespacesText);
    if (namespaces.length > 0) {
      parts.push(`${namespaces.length} 个命名空间`);
    }
    if (values.metadataService.trim()) {
      parts.push(`元数据 ${values.metadataService.trim()}`);
    }
    return parts.length > 0 ? parts.join(' · ') : '源端时区、命名空间白名单、元数据服务';
  }, [values.metadataService, values.namespacesText, values.sourceTimezone]);

  function updateField<K extends keyof ConnectionDraftValues>(
    field: K,
    nextValue: string,
  ): void {
    dirtyRef.current = true;
    setValues((prev) => ({ ...prev, [field]: nextValue }));
    setFieldErrors((prev) => {
      const errorKey: keyof ConnectionFieldErrors =
        field === 'namespacesText' ? 'namespaces' : field;
      return prev[errorKey] ? { ...prev, [errorKey]: undefined } : prev;
    });
    if (submitError && !submitError.isConflict) {
      setSubmitError(null);
    }
  }

  async function submitForm(): Promise<void> {
    if (submitting || reloading || !effectiveRecord) {
      return;
    }

    const clientErrors = validateConnectionDraft(values, { requireCatalog: false });
    if (Object.keys(clientErrors).length > 0) {
      setFieldErrors(clientErrors);
      setSubmitError(null);
      if (hasAdvancedFieldErrors(clientErrors)) {
        setAdvancedOpen(true);
      }
      return;
    }

    const change = buildConnectionChange(effectiveRecord.data, values);
    if (Object.keys(change).length === 0) {
      return;
    }

    const launchScopeSignature = scopeSignature;
    const key = idempotentKey.resolveKey(
      JSON.stringify({
        op: 'data-connection:update',
        id: effectiveRecord.data.id,
        etag: effectiveRecord.etag,
        change,
      }),
    );

    setSubmitting(true);
    setSubmitError(null);
    setFieldErrors({});

    try {
      const receipt = await updateDataConnection(
        requestClient,
        effectiveRecord.data.id,
        change,
        {
          etag: effectiveRecord.etag,
          idempotencyKey: key,
        },
      );
      idempotentKey.resetKey();
      dirtyRef.current = false;
      if (scopeSignatureRef.current !== launchScopeSignature) {
        return;
      }
      await onSaved(receipt);
    } catch (error: unknown) {
      if (scopeSignatureRef.current !== launchScopeSignature) {
        return;
      }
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
      const parsed = toUiError(error, '保存连接配置失败，请稍后重试。');
      const serverFieldErrors = extractConnectionFieldErrors(error);
      setSubmitError(parsed);
      setFieldErrors(serverFieldErrors);
      if (hasAdvancedFieldErrors(serverFieldErrors)) {
        setAdvancedOpen(true);
      }
    } finally {
      if (scopeSignatureRef.current === launchScopeSignature) {
        setSubmitting(false);
      }
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void submitForm();
  }

  const metadataServicesError =
    metadataServicesQuery.error && !shouldIgnoreReadError(metadataServicesQuery.error)
      ? toUiError(metadataServicesQuery.error, '无法读取已登记的元数据服务清单。')
      : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (submitting) {
          return;
        }
        onOpenChange(nextOpen);
      }}
      title="修改连接配置"
      size="md"
      closeLabel="关闭修改连接配置弹窗"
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
            loading={submitting}
            disabled={!hasChanges || reloading}
            onClick={() => {
              void submitForm();
            }}
          >
            {submitting ? '正在保存…' : '保存修改'}
          </Button>
        </div>
      }
    >
      {connection ? (
        <form
          className={styles.formStack}
          onSubmit={handleSubmit}
          noValidate
        >
          {connection.data.status === 'disabled' && (
            <p className={styles.statusNotice}>连接已停用，保存后仍保持停用。</p>
          )}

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

          <div className={styles.readonlyGrid}>
            <div className={styles.readonlyField}>
              <span className={styles.readonlyLabel}>Doris 查询地址</span>
              <span className={styles.readonlyPlainValue}>由平台部署配置提供</span>
            </div>
            <div className={styles.readonlyField}>
              <span className={styles.readonlyLabel}>Iceberg Catalog 名</span>
              <code className={styles.readonlyValue}>{connection.data.catalog}</code>
            </div>
          </div>

          <Input
            name="name"
            label="连接名称（必填）"
            required
            value={values.name}
            onChange={(event) => updateField('name', event.target.value)}
            error={fieldErrors.name}
            placeholder="请输入连接名称"
            disabled={submitting || reloading}
          />

          <div className={styles.advancedSection}>
            <button
              type="button"
              className={styles.advancedToggle}
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
            >
              <span className={styles.advancedToggleMain}>
                {advancedOpen ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
                <span>高级配置（可选）</span>
              </span>
              <span className={styles.advancedSummary}>{advancedSummary}</span>
            </button>

            {advancedOpen && (
              <div className={styles.advancedBody}>
                <Input
                  name="sourceTimezone"
                  label="源端时区"
                  monospace
                  list={timezoneListId}
                  value={values.sourceTimezone}
                  onChange={(event) => updateField('sourceTimezone', event.target.value)}
                  error={fieldErrors.sourceTimezone}
                  placeholder="例如 Asia/Shanghai"
                  hint={isClearingTimezone ? '保存后将清除源端时区。' : undefined}
                  disabled={submitting || reloading}
                />
                <datalist id={timezoneListId}>
                  {timezoneSuggestions.map((tz) => (
                    <option key={tz} value={tz} />
                  ))}
                </datalist>

                <Textarea
                  name="namespaces"
                  label="命名空间白名单"
                  monospace
                  rows={3}
                  value={values.namespacesText}
                  onChange={(event) => updateField('namespacesText', event.target.value)}
                  error={fieldErrors.namespaces}
                  placeholder="每行填写一个命名空间"
                  hint={
                    isClearingNamespaces
                      ? '保存后将清空白名单，涵盖全部命名空间。'
                      : '留空涵盖全部命名空间'
                  }
                  disabled={submitting || reloading}
                />

                <div className={styles.fieldSubBlock}>
                  <Select
                    name="metadataService"
                    label="元数据服务"
                    placeholder={
                      metadataServicesQuery.isPending ? '正在加载已登记服务…' : '不使用元数据服务'
                    }
                    options={metadataServiceOptions}
                    value={values.metadataService || NO_METADATA_SERVICE_VALUE}
                    onValueChange={(nextValue) => {
                      if (nextValue === null) {
                        return;
                      }
                      updateField(
                        'metadataService',
                        nextValue === NO_METADATA_SERVICE_VALUE ? '' : nextValue,
                      );
                    }}
                    error={fieldErrors.metadataService}
                    disabled={submitting || reloading || metadataServicesQuery.isPending}
                  />
                  {isClearingMetadataService ? (
                    <p className={styles.fieldCaption}>
                      保存后将解除元数据服务，后续仅按列名识别结构变化。
                    </p>
                  ) : (
                    !values.metadataService.trim() &&
                    metadataServicesQuery.isSuccess &&
                    (metadataServicesQuery.data?.items.length ?? 0) === 0 && (
                      <p className={styles.fieldCaption}>暂无已登记的元数据服务。</p>
                    )
                  )}
                  {metadataServicesError && (
                    <ErrorNotice
                      message={metadataServicesError.message}
                      requestId={metadataServicesError.requestId ?? undefined}
                      action={
                        <Button
                          kind="secondary"
                          size="sm"
                          icon={IconRefresh}
                          onClick={() => {
                            void metadataServicesQuery.refetch();
                          }}
                        >
                          重试
                        </Button>
                      }
                    />
                  )}
                </div>
              </div>
            )}
          </div>
        </form>
      ) : null}
    </Dialog>
  );
}
