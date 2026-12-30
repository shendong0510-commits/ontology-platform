// 平台设置页面：管理员维护产品名、必填 IANA 业务时区与可选 Agent 地址，保存后同步刷新工作台设置与初始化进度。
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
  useRequestClient,
  useSessionController,
} from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import type { ChangeReceipt, Settings, UpdateSettings } from '../../shared/api/generated';
import { buildQueryKey } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../shared/ui/icons';
import { Input } from '../../shared/ui/Input';
import { useToast } from '../../shared/ui/Toast';
import {
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../shared/api/accessApi';
import { getIanaTimezoneSuggestions, isValidIanaTimezone } from '../../shared/timezone';
import { InitializationProgressBar } from './InitializationProgressBar';
import styles from './SettingsPage.module.css';

interface SettingsRecord {
  data: Settings;
  etag: string;
}

interface SettingsFormValues {
  productName: string;
  businessTimezone: string;
  agentUrl: string;
}

interface SettingsFieldErrors {
  productName?: string;
  businessTimezone?: string;
  agentUrl?: string;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 校验平台设置表单，确保产品名非空、业务时区必填且为有效 IANA 名称、Agent 地址如填写则为 http/https 链接。 */
function validateSettingsForm(values: SettingsFormValues): SettingsFieldErrors {
  const errors: SettingsFieldErrors = {};

  if (!values.productName.trim()) {
    errors.productName = '请填写产品名称。';
  }

  const timezone = values.businessTimezone.trim();
  if (!timezone) {
    errors.businessTimezone = '请填写业务时区。';
  } else if (!isValidIanaTimezone(timezone)) {
    errors.businessTimezone = '请选择列表中的时区，例如 Asia/Shanghai 或 UTC。';
  }

  const agentUrl = values.agentUrl.trim();
  if (agentUrl && !isValidHttpUrl(agentUrl)) {
    errors.agentUrl = 'Agent 地址须以 http:// 或 https:// 开头。';
  }

  return errors;
}

/** 平台设置页：直接呈现基础配置表单，读取真实修订号后以 If-Match 提交 PATCH /api/v1/settings。 */
export function SettingsPage(): ReactElement {
  const requestClient = useRequestClient();
  const sessionController = useSessionController();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const idempotentKey = useIdempotentKey();
  const timezoneListId = useId();

  const localZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, []);
  const timezoneSuggestions = useMemo(() => getIanaTimezoneSuggestions(), []);

  const queryKey = useMemo(
    () => buildQueryKey('access:settings', workspace.queryScope),
    [workspace.queryScope],
  );

  const settingsQuery = useQuery<SettingsRecord>({
    queryKey,
    queryFn: async ({ signal }) => {
      const response = await requestClient.get<Settings>('/api/v1/settings', { signal });
      return {
        data: response.data,
        etag: response.meta.etag ?? formatRevisionEtag(response.data.revision),
      };
    },
  });

  const [values, setValues] = useState<SettingsFormValues>({
    productName: '',
    businessTimezone: '',
    agentUrl: '',
  });
  const [fieldErrors, setFieldErrors] = useState<SettingsFieldErrors>({});
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const initialRecord = useRef<SettingsRecord | null>(null);
  const dirtyRef = useRef(false);

  const applyServerSettings = useCallback((record: SettingsRecord) => {
    setValues({
      productName: record.data.productName,
      businessTimezone: record.data.businessTimezone ?? '',
      agentUrl: record.data.agentUrl ?? '',
    });
    setFieldErrors({});
    setSubmitError(null);
    initialRecord.current = record;
    dirtyRef.current = false;
  }, []);

  // 初次加载或未修改草稿时同步服务端设置，保留同账号同代次下的未保存草稿
  useEffect(() => {
    if (!settingsQuery.data) {
      return;
    }
    if (!initialRecord.current || !dirtyRef.current) {
      applyServerSettings(settingsQuery.data);
    }
  }, [settingsQuery.data, applyServerSettings]);

  const handleReload = useCallback(async () => {
    idempotentKey.resetKey();
    setSubmitError(null);
    setFieldErrors({});
    dirtyRef.current = false;
    const result = await settingsQuery.refetch();
    if (result.data) {
      applyServerSettings(result.data);
    }
  }, [applyServerSettings, idempotentKey, settingsQuery]);

  const isDirty = useMemo(() => {
    if (!settingsQuery.data) {
      return false;
    }
    const base = settingsQuery.data.data;
    return (
      values.productName !== base.productName ||
      values.businessTimezone !== (base.businessTimezone ?? '') ||
      values.agentUrl !== (base.agentUrl ?? '')
    );
  }, [settingsQuery.data, values]);

  const isClearingAgentUrl = Boolean(
    settingsQuery.data?.data.agentUrl?.trim() && !values.agentUrl.trim(),
  );

  function updateField<K extends keyof SettingsFormValues>(field: K, nextValue: string): void {
    dirtyRef.current = true;
    setValues((prev) => ({ ...prev, [field]: nextValue }));
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: undefined } : prev));
    if (submitError && !submitError.isConflict) {
      setSubmitError(null);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting || !settingsQuery.data || !initialRecord.current) {
      return;
    }

    const clientErrors = validateSettingsForm(values);
    if (Object.keys(clientErrors).length > 0) {
      setFieldErrors(clientErrors);
      setSubmitError(null);
      return;
    }

    const payload: UpdateSettings = {
      productName: values.productName.trim(),
      businessTimezone: values.businessTimezone.trim(),
      agentUrl: values.agentUrl.trim() ? values.agentUrl.trim() : null,
    };

    // 使用开始编辑时的修订，避免后台刷新后用旧表单覆盖其他管理员的改动。
    const currentEtag = initialRecord.current.etag;
    const key = idempotentKey.resolveKey(
      JSON.stringify({ op: 'settings:update', etag: currentEtag, payload }),
    );

    setSubmitting(true);
    setSubmitError(null);
    setFieldErrors({});

    try {
      await requestClient.patch<ChangeReceipt>('/api/v1/settings', payload, {
        idempotencyKey: key,
        precondition: { kind: 'existing-resource', etag: currentEtag },
      });

      idempotentKey.resetKey();
      dirtyRef.current = false;
      await queryClient.invalidateQueries({ queryKey });
      show({
        title: '平台设置已保存。',
        tone: 'ok',
      });
      sessionController.retryBootstrap();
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
      const parsed = toUiError(error, '保存平台设置失败，请稍后重试。');
      setSubmitError(parsed);
      setFieldErrors({
        productName: parsed.fieldErrors.productName,
        businessTimezone: parsed.fieldErrors.businessTimezone,
        agentUrl: parsed.fieldErrors.agentUrl,
      });
    } finally {
      setSubmitting(false);
    }
  }

  if (settingsQuery.isPending) {
    return (
      <div className={styles.page}>
        <div role="status" className={styles.loadingText}>
          正在加载平台设置…
        </div>
      </div>
    );
  }

  if (settingsQuery.error && !shouldIgnoreReadError(settingsQuery.error)) {
    const loadError = toUiError(settingsQuery.error, '无法读取平台设置，请稍后重试。');
    return (
      <div className={styles.page}>
        <ErrorNotice
          message={loadError.message}
          requestId={loadError.requestId ?? undefined}
          action={
            <Button
              kind="secondary"
              size="sm"
              icon={IconRefresh}
              onClick={() => {
                void handleReload();
              }}
            >
              重试
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className={styles.page}>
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

      <form className={styles.form} onSubmit={(event) => void handleSubmit(event)} noValidate>
        <h2 className={styles.heading}>基本信息</h2>
        <Input
          name="productName"
          label="产品名称（必填）"
          required
          value={values.productName}
          onChange={(event) => updateField('productName', event.target.value)}
          error={fieldErrors.productName}
          disabled={submitting}
        />

        <div className={styles.timezone}>
          <Input
            name="businessTimezone"
            label="业务时区（必填）"
            required
            list={timezoneListId}
            value={values.businessTimezone}
            onChange={(event) => updateField('businessTimezone', event.target.value)}
            error={fieldErrors.businessTimezone}
            disabled={submitting}
          />
          {localZone && isValidIanaTimezone(localZone) && localZone !== values.businessTimezone && (
            <Button
              kind="secondary"
              type="button"
              disabled={submitting}
              onClick={() => updateField('businessTimezone', localZone)}
            >
              使用本机时区 {localZone}
            </Button>
          )}
        </div>
        <datalist id={timezoneListId}>
          {timezoneSuggestions.map((tz) => (
            <option key={tz} value={tz} />
          ))}
        </datalist>

        <Input
          name="agentUrl"
          type="url"
          label="侧栏 Agent 链接（选填）"
          value={values.agentUrl}
          onChange={(event) => updateField('agentUrl', event.target.value)}
          error={fieldErrors.agentUrl}
          hint={
            !fieldErrors.agentUrl && isClearingAgentUrl
              ? '保存后将无法从侧栏打开 Agent。'
              : undefined
          }
          disabled={submitting}
        />

        <div className={styles.footer}>
          <Button kind="primary" type="submit" loading={submitting} disabled={!isDirty && Boolean(values.businessTimezone.trim())}>
            保存设置
          </Button>
          {isDirty && (
            <Button
              kind="secondary"
              disabled={submitting}
              onClick={() => {
                if (settingsQuery.data) {
                  applyServerSettings(settingsQuery.data);
                }
              }}
            >
              还原
            </Button>
          )}
        </div>
      </form>
      <InitializationProgressBar embedded />
    </div>
  );
}

export default SettingsPage;
