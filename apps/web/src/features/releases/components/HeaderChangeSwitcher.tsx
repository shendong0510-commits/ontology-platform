// 页头改动单切单弹层内容：已选单时展示全名、编辑信息与回到发布版；未选单时直接展示草稿切换列表，不加冗余说明。
import { type ReactElement, useMemo } from 'react';
import { useNavigate } from 'react-router';
import { useActiveChange } from '../../../app/changeContext';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { toUiError } from '../../../shared/api/accessApi';
import {
  type ChangeSet,
  formatChangeStatusLabel,
  formatReleaseLabel,
  getChangeStatusTone,
  getEditableChangeDomains,
  resolveDomainName,
} from '../../../shared/api/changes';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { GSearch, IconCheck, IconPlus } from '../../../shared/ui/icons';
import { Input } from '../../../shared/ui/Input';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { useChangeList } from '../hooks/useChangeList';
import styles from './HeaderChangeSwitcher.module.css';

export interface HeaderChangeSwitcherProps {
  onClose: () => void;
  onRequestCreate: () => void;
  onRequestEdit: (target: ChangeSet) => void;
}

function formatBasedRelease(baseRelease: number): string {
  const label = formatReleaseLabel(baseRelease);
  return baseRelease > 0 ? `基于${label}` : label;
}

/** 渲染页头改动单弹出面板，仅在用户展开时请求首批“我的草稿”。 */
export function HeaderChangeSwitcher({
  onClose,
  onRequestCreate,
  onRequestEdit,
}: HeaderChangeSwitcherProps): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const activeChange = useActiveChange();
  const navigate = useNavigate();

  const editableDomains = useMemo(() => getEditableChangeDomains(session), [session]);
  const canCreate = editableDomains.length > 0;

  const list = useChangeList({
    viewId: 'header-switcher',
    pageSize: 6,
    defaultScope: 'mine',
    defaultStatus: 'draft',
    persistPosition: false,
  });

  const listError = list.error ? toUiError(list.error, '读取草稿列表失败，请重试。') : null;
  const verifiedActiveId =
    activeChange.status === 'ready' || activeChange.status === 'readonly'
      ? activeChange.id
      : null;

  return (
    <div className={styles.root} data-testid="header-changeset-popover">
      {activeChange.status !== 'none' && (
        <div className={styles.currentBox}>
          {activeChange.status === 'ready' && activeChange.change && (
            <>
              <div className={styles.currentHeader}>
                <span className={styles.currentTitle}>{activeChange.change.title}</span>
                <StatusDot tone="info" label="草稿" />
              </div>
              <div className={styles.currentMeta}>
                {resolveDomainName(session.domains, activeChange.change.mainDomainId)} ·{' '}
                {formatBasedRelease(activeChange.change.baseRelease)} ·{' '}
                {activeChange.change.authorName}
              </div>
              <div className={styles.currentActions}>
                {activeChange.change.operations.includes('edit') && (
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      if (activeChange.change) {
                        onRequestEdit(activeChange.change);
                      }
                    }}
                  >
                    编辑信息
                  </Button>
                )}
                {activeChange.change.itemCount !== 0 &&
                  activeChange.change.operations.includes('check') &&
                  activeChange.change.operations.includes('submit') && (
                  <Button
                    size="sm"
                    kind="secondary"
                    data-testid="header-submit-review"
                    onClick={() => {
                      const targetId = activeChange.change?.id;
                      if (!targetId) {
                        return;
                      }
                      onClose();
                      void navigate(
                        workspace.buildPathWithDomain(
                          `/releases?review=${encodeURIComponent(targetId)}`,
                        ),
                      );
                    }}
                  >
                    {session.member.isAdmin && activeChange.change.authorId === session.member.id
                      ? '审阅改动' : '提交审批'}
                  </Button>
                )}
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="header-return-published"
                  onClick={() => {
                    activeChange.leaveChange();
                    onClose();
                  }}
                >
                  回到发布版
                </Button>
              </div>
            </>
          )}

          {activeChange.status === 'readonly' && activeChange.change && (
            <>
              <div className={styles.currentHeader}>
                <span className={styles.currentTitle}>{activeChange.change.title}</span>
                <StatusDot
                  tone={getChangeStatusTone(activeChange.change.status)}
                  label={formatChangeStatusLabel(activeChange.change.status)}
                />
              </div>
              <div className={styles.currentMeta}>
                {resolveDomainName(session.domains, activeChange.change.mainDomainId)} ·{' '}
                {formatBasedRelease(activeChange.change.baseRelease)} ·{' '}
                {activeChange.change.authorName}
              </div>
              <div className={styles.currentActions}>
                {(activeChange.change.status === 'in_review' ||
                  activeChange.change.status === 'rejected' ||
                  activeChange.change.status === 'approved' ||
                  typeof activeChange.change.latestSubmission === 'number') && (
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      const targetId = activeChange.change?.id;
                      if (!targetId) {
                        return;
                      }
                      onClose();
                      void navigate(
                        workspace.buildPathWithDomain(
                          `/releases?review=${encodeURIComponent(targetId)}`,
                        ),
                      );
                    }}
                  >
                    查看审批
                  </Button>
                )}
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="header-return-published"
                  onClick={() => {
                    activeChange.leaveChange();
                    onClose();
                  }}
                >
                  回到发布版
                </Button>
              </div>
            </>
          )}

          {activeChange.status === 'loading' && (
            <div className={styles.currentActions}>
              <span className={styles.publishedNote}>正在打开改动单…</span>
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  activeChange.leaveChange();
                  onClose();
                }}
              >
                回到发布版
              </Button>
            </div>
          )}

          {(activeChange.status === 'forbidden' ||
            activeChange.status === 'not_found' ||
            activeChange.status === 'error') && (
            <>
              <span className={styles.publishedNote}>
                {activeChange.error?.detail || '当前改动单不可用，请重试或回到发布版。'}
              </span>
              <div className={styles.currentActions}>
                {activeChange.status !== 'forbidden' && (
                  <Button
                    size="sm"
                    kind="secondary"
                    onClick={() => {
                      void activeChange.refresh();
                    }}
                  >
                    重试
                  </Button>
                )}
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="header-return-published"
                  onClick={() => {
                    activeChange.leaveChange();
                    onClose();
                  }}
                >
                  回到发布版
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      <div className={styles.listSection}>
        <div className={styles.listHeading}>我的草稿</div>
        <Input
          size="sm"
          leadingIcon={GSearch}
          aria-label="搜索我的草稿"
          placeholder="按标题查找"
          value={list.searchInput}
          onChange={(event) => list.setSearchInput(event.target.value)}
          onCompositionStart={list.onCompositionStart}
          onCompositionEnd={(event) => list.onCompositionEnd(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              list.commitSearchNow();
            }
          }}
        />

        {listError ? (
          <ErrorNotice
            message={listError.message}
            requestId={listError.requestId ?? undefined}
            action={
              <Button
                size="sm"
                kind="secondary"
                onClick={() => {
                  void list.refetch();
                }}
              >
                重试
              </Button>
            }
          />
        ) : (
          <div
            className={styles.draftList}
            role="list"
            aria-label="我的草稿快捷切换"
            aria-busy={list.isResultsStale || undefined}
          >
            {list.isLoading || list.isResultsStale ? (
              <div role="status" className={styles.emptyText}>
                正在加载草稿…
              </div>
            ) : list.items.length === 0 ? (
              <div className={styles.emptyText}>
                {list.appliedSearch ? '没有匹配的草稿。' : '还没有已保存的草稿。'}
              </div>
            ) : (
              list.items.map((item) => {
                const isSelected = verifiedActiveId !== null && verifiedActiveId === item.id;
                const domainName = resolveDomainName(session.domains, item.mainDomainId);
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="listitem"
                    disabled={list.isResultsStale}
                    data-switcher-change-id={item.id}
                    className={cx(styles.draftItem, isSelected && styles.draftItemActive)}
                    onClick={() => {
                      if (list.isResultsStale) {
                        return;
                      }
                      activeChange.selectChange(item.id);
                      onClose();
                    }}
                  >
                    <span className={styles.draftMain}>
                      <span className={styles.draftTitle}>{item.title}</span>
                      <span className={styles.draftMeta}>
                        {domainName} · {formatBasedRelease(item.baseRelease)}
                      </span>
                    </span>
                    {isSelected && (
                      <span className={styles.checkMark} aria-hidden="true">
                        <IconCheck size={15} />
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}

        {(list.hasPrevPage || list.hasNextPage) && (
          <div className={styles.pager}>
            <span>第 {list.pageIndex + 1} 页</span>
            <div className={styles.pagerButtons}>
              <Button
                size="sm"
                kind="ghost"
                disabled={!list.hasPrevPage || list.isResultsStale}
                onClick={list.goPrevPage}
              >
                上一页
              </Button>
              <Button
                size="sm"
                kind="ghost"
                disabled={!list.hasNextPage || list.isResultsStale}
                onClick={list.goNextPage}
              >
                下一页
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className={styles.footer}>
        {canCreate ? (
          <Button size="sm" kind="primary" icon={IconPlus} onClick={onRequestCreate}>
            新建改动单
          </Button>
        ) : (
          <span />
        )}
        <Button
          size="sm"
          kind="ghost"
          onClick={() => {
            onClose();
            void navigate(workspace.buildPathWithDomain('/releases'));
          }}
        >
          管理全部改动单
        </Button>
      </div>
    </div>
  );
}
