// 消费应用客户端管理面板：分页展示已登记客户端，管理员可登记新客户端与确认移除。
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
  type ConsumerClient,
  type ConsumerPurpose,
  registerConsumerClient,
  removeConsumerClient,
} from '../../../shared/api/consumers';
import { isAbortOrStaleError, StaleSessionResponseError } from '../../../shared/api/requests';
import {
  Button,
  Dialog,
  EmptyState,
  ErrorNotice,
  IconCheck,
  IconCopy,
  IconPlus,
  Input,
  Select,
  type SelectOption,
  useToast,
} from '../../../shared/ui';
import { copyToClipboard, formatConsumerPurpose } from '../model/consumerValidation';
import styles from '../ConsumerAppsPage.module.css';

export interface ConsumerClientsPanelProps {
  app: Consumer;
  canManage: boolean;
  clients: readonly ConsumerClient[];
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  latestEtag: string | null;
  onRetry: () => void;
  onLoadMore: () => void;
  onMutated: (options?: {
    removedClientId?: string;
    ack?: { revision: number; etag: string };
  }) => void;
  onReloadConflict: () => void;
}

const PURPOSE_OPTIONS: readonly SelectOption<ConsumerPurpose>[] = [
  { value: 'app_read', label: formatConsumerPurpose('app_read') },
  { value: 'agent_read', label: formatConsumerPurpose('agent_read') },
  { value: 'submit', label: formatConsumerPurpose('submit') },
];

/** 渲染已登记客户端列表、登记弹窗与移除确认弹窗。 */
export function ConsumerClientsPanel({
  app,
  canManage,
  clients,
  isLoading,
  isError,
  error,
  hasNextPage,
  isFetchingNextPage,
  latestEtag,
  onRetry,
  onLoadMore,
  onMutated,
  onReloadConflict,
}: ConsumerClientsPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const { show: showToast } = useToast();
  const showConflictToast = useVersionConflictToast();
  const registerKey = useIdempotentKey();
  const removeKey = useIdempotentKey();
  const registerFormId = useId();
  const copyTimerRef = useRef<number | null>(null);

  const [registerOpen, setRegisterOpen] = useState(false);
  const [registerBaseEtag, setRegisterBaseEtag] = useState<string | null>(null);
  const [clientIdInput, setClientIdInput] = useState('');
  const [purposeInput, setPurposeInput] = useState<ConsumerPurpose>('app_read');
  const [registerFieldErrors, setRegisterFieldErrors] = useState<Record<string, string>>({});
  const [registerError, setRegisterError] = useState<{
    message: string;
    requestId: string | null;
    isConflict: boolean;
  } | null>(null);
  const [registerStaleNotice, setRegisterStaleNotice] = useState<string | null>(null);
  const [registering, setRegistering] = useState(false);

  const [removingTarget, setRemovingTarget] = useState<{
    client: ConsumerClient;
    etag: string | null;
  } | null>(null);
  const [removeError, setRemoveError] = useState<{
    message: string;
    requestId: string | null;
    isConflict: boolean;
  } | null>(null);
  const [removeStaleNotice, setRemoveStaleNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    setRegisterOpen(false);
    setRegisterBaseEtag(null);
    setRemovingTarget(null);
    setRegisterError(null);
    setRegisterStaleNotice(null);
    setRemoveError(null);
    setRemoveStaleNotice(null);
    registerKey.resetKey();
    removeKey.resetKey();
  }, [app.id, registerKey, removeKey]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  async function handleCopyId(id: string): Promise<void> {
    const ok = await copyToClipboard(id);
    if (!ok) {
      showToast({ title: '复制失败，请手动复制登记编号', tone: 'warn' });
      return;
    }
    setCopiedId(id);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId((prev) => (prev === id ? null : prev));
      copyTimerRef.current = null;
    }, 1800);
  }

  function openRegisterDialog(): void {
    setClientIdInput('');
    setPurposeInput('app_read');
    setRegisterFieldErrors({});
    setRegisterError(null);
    setRegisterStaleNotice(null);
    setRegisterBaseEtag(latestEtag);
    registerKey.resetKey();
    setRegisterOpen(true);
  }

  async function handleRegisterSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (registering) {
      return;
    }

    const trimmedClientId = clientIdInput.trim();
    if (!trimmedClientId) {
      setRegisterFieldErrors({ clientId: '请输入外部客户端 ID。' });
      return;
    }
    if (!registerBaseEtag) {
      setRegisterError({
        message: '应用修订尚未就绪，请重新载入后再登记。',
        requestId: null,
        isConflict: true,
      });
      return;
    }

    setRegisterFieldErrors({});
    setRegisterError(null);
    setRegisterStaleNotice(null);
    setRegistering(true);

    try {
      const payload = { clientId: trimmedClientId, purpose: purposeInput };
      const key = registerKey.resolveKey(
        JSON.stringify({ appId: app.id, etag: registerBaseEtag, payload }),
      );
      const result = await registerConsumerClient(requestClient, app.id, payload, {
        etag: registerBaseEtag,
        idempotencyKey: key,
      });
      registerKey.resetKey();
      setRegisterOpen(false);
      showToast({ title: `已登记客户端 ${trimmedClientId}`, tone: 'ok' });
      onMutated({ ack: { revision: result.receipt.revision, etag: result.etag } });
    } catch (err: unknown) {
      const conflict = getVersionConflictInfo(err);
      if (conflict) {
        showConflictToast(conflict, onReloadConflict);
        setRegisterError({
          message: conflict.message,
          requestId: conflict.requestId,
          isConflict: true,
        });
        return;
      }

      if (err instanceof StaleSessionResponseError) {
        setRegisterStaleNotice('会话或权限已刷新，正在重新读取最新客户端列表，请核对当前结果。');
        onReloadConflict();
        return;
      }

      if (isAbortOrStaleError(err)) {
        return;
      }

      const parsed = toUiError(err, '登记客户端失败。');
      setRegisterFieldErrors(parsed.fieldErrors);
      setRegisterError({
        message: parsed.message,
        requestId: parsed.requestId,
        isConflict: false,
      });
    } finally {
      setRegistering(false);
    }
  }

  async function handleConfirmRemove(): Promise<void> {
    if (!removingTarget || removing) {
      return;
    }
    if (!removingTarget.etag) {
      setRemoveError({
        message: '应用修订尚未就绪，请重新载入后再操作。',
        requestId: null,
        isConflict: true,
      });
      return;
    }

    setRemoveError(null);
    setRemoveStaleNotice(null);
    setRemoving(true);
    const { client: target, etag: lockedEtag } = removingTarget;

    try {
      const key = removeKey.resolveKey(
        JSON.stringify({ appId: app.id, etag: lockedEtag, clientRegId: target.id }),
      );
      const result = await removeConsumerClient(requestClient, app.id, target.id, {
        etag: lockedEtag,
        idempotencyKey: key,
      });
      removeKey.resetKey();
      setRemovingTarget(null);
      showToast({ title: `已移除客户端 ${target.clientId}`, tone: 'ok' });
      onMutated({
        removedClientId: target.id,
        ack: { revision: result.receipt.revision, etag: result.etag },
      });
    } catch (err: unknown) {
      const conflict = getVersionConflictInfo(err);
      if (conflict) {
        showConflictToast(conflict, onReloadConflict);
        setRemoveError({
          message: conflict.message,
          requestId: conflict.requestId,
          isConflict: true,
        });
        return;
      }

      if (err instanceof StaleSessionResponseError) {
        setRemoveStaleNotice('会话或权限已刷新，正在重新读取最新客户端列表，请核对当前结果。');
        onReloadConflict();
        return;
      }

      if (isAbortOrStaleError(err)) {
        return;
      }

      const parsed = toUiError(err, '移除客户端失败。');
      setRemoveError({
        message: parsed.message,
        requestId: parsed.requestId,
        isConflict: false,
      });
    } finally {
      setRemoving(false);
    }
  }

  if (isError) {
    const parsed = toUiError(error, '客户端列表加载失败。');
    return (
      <ErrorNotice
        message={parsed.message}
        requestId={parsed.requestId ?? undefined}
        action={
          <Button size="sm" onClick={onRetry}>
            重试
          </Button>
        }
      />
    );
  }

  return (
    <div className={styles.sectionBlock}>
      {canManage && clients.length > 0 && (
        <div className={styles.sectionToolbar}>
          <div className={styles.toolbarSpacer} />
          <Button kind="primary" size="sm" icon={IconPlus} onClick={openRegisterDialog}>
            登记客户端
          </Button>
        </div>
      )}

      {isLoading ? (
        <div role="status" className={styles.loadingState}>
          正在加载客户端…
        </div>
      ) : clients.length === 0 ? (
        <EmptyState
          message="尚未登记客户端。"
          action={
            canManage ? (
              <Button kind="primary" size="sm" icon={IconPlus} onClick={openRegisterDialog}>
                登记客户端
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">外部客户端 ID</th>
                <th scope="col">用途</th>
                <th scope="col">登记编号</th>
                <th scope="col">签发方</th>
                {canManage && (
                  <th scope="col" className={styles.actionsCol}>
                    操作
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {clients.map((client) => (
                <tr key={client.id}>
                  <td>
                    <code className={styles.monoStrong}>{client.clientId}</code>
                  </td>
                  <td>{formatConsumerPurpose(client.purpose)}</td>
                  <td>
                    <div className={styles.inlineCopyCell}>
                      <code className={styles.monoMuted}>{client.id}</code>
                      <Button
                        size="sm"
                        kind="ghost"
                        icon={copiedId === client.id ? IconCheck : IconCopy}
                        aria-label={`复制登记编号 ${client.id}`}
                        onClick={() => {
                          void handleCopyId(client.id);
                        }}
                      />
                    </div>
                  </td>
                  <td>
                    <code className={styles.monoWrap}>{client.issuer}</code>
                  </td>
                  {canManage && (
                    <td className={styles.actionsCell}>
                      <Button
                        size="sm"
                        kind="ghost"
                        onClick={() => {
                          setRemoveError(null);
                          setRemoveStaleNotice(null);
                          removeKey.resetKey();
                          setRemovingTarget({ client, etag: latestEtag });
                        }}
                      >
                        移除
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {hasNextPage && (
        <div className={styles.loadMoreBar}>
          <Button size="sm" kind="secondary" loading={isFetchingNextPage} onClick={onLoadMore}>
            加载更多客户端
          </Button>
        </div>
      )}

      <Dialog
        open={registerOpen}
        onOpenChange={(nextOpen) => {
          if (!registering) {
            setRegisterOpen(nextOpen);
          }
        }}
        title="登记客户端"
        size="sm"
        footer={
          <>
            <Button
              kind="secondary"
              disabled={registering}
              onClick={() => setRegisterOpen(false)}
            >
              取消
            </Button>
            <Button type="submit" form={registerFormId} kind="primary" loading={registering}>
              登记
            </Button>
          </>
        }
      >
        <form
          id={registerFormId}
          className={styles.dialogForm}
          onSubmit={(event) => {
            void handleRegisterSubmit(event);
          }}
          noValidate
        >
          {registerStaleNotice && (
            <div role="status" className={styles.staleNotice}>
              <span>{registerStaleNotice}</span>
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  onReloadConflict();
                  setRegisterOpen(false);
                }}
              >
                关闭并核对
              </Button>
            </div>
          )}

          {registerError && (
            <ErrorNotice
              message={registerError.message}
              requestId={registerError.requestId ?? undefined}
              action={
                registerError.isConflict ? (
                  <Button
                    size="sm"
                    onClick={() => {
                      onReloadConflict();
                      setRegisterOpen(false);
                    }}
                  >
                    重新载入
                  </Button>
                ) : undefined
              }
            />
          )}

          <Input
            label="外部客户端 ID"
            placeholder="身份服务中的 client_id"
            monospace
            required
            value={clientIdInput}
            error={registerFieldErrors.clientId}
            disabled={registering}
            autoComplete="off"
            onChange={(event) => {
              setRegisterFieldErrors((prev) => {
                if (!('clientId' in prev)) {
                  return prev;
                }
                const next = { ...prev };
                delete next.clientId;
                return next;
              });
              setClientIdInput(event.target.value);
            }}
          />

          <Select
            label="用途"
            options={PURPOSE_OPTIONS}
            value={purposeInput}
            error={registerFieldErrors.purpose}
            disabled={registering}
            onValueChange={(nextValue) => {
              if (nextValue) {
                setPurposeInput(nextValue);
              }
            }}
          />
        </form>
      </Dialog>

      <Dialog
        open={Boolean(removingTarget)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !removing) {
            setRemovingTarget(null);
            setRemoveError(null);
            setRemoveStaleNotice(null);
            removeKey.resetKey();
          }
        }}
        title="确认移除客户端"
        size="sm"
        footer={
          <>
            <Button
              kind="secondary"
              disabled={removing}
              onClick={() => {
                setRemovingTarget(null);
                setRemoveError(null);
              }}
            >
              取消
            </Button>
            <Button
              kind="danger"
              loading={removing}
              onClick={() => {
                void handleConfirmRemove();
              }}
            >
              确认移除
            </Button>
          </>
        }
      >
        {removingTarget && (
          <div className={styles.confirmBody}>
            {removeStaleNotice && (
              <div role="status" className={styles.staleNotice}>
                <span>{removeStaleNotice}</span>
                <Button
                  size="sm"
                  kind="secondary"
                  onClick={() => {
                    onReloadConflict();
                    setRemovingTarget(null);
                  }}
                >
                  关闭并核对
                </Button>
              </div>
            )}
            {removeError && (
              <ErrorNotice
                message={removeError.message}
                requestId={removeError.requestId ?? undefined}
                action={
                  removeError.isConflict ? (
                    <Button
                      size="sm"
                      onClick={() => {
                        onReloadConflict();
                        setRemovingTarget(null);
                      }}
                    >
                      重新载入
                    </Button>
                  ) : undefined
                }
              />
            )}
            <dl className={styles.confirmMeta}>
              <div>
                <dt>外部客户端 ID</dt>
                <dd>
                  <code>{removingTarget.client.clientId}</code>
                </dd>
              </div>
              <div>
                <dt>用途</dt>
                <dd>{formatConsumerPurpose(removingTarget.client.purpose)}</dd>
              </div>
              <div>
                <dt>登记编号</dt>
                <dd>
                  <code>{removingTarget.client.id}</code>
                </dd>
              </div>
            </dl>
            <p className={styles.confirmConsequence}>移除后该客户端已签发的令牌立即失效。</p>
          </div>
        )}
      </Dialog>
    </div>
  );
}
