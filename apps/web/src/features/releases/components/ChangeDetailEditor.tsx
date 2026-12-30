// 改动单详情与标题说明编辑器：手动保存、保存中允许继续输入、旧回执按作用域校验不覆盖新输入，失权保留可复制文本。
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactElement, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { type ReceiptExpectedScope, useActiveChange } from '../../../app/changeContext';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionState,
} from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreWriteError,
  toUiError,
  useIdempotentKey,
} from '../../../shared/api/accessApi';
import {
  type ChangeSet,
  formatChangeStatusLabel,
  formatChangeTimestamp,
  formatReleaseLabel,
  getChange,
  getChangeStatusTone,
  invalidateChangeQueries,
  isChangeWritableByMember,
  resolveDomainName,
  updateChange,
} from '../../../shared/api/changes';
import { ApiProblemError } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { Input, Textarea } from '../../../shared/ui/Input';
import { StatusDot } from '../../../shared/ui/StatusDot';
import styles from './ChangeDetailEditor.module.css';

export interface ChangeDetailEditorProps {
  change: ChangeSet;
  /** 打开编辑器时捕获的作用域键，确保本地草稿恢复与保存严格绑定该上下文。 */
  capturedScopeKey?: string;
  onClose?: () => void;
  onRequestTransfer?: (change: ChangeSet) => void;
  onRequestAbandon?: (change: ChangeSet) => void;
  onUpdated?: (changeId: string, revision: number) => void;
}

interface SavedBaseline {
  revision: number;
  etag: string;
  title: string;
  description: string;
}

type SaveFeedbackKind = 'idle' | 'saved' | 'saved_with_newer_input';

/** 渲染单张改动单的元信息与手动保存表单；冲突或失权时保留用户输入并由用户自主决定恢复方式。 */
export function ChangeDetailEditor({
  change,
  capturedScopeKey,
  onClose,
  onRequestTransfer,
  onRequestAbandon,
  onUpdated,
}: ChangeDetailEditorProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionState = useSessionState();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const idempotentKey = useIdempotentKey();

  const { getLocalDraft, setLocalDraft, isScopeCurrent } = activeChange;
  const [editorScopeKey] = useState<string>(() => capturedScopeKey ?? activeChange.scopeKey);
  const [editorDomainScope] = useState<string | null>(() => activeChange.domainScope);
  const recoveredDraft = getLocalDraft(editorScopeKey, change.id);

  const [liveMeta, setLiveMeta] = useState<ChangeSet>(change);
  const [savedBaseline, setSavedBaseline] = useState<SavedBaseline>(() => ({
    revision: recoveredDraft ? recoveredDraft.baseRevision : change.revision,
    etag: formatRevisionEtag(recoveredDraft ? recoveredDraft.baseRevision : change.revision),
    title: change.title,
    description: change.description,
  }));
  const [title, setTitle] = useState<string>(() => recoveredDraft?.title ?? change.title);
  const [description, setDescription] = useState<string>(
    () => recoveredDraft?.description ?? change.description,
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [inFlightCount, setInFlightCount] = useState(0);
  const [saveFeedback, setSaveFeedback] = useState<SaveFeedbackKind>('idle');
  const [permissionLost, setPermissionLost] = useState(false);
  const [saveError, setSaveError] = useState<{
    message: string;
    requestId: string | null;
  } | null>(null);
  const [conflictInfo, setConflictInfo] = useState<{
    message: string;
    requestId: string | null;
    serverLatest: ChangeSet | null;
    serverEtag: string | null;
    isLoadingLatest: boolean;
  } | null>(null);

  const isSaving = inFlightCount > 0;
  const isDirty = title !== savedBaseline.title || description !== savedBaseline.description;
  const canEdit =
    liveMeta.status === 'draft' && liveMeta.operations.includes('edit') && !permissionLost;
  const canOpenWritable =
    !permissionLost && isChangeWritableByMember(liveMeta, session.member.id);
  const isCurrentActive =
    (activeChange.status === 'ready' || activeChange.status === 'readonly') &&
    activeChange.id === liveMeta.id;

  const isMountedRef = useRef(true);
  const mountedChangeIdRef = useRef(change.id);
  const latestInputRef = useRef({ title, description });

  useEffect(() => {
    isMountedRef.current = true;
    mountedChangeIdRef.current = change.id;
    return () => {
      isMountedRef.current = false;
    };
  }, [change.id]);

  useEffect(() => {
    latestInputRef.current = { title, description };
  }, [title, description]);

  // 当同一张单在干净状态下收到较新服务端快照时平滑同步；存在未保存修改或失权时绝不覆盖用户输入
  useEffect(() => {
    if (change.id !== liveMeta.id || permissionLost) {
      return;
    }
    setLiveMeta((prev) => (change.revision >= prev.revision ? change : prev));
    if (!isDirty && !isSaving && !conflictInfo && change.revision > savedBaseline.revision) {
      setSavedBaseline({
        revision: change.revision,
        etag: formatRevisionEtag(change.revision),
        title: change.title,
        description: change.description,
      });
      setTitle(change.title);
      setDescription(change.description);
    }
  }, [change, conflictInfo, isDirty, isSaving, liveMeta.id, permissionLost, savedBaseline.revision]);

  // 仅在原捕获作用域下记录未保存输入，切换域/身份/版本时不会误写到新作用域
  useEffect(() => {
    if (!canEdit || !isScopeCurrent(editorScopeKey)) {
      return;
    }
    if (isDirty) {
      setLocalDraft(editorScopeKey, liveMeta.id, {
        changeId: liveMeta.id,
        baseRevision: savedBaseline.revision,
        title,
        description,
      });
    } else {
      setLocalDraft(editorScopeKey, liveMeta.id, null);
    }
  }, [
    canEdit,
    description,
    editorScopeKey,
    isDirty,
    isScopeCurrent,
    liveMeta.id,
    savedBaseline.revision,
    setLocalDraft,
    title,
  ]);

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!canEdit || isSaving) {
      return;
    }

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFieldErrors({ title: '请填写改动单标题。' });
      return;
    }

    // 保存开始时捕获完整目标上下文，防止过期回执修改其他域、其他单或覆盖新输入
    const capturedId = liveMeta.id;
    const capturedRevision = savedBaseline.revision;
    const capturedEtag = savedBaseline.etag;
    const capturedQueryScope = workspace.queryScope;
    const capturedExpectedScope: ReceiptExpectedScope = {
      changeId: capturedId,
      memberId: session.member.id,
      authzGeneration: session.authzGeneration,
      domainScope: editorDomainScope,
      currentRelease: sessionState.currentRelease,
    };
    const submittedTitle = trimmedTitle;
    const submittedDescription = description;

    const key = idempotentKey.resolveKey(
      `patch|${capturedId}|${capturedRevision}|${submittedTitle}|${submittedDescription}`,
    );

    setFieldErrors({});
    setSaveError(null);
    setConflictInfo(null);
    setInFlightCount((count) => count + 1);

    try {
      const receipt = await updateChange(
        requestClient,
        capturedId,
        {
          title: submittedTitle,
          description: submittedDescription,
        },
        {
          etag: capturedEtag,
          idempotencyKey: key,
        },
      );

      idempotentKey.resetKey();

      // 仅接收同一域、同一会话与当前激活单匹配的回执，不覆盖新输入或改变选单
      activeChange.applyChangeReceipt(receipt, capturedExpectedScope);
      onUpdated?.(receipt.id, receipt.revision);
      void invalidateChangeQueries(queryClient, capturedQueryScope, {
        changeId: capturedId,
      });

      if (
        !isMountedRef.current ||
        mountedChangeIdRef.current !== capturedId ||
        !activeChange.isScopeCurrent(editorScopeKey)
      ) {
        const finalInput = latestInputRef.current;
        if (
          finalInput.title.trim() === submittedTitle &&
          finalInput.description === submittedDescription
        ) {
          setLocalDraft(editorScopeKey, capturedId, null);
        } else {
          setLocalDraft(editorScopeKey, capturedId, {
            changeId: capturedId,
            baseRevision: receipt.revision,
            title: finalInput.title,
            description: finalInput.description,
          });
        }
        return;
      }

      // 不覆盖用户在保存期间继续输入的新文本，仅推进已保存内容与下一次写入的匹配标记
      setSavedBaseline((prev) => {
        if (receipt.revision < prev.revision) {
          return prev;
        }
        return {
          revision: receipt.revision,
          etag: formatRevisionEtag(receipt.revision),
          title: submittedTitle,
          description: submittedDescription,
        };
      });
      setLiveMeta((prev) => ({
        ...prev,
        revision: Math.max(prev.revision, receipt.revision),
        title: submittedTitle,
        description: submittedDescription,
      }));

      const latestInput = latestInputRef.current;
      const hasNewerLocalEdits =
        latestInput.title.trim() !== submittedTitle ||
        latestInput.description !== submittedDescription;

      if (hasNewerLocalEdits) {
        setSaveFeedback('saved_with_newer_input');
      } else {
        setTitle(submittedTitle);
        setLocalDraft(editorScopeKey, capturedId, null);
        setSaveFeedback('saved');
      }
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught)) {
        return;
      }
      if (
        !isMountedRef.current ||
        mountedChangeIdRef.current !== capturedId ||
        !activeChange.isScopeCurrent(editorScopeKey)
      ) {
        return;
      }

      const conflict = getVersionConflictInfo(caught);
      if (conflict) {
        setConflictInfo({
          message: '改动单已更新，本次未保存。你的输入已保留。',
          requestId: conflict.requestId,
          serverLatest: null,
          serverEtag: null,
          isLoadingLatest: false,
        });
        return;
      }

      if (caught instanceof ApiProblemError) {
        if (caught.problem.status === 403) {
          setPermissionLost(true);
          setSaveError({
            message:
              caught.problem.detail ||
              '你已无权修改此改动单（可能已被转交或权限变更），下方保留了你刚刚输入的内容以便复制。',
            requestId: caught.problem.requestId,
          });
          void invalidateChangeQueries(queryClient, capturedQueryScope, {
            changeId: capturedId,
          });
          if (activeChange.requestedChangeId === capturedId) {
            void activeChange.refresh();
          }
          return;
        }
        if (caught.problem.status === 404) {
          setPermissionLost(true);
          setSaveError({
            message:
              caught.problem.detail ||
              '未找到此改动单或当前已无权查看，下方保留了你刚刚输入的内容以便复制。',
            requestId: caught.problem.requestId,
          });
          void invalidateChangeQueries(queryClient, capturedQueryScope, {
            changeId: capturedId,
          });
          if (activeChange.requestedChangeId === capturedId) {
            void activeChange.refresh();
          }
          return;
        }
        if (caught.problem.status === 409) {
          setPermissionLost(true);
          setSaveError({
            message:
              caught.problem.detail ||
              '这条改动单当前不能再修改（可能已被放弃），下方保留了你刚刚输入的内容以便复制。',
            requestId: caught.problem.requestId,
          });
          void invalidateChangeQueries(queryClient, capturedQueryScope, {
            changeId: capturedId,
          });
          if (activeChange.requestedChangeId === capturedId) {
            void activeChange.refresh();
          }
          return;
        }
      }

      const uiError = toUiError(caught, '保存改动单失败，请稍后重试。');
      if (Object.keys(uiError.fieldErrors).length > 0) {
        setFieldErrors(uiError.fieldErrors);
      }
      setSaveError({
        message: uiError.message,
        requestId: uiError.requestId,
      });
    } finally {
      if (isMountedRef.current && mountedChangeIdRef.current === capturedId) {
        setInFlightCount((count) => Math.max(0, count - 1));
      }
    }
  }

  async function handleLoadServerLatestForConflict(): Promise<void> {
    if (!conflictInfo || conflictInfo.isLoadingLatest) {
      return;
    }
    const capturedId = liveMeta.id;
    const capturedQueryScope = workspace.queryScope;
    setConflictInfo((prev) => (prev ? { ...prev, isLoadingLatest: true } : prev));
    try {
      const latest = await getChange(requestClient, capturedId);
      if (
        !isMountedRef.current ||
        mountedChangeIdRef.current !== capturedId ||
        !activeChange.isScopeCurrent(editorScopeKey)
      ) {
        return;
      }
      setLiveMeta(latest.data);
      if (!latest.data.operations.includes('edit')) {
        setPermissionLost(true);
        setConflictInfo(null);
        setSaveError({
          message: '你已无权修改此改动单，下方保留了你刚刚输入的内容以便复制。',
          requestId: null,
        });
      } else {
        setConflictInfo((prev) =>
          prev
            ? {
                ...prev,
                serverLatest: latest.data,
                serverEtag: latest.etag,
                isLoadingLatest: false,
              }
            : prev,
        );
      }
      void invalidateChangeQueries(queryClient, capturedQueryScope, {
        changeId: capturedId,
      });
    } catch (caught: unknown) {
      if (shouldIgnoreWriteError(caught) || !isMountedRef.current) {
        return;
      }
      const uiError = toUiError(caught, '读取最新内容失败，请稍后重试。');
      setSaveError({
        message: uiError.message,
        requestId: uiError.requestId,
      });
      setConflictInfo((prev) => (prev ? { ...prev, isLoadingLatest: false } : prev));
    }
  }

  function handleAdoptServerLatest(): void {
    if (!conflictInfo?.serverLatest || !conflictInfo.serverEtag) {
      return;
    }
    const latest = conflictInfo.serverLatest;
    setSavedBaseline({
      revision: latest.revision,
      etag: conflictInfo.serverEtag,
      title: latest.title,
      description: latest.description,
    });
    setTitle(latest.title);
    setDescription(latest.description);
    setLocalDraft(editorScopeKey, latest.id, null);
    setConflictInfo(null);
    setSaveError(null);
    setSaveFeedback('idle');
    idempotentKey.resetKey();
  }

  function handleKeepMyEditsOnLatest(): void {
    if (!conflictInfo?.serverLatest || !conflictInfo.serverEtag) {
      return;
    }
    const latest = conflictInfo.serverLatest;
    setSavedBaseline({
      revision: latest.revision,
      etag: conflictInfo.serverEtag,
      title: latest.title,
      description: latest.description,
    });
    setConflictInfo(null);
    setSaveError(null);
    setSaveFeedback('idle');
    idempotentKey.resetKey();
  }

  const domainName = resolveDomainName(session.domains, liveMeta.mainDomainId);
  const statusTone = getChangeStatusTone(liveMeta.status);
  const statusLabel = formatChangeStatusLabel(liveMeta.status);

  let saveStatusNode: ReactElement;
  if (isSaving) {
    saveStatusNode = <StatusDot tone="info" label="正在保存…" />;
  } else if (conflictInfo) {
    saveStatusNode = <StatusDot tone="warn" label="存在修改冲突" />;
  } else if (saveError) {
    saveStatusNode = <StatusDot tone="bad" label="保存失败" />;
  } else if (isDirty) {
    saveStatusNode = (
      <StatusDot
        tone="warn"
        label={
          saveFeedback === 'saved_with_newer_input' ? '仍有未保存的修改' : '有未保存的修改'
        }
      />
    );
  } else if (saveFeedback === 'saved') {
    saveStatusNode = <StatusDot tone="ok" label="草稿已保存" />;
  } else {
    saveStatusNode = <StatusDot tone="ok" label="已保存" />;
  }

  const canSubmit =
    !permissionLost &&
    liveMeta.status === 'draft' &&
    liveMeta.operations.includes('check') &&
    liveMeta.operations.includes('submit');
  const canRebase =
    !permissionLost &&
    liveMeta.status === 'draft' &&
    liveMeta.operations.includes('rebase');
  const activeMergeBatchId =
    !permissionLost && liveMeta.status === 'draft'
      ? liveMeta.mergeBatchId?.trim() || null
      : null;
  const rollbackOfRelease =
    typeof liveMeta.rollbackOf === 'number' &&
    Number.isSafeInteger(liveMeta.rollbackOf) &&
    liveMeta.rollbackOf >= 1
      ? liveMeta.rollbackOf
      : null;
  const canViewReview =
    !permissionLost &&
    (liveMeta.status === 'in_review' ||
      liveMeta.status === 'rejected' ||
      liveMeta.status === 'approved' ||
      typeof liveMeta.latestSubmission === 'number');
  const canTransfer = !permissionLost && liveMeta.operations.includes('transfer');
  const canAbandon = !permissionLost && liveMeta.operations.includes('abandon');

  return (
    <div className={styles.root} data-testid="change-detail-editor">
      <dl className={styles.metaList}>
        <dt className={styles.metaTerm}>状态</dt>
        <dd className={styles.metaDetail}>
          <StatusDot tone={statusTone} label={statusLabel} />
        </dd>
        <dt className={styles.metaTerm}>主分组</dt>
        <dd className={styles.metaDetail}>{domainName}</dd>
        <dt className={styles.metaTerm}>作者</dt>
        <dd className={styles.metaDetail}>{liveMeta.authorName}</dd>
        <dt className={styles.metaTerm}>基于版本</dt>
        <dd className={styles.metaDetail}>
          <span className={styles.mono}>{formatReleaseLabel(liveMeta.baseRelease)}</span>
        </dd>
        {rollbackOfRelease !== null && (
          <>
            <dt className={styles.metaTerm}>回退来源</dt>
            <dd className={styles.metaDetail}>
              <span className={styles.mono}>发布 {rollbackOfRelease}</span>
            </dd>
          </>
        )}
        <dt className={styles.metaTerm}>最近更新</dt>
        <dd className={styles.metaDetail}>
          <span className={styles.mono}>
            {formatChangeTimestamp(liveMeta.updatedAt, session.settings.businessTimezone)}
          </span>
        </dd>
      </dl>

      {canEdit ? (
        <form
          className={styles.form}
          onSubmit={(event) => {
            void handleSave(event);
          }}
          noValidate
        >
          {saveError && (
            <ErrorNotice
              message={saveError.message}
              requestId={saveError.requestId ?? undefined}
            />
          )}

          {conflictInfo && (
            <div className={styles.conflictCard} role="alert" data-testid="change-edit-conflict">
              <ErrorNotice
                message={conflictInfo.message}
                requestId={conflictInfo.requestId ?? undefined}
                action={
                  !conflictInfo.serverLatest ? (
                    <Button
                      size="sm"
                      kind="secondary"
                      loading={conflictInfo.isLoadingLatest}
                      onClick={() => {
                        void handleLoadServerLatestForConflict();
                      }}
                    >
                      载入最新内容
                    </Button>
                  ) : undefined
                }
              />

              {conflictInfo.serverLatest && (
                <>
                  <div className={styles.conflictHeading}>最新内容</div>
                  <div className={styles.conflictSnapshot}>
                    <div>标题：{conflictInfo.serverLatest.title}</div>
                    <div>说明：{conflictInfo.serverLatest.description || '（空）'}</div>
                  </div>
                  <div className={styles.conflictActions}>
                    <Button size="sm" kind="secondary" onClick={handleAdoptServerLatest}>
                      采用最新内容
                    </Button>
                    {conflictInfo.serverLatest.operations.includes('edit') && (
                      <Button size="sm" kind="primary" onClick={handleKeepMyEditsOnLatest}>
                        保留我的修改
                      </Button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* 保存过程中输入框保持可编辑，允许连续输入且不被旧回执覆盖 */}
          <Input
            name="title"
            label="标题"
            required
            value={title}
            error={fieldErrors.title}
            onChange={(event) => {
              setTitle(event.target.value);
              if (fieldErrors.title) {
                setFieldErrors((prev) => ({ ...prev, title: '' }));
              }
              if (saveFeedback === 'saved') {
                setSaveFeedback('idle');
              }
            }}
          />

          <Textarea
            name="description"
            label="说明"
            rows={4}
            value={description}
            error={fieldErrors.description}
            onChange={(event) => {
              setDescription(event.target.value);
              if (fieldErrors.description) {
                setFieldErrors((prev) => ({ ...prev, description: '' }));
              }
              if (saveFeedback === 'saved') {
                setSaveFeedback('idle');
              }
            }}
          />

          <div className={styles.saveBar}>
            <div className={styles.saveStatus} data-testid="change-save-status">
              {saveStatusNode}
            </div>
            <div className={styles.saveActions}>
              {isDirty && (
                <Button
                  size="sm"
                  kind="ghost"
                  onClick={() => {
                    setTitle(savedBaseline.title);
                    setDescription(savedBaseline.description);
                    setFieldErrors({});
                    setSaveError(null);
                    setConflictInfo(null);
                    setLocalDraft(editorScopeKey, liveMeta.id, null);
                  }}
                >
                  还原
                </Button>
              )}
              <Button
                type="submit"
                size="sm"
                kind="primary"
                loading={isSaving}
                disabled={!isDirty || Boolean(conflictInfo)}
                data-testid="save-change-button"
              >
                {isSaving ? '保存中…' : '保存修改'}
              </Button>
            </div>
          </div>
        </form>
      ) : (
        <div className={styles.readonlyBody} data-testid="change-detail-readonly">
          {saveError && (
            <ErrorNotice
              message={saveError.message}
              requestId={saveError.requestId ?? undefined}
            />
          )}
          {permissionLost ? (
            <>
              <Input name="title" label="标题（已保留，可复制）" readOnly value={title} />
              <Textarea
                name="description"
                label="说明（已保留，可复制）"
                rows={4}
                readOnly
                value={description}
              />
            </>
          ) : (
            <>
              <div className={styles.readonlyField}>
                <span className={styles.readonlyLabel}>标题</span>
                <div className={styles.readonlyValue}>{title}</div>
              </div>
              <div className={styles.readonlyField}>
                <span className={styles.readonlyLabel}>说明</span>
                {description ? (
                  <div className={styles.readonlyValue}>{description}</div>
                ) : (
                  <div className={styles.readonlyMuted}>未填写说明</div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <div className={styles.footerActions}>
        <div className={styles.footerLeft}>
          {canOpenWritable &&
            (isCurrentActive ? (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  activeChange.leaveChange();
                }}
              >
                回到发布版
              </Button>
            ) : (
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  activeChange.selectChange(liveMeta.id);
                }}
              >
                {activeChange.id ? '切换至此草稿' : '打开此草稿'}
              </Button>
            ))}
          {onClose && (
            <Button size="sm" kind="ghost" onClick={onClose}>
              关闭
            </Button>
          )}
        </div>

        <div className={styles.footerRight}>
          {activeMergeBatchId && canRebase ? (
            <Button
              size="sm"
              kind="secondary"
              disabled={isDirty || isSaving || Boolean(conflictInfo)}
              data-testid="editor-merge-batch-link"
              onClick={() => {
                if (isDirty || isSaving || conflictInfo) {
                  return;
                }
                onClose?.();
                void navigate(
                  workspace.buildPathWithDomain(
                    `/releases?review=${encodeURIComponent(liveMeta.id)}&merge=${encodeURIComponent(activeMergeBatchId)}`,
                  ),
                );
              }}
            >
              处理冲突
            </Button>
          ) : canRebase ? (
            <Button
              size="sm"
              kind="secondary"
              disabled={isDirty || isSaving || Boolean(conflictInfo)}
              data-testid="editor-rebase-link"
              onClick={() => {
                if (isDirty || isSaving || conflictInfo) {
                  return;
                }
                onClose?.();
                void navigate(
                  workspace.buildPathWithDomain(
                    `/releases?review=${encodeURIComponent(liveMeta.id)}`,
                  ),
                );
              }}
            >
              同步最新发布
            </Button>
          ) : canSubmit ? (
            <Button
              size="sm"
              kind="secondary"
              disabled={isDirty || isSaving || Boolean(conflictInfo)}
              data-testid="editor-submit-review-link"
              onClick={() => {
                if (isDirty || isSaving || conflictInfo) {
                  return;
                }
                onClose?.();
                void navigate(
                  workspace.buildPathWithDomain(
                    `/releases?review=${encodeURIComponent(liveMeta.id)}`,
                  ),
                );
              }}
            >
              提交审批
            </Button>
          ) : canViewReview ? (
            <Button
              size="sm"
              kind="secondary"
              onClick={() => {
                onClose?.();
                void navigate(
                  workspace.buildPathWithDomain(
                    `/releases?review=${encodeURIComponent(liveMeta.id)}`,
                  ),
                );
              }}
            >
              查看审批详情
            </Button>
          ) : null}
          {canTransfer && onRequestTransfer && (
            <Button
              size="sm"
              kind="secondary"
              onClick={() => onRequestTransfer(liveMeta)}
            >
              转交
            </Button>
          )}
          {canAbandon && onRequestAbandon && (
            <Button
              size="sm"
              kind="danger"
              onClick={() => onRequestAbandon(liveMeta)}
            >
              放弃
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
