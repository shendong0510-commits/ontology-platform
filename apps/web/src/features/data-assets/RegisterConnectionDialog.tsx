// 登记数据连接向导弹窗：采用先预检（POST connections/probe）再登记（POST connections）两步流，落库后读取详情展示真实状态。
import { useQuery } from '@tanstack/react-query';
import {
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
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
} from '../../shared/api/accessApi';
import {
  buildDataCatalogsQueryKey,
  buildMetadataServicesQueryKey,
  type ChangeReceipt,
  type ConnectionReport,
  createDataConnection,
  type DataConnectionDetailRecord,
  getDataConnection,
  listDataCatalogs,
  listMetadataServices,
  previewDataConnection,
} from '../../shared/api/dataConnections';
import { isAbortOrStaleError, type QueryKeyScope } from '../../shared/api/requests';
import { getIanaTimezoneSuggestions } from '../../shared/timezone';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { Dialog } from '../../shared/ui/Dialog';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconCheck, IconChevronDown, IconChevronRight, IconRefresh } from '../../shared/ui/icons';
import { Input, Textarea } from '../../shared/ui/Input';
import { Select, type SelectOption } from '../../shared/ui/Select';
import {
  buildConnectionInput,
  buildConnectionInputFingerprint,
  type ConnectionDraftValues,
  type ConnectionFieldErrors,
  createEmptyConnectionDraft,
  extractConnectionFieldErrors,
  hasAdvancedDraftValues,
  hasDraftInput,
  parseNamespacesInput,
  validateConnectionDraft,
} from './connectionModel';
import { ConnectionReportPanel } from './ConnectionReportPanel';
import {
  buildConnectionViewScopeKey,
  type RecoverableWizardDraft,
} from './connectionStateStore';
import styles from './DataConnectionsPage.module.css';

const NO_METADATA_SERVICE_VALUE = '__none__';

let registerDialogSessionSeq = 0;

function allocateRegisterDialogSession(): number {
  registerDialogSessionSeq += 1;
  return registerDialogSessionSeq;
}

export interface RegisterConnectionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  queryScope: QueryKeyScope;
  activeDomainId: string | null;
  initialDraft: RecoverableWizardDraft | null;
  onDraftChange: (draft: RecoverableWizardDraft | null) => void;
  onRegistered: (
    detail: DataConnectionDetailRecord | null,
    receipt: ChangeReceipt,
  ) => Promise<void> | void;
}

type WizardStep = 'configure' | 'preview';
type SubmitStage = 'idle' | 'creating' | 'loading-detail';

interface DraftSnapshot {
  values: ConnectionDraftValues;
  nameEdited: boolean;
  autoSelectedCatalog: string | null;
  advancedOpen: boolean;
  step: WizardStep;
  probedFingerprint: string | null;
  probeReport: ConnectionReport | null;
}

type InitialWizardState = Omit<DraftSnapshot, 'autoSelectedCatalog'>;

/** 依据待恢复草稿计算打开向导时的初始状态，仅在弹窗挂载时求值一次，避免编辑期间回写草稿触发重初始化。 */
function resolveInitialWizardState(
  initialDraft: RecoverableWizardDraft | null,
): InitialWizardState {
  if (!initialDraft) {
    return {
      values: createEmptyConnectionDraft(),
      nameEdited: false,
      advancedOpen: false,
      probeReport: null,
      probedFingerprint: null,
      step: 'configure',
    };
  }
  const draftFingerprint = buildConnectionInputFingerprint(initialDraft.values);
  const draftProbeValid = Boolean(
    initialDraft.probeReport && initialDraft.probedFingerprint === draftFingerprint,
  );
  return {
    values: initialDraft.values,
    nameEdited: Boolean(initialDraft.nameEdited),
    advancedOpen: initialDraft.advancedOpen || hasAdvancedDraftValues(initialDraft.values),
    probeReport: draftProbeValid ? initialDraft.probeReport : null,
    probedFingerprint: draftProbeValid ? initialDraft.probedFingerprint : null,
    step: draftProbeValid && initialDraft.step === 'preview' ? 'preview' : 'configure',
  };
}

/** 判断字段校验错误是否涉及折叠的高级配置项，用于自动展开以便就地定位错误。 */
function hasAdvancedFieldErrors(errors: ConnectionFieldErrors): boolean {
  return Boolean(errors.sourceTimezone || errors.namespaces || errors.metadataService);
}

/** 判断当前表单是否仅为系统自动带出的唯一目录默认值，避免将其视作用户待恢复草稿。 */
function isUnmodifiedSystemDefault(snapshot: DraftSnapshot): boolean {
  return Boolean(
    snapshot.autoSelectedCatalog &&
      !snapshot.nameEdited &&
      !snapshot.probeReport &&
      snapshot.step === 'configure' &&
      snapshot.values.catalog === snapshot.autoSelectedCatalog &&
      snapshot.values.name === snapshot.autoSelectedCatalog &&
      !hasAdvancedDraftValues(snapshot.values),
  );
}

/** 管理员两步登记连接向导：每次打开分配独立会话编号，关闭即卸载并隔离旧请求，按作用域隔离状态。 */
export function RegisterConnectionDialog({
  open,
  ...rest
}: RegisterConnectionDialogProps): ReactElement | null {
  const [openState, setOpenState] = useState<{ prevOpen: boolean; session: number }>(() => ({
    prevOpen: open,
    session: open ? allocateRegisterDialogSession() : 0,
  }));
  if (open !== openState.prevOpen) {
    setOpenState({
      prevOpen: open,
      session: open ? allocateRegisterDialogSession() : openState.session,
    });
    return null;
  }

  if (!open) {
    return null;
  }
  const openSession = openState.session;
  return (
    <RegisterConnectionDialogBody
      key={`${buildConnectionViewScopeKey(rest.queryScope)}::${openSession}`}
      openSession={openSession}
      {...rest}
    />
  );
}

interface RegisterConnectionDialogBodyProps extends Omit<RegisterConnectionDialogProps, 'open'> {
  openSession: number;
}

/** 登记数据连接向导主体：按本次打开会话拉取新鲜目录清单，先预检后登记，旧请求不覆盖新输入。 */
function RegisterConnectionDialogBody({
  openSession,
  onOpenChange,
  queryScope,
  activeDomainId,
  initialDraft,
  onDraftChange,
  onRegistered,
}: RegisterConnectionDialogBodyProps): ReactElement {
  const requestClient = useRequestClient();
  const idempotentKey = useIdempotentKey();
  const timezoneListId = useId();
  const timezoneSuggestions = useMemo(() => getIanaTimezoneSuggestions(), []);

  const [initialState] = useState(() => resolveInitialWizardState(initialDraft));
  const [values, setValues] = useState<ConnectionDraftValues>(initialState.values);
  const [nameEdited, setNameEdited] = useState(initialState.nameEdited);
  /** 记录无草稿新开或重置时由系统自动选中的唯一目录，用于区分系统默认值与用户草稿。 */
  const [autoSelectedCatalog, setAutoSelectedCatalog] = useState<string | null>(null);
  const [step, setStep] = useState<WizardStep>(initialState.step);
  const [advancedOpen, setAdvancedOpen] = useState(initialState.advancedOpen);
  const [fieldErrors, setFieldErrors] = useState<ConnectionFieldErrors>({});
  const [probeReport, setProbeReport] = useState<ConnectionReport | null>(
    initialState.probeReport,
  );
  const [probedFingerprint, setProbedFingerprint] = useState<string | null>(
    initialState.probedFingerprint,
  );
  const [probeError, setProbeError] = useState<UiErrorInfo | null>(null);
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [probing, setProbing] = useState(false);
  const [submitStage, setSubmitStage] = useState<SubmitStage>('idle');

  /** 恢复已有草稿或原目录失效回退配置时置为 true，防止把原配置静默转给其他唯一候选目录。 */
  const blockAutoSelectRef = useRef(Boolean(initialDraft));
  const mountedRef = useRef(true);
  const probeAbortRef = useRef<AbortController | null>(null);
  const probeSeqRef = useRef(0);
  const currentFingerprint = useMemo(() => buildConnectionInputFingerprint(values), [values]);
  const currentFingerprintRef = useRef(currentFingerprint);
  currentFingerprintRef.current = currentFingerprint;

  const currentSnapshot: DraftSnapshot = {
    values,
    nameEdited,
    autoSelectedCatalog,
    advancedOpen,
    step,
    probedFingerprint,
    probeReport,
  };
  const snapshotRef = useRef(currentSnapshot);
  snapshotRef.current = currentSnapshot;

  const isProbeFresh = Boolean(probeReport && probedFingerprint === currentFingerprint);
  const submitting = submitStage !== 'idle';

  // 按打开会话编号隔离查询，不向 queryFn 绑定卸载 signal，避免 StrictMode 模拟重挂取消并重发首轮目录请求；
  // 关闭重开时 openSession 递增发起新请求，旧会话迟到响应不会覆盖当前会话。
  const catalogsQuery = useQuery({
    queryKey: buildDataCatalogsQueryKey(queryScope, openSession),
    staleTime: 0,
    gcTime: 1_000,
    queryFn: () => listDataCatalogs(requestClient),
  });

  const metadataServicesQuery = useQuery({
    queryKey: buildMetadataServicesQueryKey(queryScope),
    enabled: advancedOpen || Boolean(values.metadataService.trim()),
    queryFn: () => listMetadataServices(requestClient),
  });

  const isCatalogFresh = catalogsQuery.isSuccess && !catalogsQuery.isFetching;
  const availableCatalogs = useMemo(
    () => (isCatalogFresh ? (catalogsQuery.data?.items ?? []) : []),
    [catalogsQuery.data?.items, isCatalogFresh],
  );
  const isSelectedCatalogAvailable = Boolean(
    isCatalogFresh && values.catalog && availableCatalogs.includes(values.catalog),
  );

  const abortActiveProbe = useCallback(() => {
    probeSeqRef.current += 1;
    if (probeAbortRef.current) {
      probeAbortRef.current.abort();
      probeAbortRef.current = null;
    }
    setProbing(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortActiveProbe();
    };
  }, [abortActiveProbe]);

  const syncDraft = useCallback(
    (overrides?: Partial<DraftSnapshot>) => {
      const next: DraftSnapshot = { ...snapshotRef.current, ...overrides };
      snapshotRef.current = next;
      if (
        (!hasDraftInput(next.values) && !next.probeReport) ||
        isUnmodifiedSystemDefault(next)
      ) {
        onDraftChange(null);
        return;
      }
      onDraftChange({
        values: next.values,
        nameEdited: next.nameEdited,
        advancedOpen: next.advancedOpen,
        step: next.step,
        probedFingerprint: next.probedFingerprint,
        probeReport: next.probeReport,
      });
    },
    [onDraftChange],
  );

  // 新鲜目录列表到达后校验当前选择：原目录失效时清空目录并退回配置；无草稿且仅一个候选时自动带出默认值
  useEffect(() => {
    if (!isCatalogFresh) {
      return;
    }

    if (values.catalog && !availableCatalogs.includes(values.catalog)) {
      abortActiveProbe();
      const unavailableCatalog = values.catalog;
      const nextValues: ConnectionDraftValues = {
        ...values,
        catalog: '',
        name: nameEdited ? values.name : '',
      };
      blockAutoSelectRef.current = true;
      setAutoSelectedCatalog(null);
      setValues(nextValues);
      setStep('configure');
      setProbeReport(null);
      setProbedFingerprint(null);
      setProbeError(null);
      setSubmitError(null);
      setFieldErrors((prev) => ({
        ...prev,
        catalog:
          availableCatalogs.length > 0
            ? `原 Iceberg Catalog“${unavailableCatalog}”已不可登记，请重新选择。`
            : `原 Iceberg Catalog“${unavailableCatalog}”已不可登记。`,
      }));
      idempotentKey.resetKey();
      syncDraft({
        values: nextValues,
        step: 'configure',
        autoSelectedCatalog: null,
        probedFingerprint: null,
        probeReport: null,
      });
      return;
    }

    if (!values.catalog && !blockAutoSelectRef.current && availableCatalogs.length === 1) {
      const onlyCatalog = availableCatalogs[0] ?? '';
      if (!onlyCatalog) {
        return;
      }
      const nextValues: ConnectionDraftValues = {
        ...values,
        catalog: onlyCatalog,
        name: nameEdited ? values.name : onlyCatalog,
      };
      setAutoSelectedCatalog(onlyCatalog);
      setValues(nextValues);
      setFieldErrors((prev) => {
        if (!prev.catalog && (!prev.name || nameEdited)) {
          return prev;
        }
        return {
          ...prev,
          catalog: undefined,
          name: nameEdited ? prev.name : undefined,
        };
      });
      // 若用户在目录加载期间已手填名称或高级项，保留其草稿并同步写入目录；纯系统默认值不落草稿
      if (nameEdited || hasAdvancedDraftValues(nextValues)) {
        syncDraft({ values: nextValues, autoSelectedCatalog: onlyCatalog });
      }
    }
  }, [
    abortActiveProbe,
    availableCatalogs,
    idempotentKey,
    isCatalogFresh,
    nameEdited,
    syncDraft,
    values,
  ]);

  function goToStep(nextStep: WizardStep): void {
    setStep(nextStep);
    syncDraft({ step: nextStep });
  }

  function handleRefreshCatalogs(): void {
    void catalogsQuery.refetch();
  }

  function handleSelectCatalog(nextCatalog: string | null): void {
    // 目录选项不包含空项，忽略组件内部或非候选触发的空值变更，防止误清已选目录和草稿
    if (
      !nextCatalog ||
      nextCatalog === values.catalog ||
      !availableCatalogs.includes(nextCatalog)
    ) {
      return;
    }
    if (probeAbortRef.current) {
      abortActiveProbe();
    }
    const nextValues: ConnectionDraftValues = {
      ...values,
      catalog: nextCatalog,
      name: nameEdited ? values.name : nextCatalog,
    };
    setAutoSelectedCatalog(null);
    setValues(nextValues);
    setFieldErrors((prev) => ({
      ...prev,
      catalog: undefined,
      name: !nameEdited ? undefined : prev.name,
    }));
    setProbeError(null);
    setSubmitError(null);
    syncDraft({ values: nextValues, step: 'configure', autoSelectedCatalog: null });
  }

  function updateField<K extends Exclude<keyof ConnectionDraftValues, 'catalog'>>(
    field: K,
    nextValue: string,
  ): void {
    if (nextValue === values[field]) {
      return;
    }
    // 修改任一配置后立即取消在途旧预检，防止旧回执覆盖新输入
    if (probeAbortRef.current) {
      abortActiveProbe();
    }
    const nextNameEdited = field === 'name' ? true : nameEdited;
    const nextValues: ConnectionDraftValues = {
      ...values,
      [field]: nextValue,
    };
    if (field === 'name' && !nameEdited) {
      setNameEdited(true);
    }
    setValues(nextValues);
    setFieldErrors((prev) => {
      const errorKey: keyof ConnectionFieldErrors =
        field === 'namespacesText' ? 'namespaces' : field;
      return prev[errorKey] ? { ...prev, [errorKey]: undefined } : prev;
    });
    setProbeError(null);
    setSubmitError(null);
    syncDraft({ values: nextValues, step: 'configure', nameEdited: nextNameEdited });
  }

  function handleDiscardDraft(): void {
    abortActiveProbe();
    const empty = createEmptyConnectionDraft();
    const defaultCatalog =
      isCatalogFresh && availableCatalogs.length === 1 ? (availableCatalogs[0] ?? null) : null;
    const nextValues: ConnectionDraftValues = defaultCatalog
      ? { ...empty, catalog: defaultCatalog, name: defaultCatalog }
      : empty;
    blockAutoSelectRef.current = false;
    setAutoSelectedCatalog(defaultCatalog);
    setNameEdited(false);
    setValues(nextValues);
    setAdvancedOpen(false);
    setStep('configure');
    setProbeReport(null);
    setProbedFingerprint(null);
    setFieldErrors({});
    setProbeError(null);
    setSubmitError(null);
    idempotentKey.resetKey();
    onDraftChange(null);
  }

  const catalogOptions = useMemo<SelectOption<string>[]>(
    () =>
      availableCatalogs.map((catalog) => ({
        value: catalog,
        label: catalog,
      })),
    [availableCatalogs],
  );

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
    if (values.metadataService && !items.some((item) => item.name === values.metadataService)) {
      options.push({
        value: values.metadataService,
        label: values.metadataService,
        description: '上次选择的元数据服务',
      });
    }
    return options;
  }, [metadataServicesQuery.data?.items, values.metadataService]);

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

  async function handleRunProbe(): Promise<void> {
    if (probing || submitting || !isCatalogFresh) {
      return;
    }

    const clientErrors = validateConnectionDraft(values, { requireCatalog: true });
    if (!clientErrors.catalog && !isSelectedCatalogAvailable) {
      clientErrors.catalog = '请选择一个当前可登记的 Iceberg Catalog。';
    }
    if (Object.keys(clientErrors).length > 0) {
      setFieldErrors(clientErrors);
      setProbeError(null);
      if (hasAdvancedFieldErrors(clientErrors)) {
        setAdvancedOpen(true);
      }
      setStep('configure');
      return;
    }

    abortActiveProbe();
    const controller = new AbortController();
    probeAbortRef.current = controller;
    const seq = ++probeSeqRef.current;
    const input = buildConnectionInput(values);
    const fingerprint = JSON.stringify(input);

    setProbing(true);
    setFieldErrors({});
    setProbeError(null);
    setSubmitError(null);

    try {
      const report = await previewDataConnection(requestClient, input, controller.signal);
      if (
        !mountedRef.current ||
        seq !== probeSeqRef.current ||
        currentFingerprintRef.current !== fingerprint
      ) {
        return;
      }
      setProbeReport(report);
      setProbedFingerprint(fingerprint);
      setStep('preview');
      syncDraft({
        step: 'preview',
        probedFingerprint: fingerprint,
        probeReport: report,
      });
    } catch (error: unknown) {
      if (!mountedRef.current || seq !== probeSeqRef.current || isAbortOrStaleError(error)) {
        return;
      }
      const parsed = toUiError(error, '预检连接失败，请核对配置后重试。');
      const serverFieldErrors = extractConnectionFieldErrors(error);
      setFieldErrors(serverFieldErrors);
      setProbeError(parsed);
      if (hasAdvancedFieldErrors(serverFieldErrors)) {
        setAdvancedOpen(true);
      }
      if (Object.keys(serverFieldErrors).length > 0) {
        setStep('configure');
      }
    } finally {
      if (mountedRef.current && seq === probeSeqRef.current) {
        probeAbortRef.current = null;
        setProbing(false);
      }
    }
  }

  async function handleRegister(): Promise<void> {
    if (
      submitting ||
      probing ||
      !isCatalogFresh ||
      !isSelectedCatalogAvailable ||
      !isProbeFresh ||
      !probeReport ||
      !probeReport.canEnable
    ) {
      return;
    }

    const input = buildConnectionInput(values);
    const key = idempotentKey.resolveKey(
      JSON.stringify({ op: 'data-connection:create', input }),
    );

    setSubmitStage('creating');
    setSubmitError(null);
    setFieldErrors({});

    let receipt: ChangeReceipt;
    try {
      receipt = await createDataConnection(requestClient, input, {
        idempotencyKey: key,
      });
    } catch (error: unknown) {
      if (!mountedRef.current) {
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        setSubmitStage('idle');
        return;
      }
      const parsed = toUiError(error, '登记数据连接失败，请稍后重试。');
      const serverFieldErrors = extractConnectionFieldErrors(error);
      setSubmitError(parsed);
      setFieldErrors(serverFieldErrors);
      if (Object.keys(serverFieldErrors).length > 0) {
        if (hasAdvancedFieldErrors(serverFieldErrors)) {
          setAdvancedOpen(true);
        }
        setStep('configure');
      }
      setSubmitStage('idle');
      return;
    }

    // 已成功落库，重置幂等键并读取详情以展示服务端复测后的真实状态
    idempotentKey.resetKey();
    if (!mountedRef.current) {
      return;
    }
    setSubmitStage('loading-detail');

    let detail: DataConnectionDetailRecord | null = null;
    try {
      detail = await getDataConnection(requestClient, receipt.id, {
        domain: activeDomainId,
      });
    } catch {
      // 落库已成功，即使紧随其后的详情读取瞬时失败，也由页面选中并继续可恢复加载
      detail = null;
    }

    if (!mountedRef.current) {
      return;
    }
    setSubmitStage('idle');
    onDraftChange(null);
    await onRegistered(detail, receipt);
  }

  const catalogsError =
    !catalogsQuery.isFetching &&
    catalogsQuery.error &&
    !shouldIgnoreReadError(catalogsQuery.error)
      ? toUiError(catalogsQuery.error, '无法读取可登记的 Iceberg Catalog 清单，请稍后重试。')
      : null;

  const metadataServicesError =
    metadataServicesQuery.error && !shouldIgnoreReadError(metadataServicesQuery.error)
      ? toUiError(metadataServicesQuery.error, '无法读取元数据服务清单。')
      : null;

  const catalogsLoading = !isCatalogFresh && !catalogsError;
  const noCatalogAvailable = isCatalogFresh && availableCatalogs.length === 0;
  const showDiscardDraft =
    (hasDraftInput(values) || Boolean(probeReport)) &&
    !isUnmodifiedSystemDefault(currentSnapshot);

  const parsedPreviewNamespaces = useMemo(
    () => parseNamespacesInput(values.namespacesText),
    [values.namespacesText],
  );

  const catalogsErrorNotice = catalogsError ? (
    <ErrorNotice
      message={catalogsError.message}
      requestId={catalogsError.requestId ?? undefined}
      action={
        <Button
          kind="secondary"
          size="sm"
          icon={IconRefresh}
          onClick={handleRefreshCatalogs}
        >
          重试
        </Button>
      }
    />
  ) : null;

  const actionErrorNotices = (
    <>
      {probeError && (
        <ErrorNotice
          message={probeError.message}
          requestId={probeError.requestId ?? undefined}
        />
      )}
      {submitError && (
        <ErrorNotice
          message={submitError.message}
          requestId={submitError.requestId ?? undefined}
        />
      )}
    </>
  );

  const footer =
    step === 'configure' ? (
      <div className={styles.dialogFooterSplit}>
        <div className={styles.dialogFooterLeft}>
          {showDiscardDraft && (
            <Button
              kind="ghost"
              size="sm"
              disabled={probing || submitting}
              onClick={handleDiscardDraft}
            >
              清空草稿
            </Button>
          )}
        </div>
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
            loading={probing}
            disabled={submitting || !isCatalogFresh || noCatalogAvailable}
            onClick={() => {
              void handleRunProbe();
            }}
          >
            {probing ? '正在检测…' : '检测配置'}
          </Button>
        </div>
      </div>
    ) : (
      <div className={styles.dialogFooterSplit}>
        <div className={styles.dialogFooterLeft}>
          <Button
            kind="secondary"
            disabled={probing || submitting}
            onClick={() => goToStep('configure')}
          >
            上一步
          </Button>
        </div>
        <div className={styles.dialogFooterActions}>
          <Button
            kind="secondary"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>

          {probeReport?.canEnable ? (
            <>
              <Button
                kind="secondary"
                icon={IconRefresh}
                loading={probing}
                disabled={submitting || !isCatalogFresh || !isSelectedCatalogAvailable}
                onClick={() => {
                  void handleRunProbe();
                }}
              >
                重新检测
              </Button>
              <Button
                kind="primary"
                loading={submitting}
                disabled={
                  probing ||
                  !isCatalogFresh ||
                  !isSelectedCatalogAvailable ||
                  !isProbeFresh
                }
                onClick={() => {
                  void handleRegister();
                }}
              >
                {submitStage === 'loading-detail'
                  ? '正在读取状态…'
                  : submitStage === 'creating'
                    ? '正在登记并复测…'
                    : '确认登记'}
              </Button>
            </>
          ) : (
            <Button
              kind="primary"
              icon={IconRefresh}
              loading={probing}
              disabled={submitting || !isCatalogFresh || !isSelectedCatalogAvailable}
              onClick={() => {
                void handleRunProbe();
              }}
            >
              {probing ? '正在检测…' : '重新检测'}
            </Button>
          )}
        </div>
      </div>
    );

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (submitting) {
          return;
        }
        onOpenChange(nextOpen);
      }}
      title="登记数据连接"
      size="lg"
      closeLabel="关闭登记数据连接向导"
      footer={footer}
    >
      <div className={styles.wizardContainer}>
        <nav aria-label="登记步骤" className={styles.wizardStepBar}>
          <button
            type="button"
            className={cx(
              styles.wizardStepBtn,
              step === 'configure' && styles.wizardStepBtnActive,
              step === 'preview' && styles.wizardStepBtnDone,
            )}
            aria-current={step === 'configure' ? 'step' : undefined}
            disabled={submitting}
            onClick={() => goToStep('configure')}
          >
            <span className={styles.wizardStepIndex} aria-hidden="true">
              {step === 'preview' ? <IconCheck size={12} /> : '1'}
            </span>
            <span>配置连接</span>
          </button>

          <button
            type="button"
            className={cx(
              styles.wizardStepBtn,
              step === 'preview' && styles.wizardStepBtnActive,
            )}
            aria-current={step === 'preview' ? 'step' : undefined}
            disabled={!isProbeFresh || !isCatalogFresh || !isSelectedCatalogAvailable || submitting}
            onClick={() => {
              if (isProbeFresh && isCatalogFresh && isSelectedCatalogAvailable) {
                goToStep('preview');
              }
            }}
          >
            <span className={styles.wizardStepIndex} aria-hidden="true">
              2
            </span>
            <span>检测结论与登记</span>
          </button>
        </nav>

        {step === 'configure' ? (
          <div className={styles.formStack}>
            {catalogsErrorNotice}
            {actionErrorNotices}

            <div className={styles.fieldGroup}>
              <div className={styles.readonlyField}>
                <span className={styles.readonlyLabel}>Doris 查询地址</span>
                <span className={styles.readonlyPlainValue}>由平台部署配置提供</span>
              </div>

              <Select
                name="catalog"
                label="Iceberg Catalog 名（必填）"
                required
                placeholder={
                  catalogsLoading
                    ? '正在加载可登记的 Iceberg Catalog…'
                    : '请选择 Doris 中已有的 Iceberg Catalog'
                }
                options={catalogOptions}
                value={isSelectedCatalogAvailable ? values.catalog : null}
                onValueChange={handleSelectCatalog}
                error={fieldErrors.catalog}
                disabled={probing || submitting || catalogsLoading || noCatalogAvailable}
              />

              {noCatalogAvailable && (
                <div className={styles.inlineHintRow}>
                  <p className={styles.mutedNote}>暂无可登记的 Iceberg Catalog</p>
                  <Button
                    kind="secondary"
                    size="sm"
                    icon={IconRefresh}
                    loading={catalogsQuery.isFetching}
                    onClick={handleRefreshCatalogs}
                  >
                    刷新列表
                  </Button>
                </div>
              )}

              <Input
                name="name"
                label="连接名称（必填）"
                required
                value={values.name}
                onChange={(event) => updateField('name', event.target.value)}
                error={fieldErrors.name}
                placeholder="请输入连接显示名称"
                disabled={probing || submitting}
              />
            </div>

            <div className={styles.advancedSection}>
              <button
                type="button"
                className={styles.advancedToggle}
                aria-expanded={advancedOpen}
                onClick={() => {
                  const nextOpen = !advancedOpen;
                  setAdvancedOpen(nextOpen);
                  syncDraft({ advancedOpen: nextOpen });
                }}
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
                    disabled={probing || submitting}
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
                    hint="留空涵盖全部命名空间"
                    disabled={probing || submitting}
                  />

                  <div className={styles.fieldSubBlock}>
                    <Select
                      name="metadataService"
                      label="元数据服务"
                      placeholder={
                        metadataServicesQuery.isPending
                          ? '正在读取已登记服务…'
                          : '不使用元数据服务'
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
                      disabled={probing || submitting || metadataServicesQuery.isPending}
                    />
                    {!values.metadataService.trim() &&
                      metadataServicesQuery.isSuccess &&
                      (metadataServicesQuery.data?.items.length ?? 0) === 0 && (
                        <p className={styles.fieldCaption}>暂无已登记的元数据服务。</p>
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
          </div>
        ) : (
          <div className={styles.formStack}>
            <dl className={styles.previewConfigSummary} aria-label="本次检测配置">
              <div className={styles.summaryPair}>
                <dt>连接名称</dt>
                <dd>{values.name.trim()}</dd>
              </div>
              <div className={styles.summaryPair}>
                <dt>Doris 查询地址</dt>
                <dd>由平台部署配置提供</dd>
              </div>
              <div className={styles.summaryPair}>
                <dt>Iceberg Catalog 名</dt>
                <dd className={styles.monoText}>{values.catalog.trim()}</dd>
              </div>
              {values.sourceTimezone.trim() && (
                <div className={styles.summaryPair}>
                  <dt>源端时区</dt>
                  <dd className={styles.monoText}>{values.sourceTimezone.trim()}</dd>
                </div>
              )}
              {parsedPreviewNamespaces.length > 0 && (
                <div className={styles.summaryPair}>
                  <dt>命名空间</dt>
                  <dd className={styles.monoText}>{parsedPreviewNamespaces.join('、')}</dd>
                </div>
              )}
              {values.metadataService.trim() && (
                <div className={styles.summaryPair}>
                  <dt>元数据服务</dt>
                  <dd className={styles.monoText}>{values.metadataService.trim()}</dd>
                </div>
              )}
            </dl>

            {catalogsErrorNotice}

            {catalogsLoading && (
              <div role="status" className={styles.statusNotice}>
                正在核对可登记的 Iceberg Catalog…
              </div>
            )}

            {actionErrorNotices}

            {probing ? (
              <div role="status" className={styles.statusNotice}>
                正在重新预检当前配置…
              </div>
            ) : isProbeFresh && probeReport ? (
              <ConnectionReportPanel
                report={probeReport}
                mode="preview"
                isAdmin
              />
            ) : (
              <div className={styles.statusNotice}>
                配置已修改，请重新检测当前配置后再登记。
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
