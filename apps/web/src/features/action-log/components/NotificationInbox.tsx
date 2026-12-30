// 站内通知收件箱组件：嵌入外壳通知弹窗，支持分页浏览、单条与全部已读及按平台相对路径授权跳转。
import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  invalidateNotificationQueries,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  type NotificationItem,
} from '../../../shared/api/actionHistory';
import {
  ApiProblemError,
  createIdempotencyKey,
  isAbortOrStaleError,
} from '../../../shared/api/requests';
import { Button, cx, EmptyState, ErrorNotice } from '../../../shared/ui';
import styles from '../ActionLogPage.module.css';
import {
  describeNotificationLinkKind,
  formatCompactTimestamp,
  formatFullTimestamp,
  parsePlatformNotificationLink,
  resolveNotificationRouteTarget,
} from '../model/actionHistoryModel';

export interface NotificationInboxProps {
  readonly open: boolean;
  readonly onClose: () => void;
}

const NOTIFICATIONS_PAGE_SIZE = 20;

interface InboxErrorInfo {
  readonly message: string;
  readonly requestId?: string;
}

function formatProblemMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiProblemError) {
    return err.problem.detail || err.problem.title || fallback;
  }
  return fallback;
}

/** 渲染当前身份的站内通知列表，身份或授权变化时清空旧态并中止在途请求，绝不把未知链接当外链打开。 */
export function NotificationInbox({ open, onClose }: NotificationInboxProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const scopeKey = `${session.member.id}:${session.authzGeneration}`;
  const businessTimezone = session.settings.businessTimezone;

  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<InboxErrorInfo | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [markingAll, setMarkingAll] = useState(false);
  const [markingIds, setMarkingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [openingId, setOpeningId] = useState<string | null>(null);

  const loadControllerRef = useRef<AbortController | null>(null);
  const actionControllerRef = useRef<AbortController | null>(null);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;

  const abortAll = useCallback(() => {
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    actionControllerRef.current?.abort();
    actionControllerRef.current = null;
  }, []);

  const loadFirstPage = useCallback(async () => {
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const expectedScope = activeScopeRef.current;

    setLoading(true);
    setLoadError(null);
    setActionError(null);

    try {
      const page = await listNotifications(
        requestClient,
        { pageSize: NOTIFICATIONS_PAGE_SIZE },
        controller.signal,
      );
      if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      setItems(page.items);
      setUnread(page.unread);
      setNextCursor(page.next);
      void invalidateNotificationQueries(queryClient);
    } catch (err: unknown) {
      if (isAbortOrStaleError(err) || controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      if (err instanceof ApiProblemError) {
        setLoadError({
          message: err.problem.detail || err.problem.title || '读取站内通知失败，请重试。',
          requestId: err.problem.requestId ?? undefined,
        });
      } else {
        setLoadError({ message: '读取站内通知失败，请重试。' });
      }
    } finally {
      if (loadControllerRef.current === controller) {
        setLoading(false);
      }
    }
  }, [queryClient, requestClient]);

  useEffect(() => {
    abortAll();
    setItems([]);
    setUnread(0);
    setNextCursor(undefined);
    setLoadError(null);
    setActionError(null);
    setMarkingAll(false);
    setMarkingIds(new Set());
    setOpeningId(null);

    if (open) {
      void loadFirstPage();
    }

    return () => {
      abortAll();
    };
  }, [abortAll, loadFirstPage, open, scopeKey]);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loading || loadingMore) {
      return;
    }
    loadControllerRef.current?.abort();
    const controller = new AbortController();
    loadControllerRef.current = controller;
    const expectedScope = activeScopeRef.current;

    setLoadingMore(true);
    setActionError(null);

    try {
      const page = await listNotifications(
        requestClient,
        { pageSize: NOTIFICATIONS_PAGE_SIZE, cursor: nextCursor },
        controller.signal,
      );
      if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      setItems((prev) => {
        const existingIds = new Set(prev.map((entry) => entry.id));
        const appended = page.items.filter((entry) => !existingIds.has(entry.id));
        return [...prev, ...appended];
      });
      setUnread(page.unread);
      setNextCursor(page.next);
    } catch (err: unknown) {
      if (isAbortOrStaleError(err) || controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      setActionError(formatProblemMessage(err, '加载更多通知失败，请重试。'));
    } finally {
      if (loadControllerRef.current === controller) {
        setLoadingMore(false);
      }
    }
  }, [loading, loadingMore, nextCursor, requestClient]);

  const handleMarkSingleRead = useCallback(
    async (item: NotificationItem) => {
      if (item.readAt || markingIds.has(item.id) || markingAll) {
        return;
      }
      const expectedScope = activeScopeRef.current;
      const controller = new AbortController();
      actionControllerRef.current = controller;

      setActionError(null);
      setMarkingIds((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });

      try {
        const result = await markNotificationRead(requestClient, item.id, {
          idempotencyKey: createIdempotencyKey(),
          signal: controller.signal,
        });
        if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
          return;
        }
        const readAt = new Date().toISOString();
        setItems((prev) =>
          prev.map((entry) => (entry.id === item.id ? { ...entry, readAt: entry.readAt ?? readAt } : entry)),
        );
        setUnread((prev) => Math.max(0, prev - Math.max(result.updated, 0)));
        void invalidateNotificationQueries(queryClient);
      } catch (err: unknown) {
        if (isAbortOrStaleError(err) || controller.signal.aborted || activeScopeRef.current !== expectedScope) {
          return;
        }
        setActionError(formatProblemMessage(err, '标记已读失败，请重试。'));
      } finally {
        if (activeScopeRef.current === expectedScope) {
          setMarkingIds((prev) => {
            const next = new Set(prev);
            next.delete(item.id);
            return next;
          });
        }
      }
    },
    [markingAll, markingIds, queryClient, requestClient],
  );

  const handleMarkAllRead = useCallback(async () => {
    if (unread <= 0 || markingAll) {
      return;
    }
    const expectedScope = activeScopeRef.current;
    const controller = new AbortController();
    actionControllerRef.current = controller;

    setMarkingAll(true);
    setActionError(null);

    try {
      await markAllNotificationsRead(requestClient, {
        idempotencyKey: createIdempotencyKey(),
        signal: controller.signal,
      });
      if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      const nowIso = new Date().toISOString();
      setItems((prev) => prev.map((entry) => (entry.readAt ? entry : { ...entry, readAt: nowIso })));
      setUnread(0);
      void invalidateNotificationQueries(queryClient);
    } catch (err: unknown) {
      if (isAbortOrStaleError(err) || controller.signal.aborted || activeScopeRef.current !== expectedScope) {
        return;
      }
      setActionError(formatProblemMessage(err, '全部标为已读失败，请重试。'));
    } finally {
      if (activeScopeRef.current === expectedScope) {
        setMarkingAll(false);
      }
    }
  }, [markingAll, queryClient, requestClient, unread]);

  const handleOpenNotification = useCallback(
    async (item: NotificationItem) => {
      if (openingId !== null) {
        return;
      }
      const expectedScope = activeScopeRef.current;
      const parsed = parsePlatformNotificationLink(item.link);
      if (!parsed) {
        setActionError('该通知未指向可打开的站内资源。');
        return;
      }

      actionControllerRef.current?.abort();
      const controller = new AbortController();
      actionControllerRef.current = controller;

      setOpeningId(item.id);
      setActionError(null);

      try {
        const targetPath = await resolveNotificationRouteTarget(
          requestClient,
          parsed,
          workspace.buildPathWithDomain,
          controller.signal,
        );
        if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
          return;
        }
        if (!targetPath) {
          setActionError('无法识别目标资源类型，当前无法跳转。');
          return;
        }

        if (!item.readAt) {
          try {
            const result = await markNotificationRead(requestClient, item.id, {
              idempotencyKey: createIdempotencyKey(),
              signal: controller.signal,
            });
            if (!controller.signal.aborted && activeScopeRef.current === expectedScope) {
              const nowIso = new Date().toISOString();
              setItems((prev) =>
                prev.map((entry) =>
                  entry.id === item.id ? { ...entry, readAt: entry.readAt ?? nowIso } : entry,
                ),
              );
              setUnread((prev) => Math.max(0, prev - Math.max(result.updated, 0)));
              void invalidateNotificationQueries(queryClient);
            }
          } catch (readErr: unknown) {
            if (isAbortOrStaleError(readErr)) {
              return;
            }
          }
        }

        if (controller.signal.aborted || activeScopeRef.current !== expectedScope) {
          return;
        }
        onClose();
        void navigate(targetPath);
      } catch (err: unknown) {
        if (isAbortOrStaleError(err) || controller.signal.aborted || activeScopeRef.current !== expectedScope) {
          return;
        }
        if (err instanceof ApiProblemError && (err.problem.status === 403 || err.problem.status === 404)) {
          setActionError('当前无权访问目标资源，或该资源已不存在。');
        } else {
          setActionError(formatProblemMessage(err, '打开通知目标失败，请重试。'));
        }
      } finally {
        if (activeScopeRef.current === expectedScope) {
          setOpeningId(null);
        }
      }
    },
    [navigate, onClose, openingId, queryClient, requestClient, workspace],
  );

  return (
    <div className={styles.inboxRoot} data-testid="notification-inbox">
      <div className={styles.inboxHeader}>
        <span data-testid="notification-unread-summary">
          {unread > 0 ? `未读 ${unread} 条` : '已全部阅读'}
        </span>
        {unread > 0 && (
          <Button
            kind="ghost"
            size="sm"
            loading={markingAll}
            disabled={loading || markingAll || openingId !== null}
            onClick={() => {
              void handleMarkAllRead();
            }}
          >
            全部标为已读
          </Button>
        )}
      </div>

      {actionError && <ErrorNotice message={actionError} />}

      {loading && items.length === 0 ? (
        <div role="status" className={styles.loadingText}>
          正在加载通知…
        </div>
      ) : loadError ? (
        <ErrorNotice
          message={loadError.message}
          requestId={loadError.requestId}
          action={
            <Button
              kind="secondary"
              size="sm"
              onClick={() => {
                void loadFirstPage();
              }}
            >
              重试
            </Button>
          }
        />
      ) : items.length === 0 ? (
        <EmptyState message="暂无站内通知。" />
      ) : (
        <>
          <ul className={styles.inboxList}>
            {items.map((item) => {
              const isUnread = !item.readAt;
              const parsed = parsePlatformNotificationLink(item.link);
              const kindLabel = describeNotificationLinkKind(parsed);
              const isOpening = openingId === item.id;
              const isMarking = markingIds.has(item.id);
              return (
                <li
                  key={item.id}
                  className={cx(
                    styles.inboxItem,
                    isUnread ? styles.inboxItemUnread : styles.inboxItemRead,
                  )}
                  data-notification-id={item.id}
                  data-unread={isUnread ? 'true' : 'false'}
                >
                  <button
                    type="button"
                    className={styles.inboxMainButton}
                    disabled={openingId !== null}
                    onClick={() => {
                      void handleOpenNotification(item);
                    }}
                  >
                    <span className={styles.unreadDotSlot} aria-hidden="true">
                      {isUnread && <span className={styles.unreadDot} />}
                    </span>
                    <span className={styles.inboxContent}>
                      <span className={styles.inboxBody}>{item.body}</span>
                      <span className={styles.inboxMeta}>
                        <span title={formatFullTimestamp(item.deliveredAt, businessTimezone)}>
                          {formatCompactTimestamp(item.deliveredAt, businessTimezone)}
                        </span>
                        {kindLabel && <span className={styles.inboxKindTag}>{kindLabel}</span>}
                        {isOpening && <span>正在打开…</span>}
                      </span>
                    </span>
                  </button>
                  {isUnread && (
                    <button
                      type="button"
                      className={styles.inboxReadBtn}
                      disabled={isMarking || markingAll || openingId !== null}
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleMarkSingleRead(item);
                      }}
                    >
                      {isMarking ? '处理中' : '标为已读'}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>

          {nextCursor && (
            <div className={styles.inboxFooter}>
              <Button
                kind="ghost"
                size="sm"
                loading={loadingMore}
                disabled={loadingMore}
                onClick={() => {
                  void handleLoadMore();
                }}
              >
                加载更多
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
