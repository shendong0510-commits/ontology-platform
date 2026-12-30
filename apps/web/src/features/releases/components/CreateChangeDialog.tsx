// 新建改动单弹窗：默认沿用当前可写分组或首个可写分组作为主分组，提交期间锁定输入并按导航快照防后退误选。
import { useQueryClient } from '@tanstack/react-query';
import {
  type FormEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import {
  canOpenChangeInDomain,
  createChange,
  getDefaultMainDomainId,
  getEditableChangeDomains,
  invalidateChangeQueries,
} from '../../../shared/api/changes';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { EmptyState } from '../../../shared/ui/EmptyState';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { Input, Textarea } from '../../../shared/ui/Input';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import { useToast } from '../../../shared/ui/Toast';
import styles from './CreateChangeDialog.module.css';

export interface CreateChangeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (changeId: string) => void;
}

/** 渲染新建草稿改动单弹窗，仅展示当前成员具备 change.open 权限的具体分组。 */
export function CreateChangeDialog({
  open,
  onOpenChange,
  onCreated,
}: CreateChangeDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { show } = useToast();
  const idempotentKey = useIdempotentKey();

  const editableDomains = useMemo(() => getEditableChangeDomains(session), [session]);
  const defaultMainDomainId = useMemo(() => {
    if (workspace.activeDomain && canOpenChangeInDomain(workspace.activeDomain)) {
      return workspace.activeDomain.id;
    }
    return getDefaultMainDomainId(session);
  }, [workspace.activeDomain, session]);

  const domainOptions = useMemo<SelectOption<string>[]>(
    () => editableDomains.map((domain) => ({ value: domain.id, label: domain.name })),
    [editableDomains],
  );

  const routeSnapshot = `${location.key}|${location.pathname}|${location.search}`;

  const [title, setTitle] = useState('');
  const [mainDomainId, setMainDomainId] = useState<string | null>(defaultMainDomainId);
  const [description, setDescription] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const formId = useId();
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const isMountedRef = useRef(true);
  const latestOpenRef = useRef(open);
  const latestRouteRef = useRef(routeSnapshot);
  const openSessionRef = useRef<{ routeSnapshot: string; seq: number } | null>(null);
  const openSeqRef = useRef(0);
  const submitSeqRef = useRef(0);

  const resetForm = useCallback(() => {
    setTitle('');
    setDescription('');
    setMainDomainId(defaultMainDomainId);
    setFieldErrors({});
    setSubmitError(null);
    setIsSubmitting(false);
    idempotentKey.resetKey();
  }, [defaultMainDomainId, idempotentKey]);

  useLayoutEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    latestOpenRef.current = open;
    latestRouteRef.current = routeSnapshot;
    if (open && !openSessionRef.current) {
      openSeqRef.current += 1;
      openSessionRef.current = {
        routeSnapshot,
        seq: openSeqRef.current,
      };
    }
  }, [open, routeSnapshot]);

  // 打开时自动聚焦标题输入（独立 effect，确保开发严格模式下重跑也能稳定聚焦）
  useEffect(() => {
    if (!open) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      titleInputRef.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [open]);

  // 打开期间若发生浏览器后退/前进或地址查询参数变化，立即关闭旧弹窗并清掉提交态
  useEffect(() => {
    if (!open) {
      if (openSessionRef.current) {
        openSessionRef.current = null;
        submitSeqRef.current += 1;
        resetForm();
      } else {
        setMainDomainId(defaultMainDomainId);
      }
      return;
    }

    if (openSessionRef.current && openSessionRef.current.routeSnapshot !== routeSnapshot) {
      openSessionRef.current = null;
      submitSeqRef.current += 1;
      resetForm();
      onOpenChange(false);
      return;
    }

    setMainDomainId((prev) =>
      prev && editableDomains.some((domain) => domain.id === prev) ? prev : defaultMainDomainId,
    );
  }, [open, routeSnapshot, editableDomains, defaultMainDomainId, onOpenChange, resetForm]);

  function handleOpenChange(nextOpen: boolean): void {
    if (!nextOpen) {
      if (isSubmitting) {
        return;
      }
      openSessionRef.current = null;
      resetForm();
    }
    onOpenChange(nextOpen);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (isSubmitting) {
      return;
    }

    const trimmedTitle = title.trim();
    const trimmedDescription = description.trim();
    const nextErrors: Record<string, string> = {};

    if (!trimmedTitle) {
      nextErrors.title = '请填写改动单标题。';
    }
    if (!mainDomainId || !editableDomains.some((domain) => domain.id === mainDomainId)) {
      nextErrors.mainDomainId = '请选择一个有开单权限的分组作为主分组。';
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      setSubmitError(null);
      return;
    }

    const targetMainDomainId = mainDomainId as string;
    const capturedScopeKey = activeChange.scopeKey;
    const capturedRouteSnapshot = routeSnapshot;
    const capturedOpenSeq = openSessionRef.current?.seq ?? 0;
    const capturedSubmitSeq = submitSeqRef.current + 1;
    submitSeqRef.current = capturedSubmitSeq;
    const capturedQueryScope = workspace.queryScope;
    const key = idempotentKey.resolveKey(
      `${targetMainDomainId}|${trimmedTitle}|${trimmedDescription}`,
    );

    setIsSubmitting(true);
    setFieldErrors({});
    setSubmitError(null);

    try {
      const receipt = await createChange(
        requestClient,
        {
          title: trimmedTitle,
          mainDomainId: targetMainDomainId,
          description: trimmedDescription || undefined,
        },
        { idempotencyKey: key },
      );

      idempotentKey.resetKey();
      void invalidateChangeQueries(queryClient, capturedQueryScope, {
        includeList: true,
        includeDetail: false,
        includeTransferCandidates: false,
      });

      // 异步创建期间若已后退、跳页、关闭或切换上下文，绝不覆盖当前地址或误选新单
      if (
        !isMountedRef.current ||
        !latestOpenRef.current ||
        openSessionRef.current?.seq !== capturedOpenSeq ||
        latestRouteRef.current !== capturedRouteSnapshot ||
        !activeChange.isScopeCurrent(capturedScopeKey)
      ) {
        return;
      }

      openSessionRef.current = null;
      resetForm();
      onOpenChange(false);
      onCreated?.(receipt.id);
      activeChange.selectChangeIfScopeCurrent(receipt.id, capturedScopeKey);
      show({
        title: `已创建改动单「${trimmedTitle}」`,
        tone: 'ok',
      });
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught)) {
        return;
      }
      if (
        !isMountedRef.current ||
        !latestOpenRef.current ||
        openSessionRef.current?.seq !== capturedOpenSeq ||
        latestRouteRef.current !== capturedRouteSnapshot ||
        !activeChange.isScopeCurrent(capturedScopeKey)
      ) {
        return;
      }
      const uiError = toUiError(caught, '创建改动单失败，请检查输入后重试。');
      if (Object.keys(uiError.fieldErrors).length > 0) {
        setFieldErrors(uiError.fieldErrors);
      }
      setSubmitError({
        message: uiError.message,
        requestId: uiError.requestId,
      });
    } finally {
      if (isMountedRef.current && submitSeqRef.current === capturedSubmitSeq) {
        setIsSubmitting(false);
      }
    }
  }

  if (editableDomains.length === 0) {
    return (
      <Dialog
        open={open}
        onOpenChange={handleOpenChange}
        title="新建改动单"
        size="sm"
        closeLabel="关闭新建改动单"
      >
        <EmptyState
          message={
            session.member.isAdmin
              ? '还没有可用于开单的具体分组，请先创建分组。'
              : '当前没有可用于新建改动单的分组。'
          }
          action={
            session.member.isAdmin ? (
              <Button
                kind="primary"
                onClick={() => {
                  onOpenChange(false);
                  void navigate(workspace.buildPathWithDomain('/domains'));
                }}
              >
                前往创建分组
              </Button>
            ) : undefined
          }
        />
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={handleOpenChange}
      title="新建改动单"
      size="md"
      closeLabel="关闭新建改动单"
      footer={
        <div className={styles.footer}>
          <Button
            kind="secondary"
            disabled={isSubmitting}
            onClick={() => handleOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            kind="primary"
            loading={isSubmitting}
            data-testid="create-change-submit"
          >
            {isSubmitting ? '正在创建…' : '创建并进入草稿'}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        className={styles.form}
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        noValidate
      >
        {submitError && (
          <ErrorNotice
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
          />
        )}

        <Input
          ref={titleInputRef}
          name="title"
          label="标题"
          required
          disabled={isSubmitting}
          value={title}
          error={fieldErrors.title}
          onChange={(event) => {
            setTitle(event.target.value);
            if (fieldErrors.title) {
              setFieldErrors((prev) => ({ ...prev, title: '' }));
            }
          }}
        />

        <Select
          name="mainDomainId"
          label="主分组"
          required
          disabled={isSubmitting}
          options={domainOptions}
          value={mainDomainId}
          error={fieldErrors.mainDomainId}
          onValueChange={(nextValue) => {
            setMainDomainId(nextValue);
            if (fieldErrors.mainDomainId) {
              setFieldErrors((prev) => ({ ...prev, mainDomainId: '' }));
            }
          }}
        />

        <Textarea
          name="description"
          label="说明（选填）"
          disabled={isSubmitting}
          rows={3}
          value={description}
          error={fieldErrors.description}
          onChange={(event) => {
            setDescription(event.target.value);
            if (fieldErrors.description) {
              setFieldErrors((prev) => ({ ...prev, description: '' }));
            }
          }}
        />
      </form>
    </Dialog>
  );
}
