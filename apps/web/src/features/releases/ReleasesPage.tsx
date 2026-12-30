// 发布与历史页面：提供“改动单”与“发布记录”两个页签，通过页面级查询参数深链审批/发布详情与只读历史，绝不覆盖另一张正在编辑的工作草稿 ?change=。
import { type ReactElement, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useAuthenticatedSession } from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import { type ChangeStatus, getEditableChangeDomains } from '../../shared/api/changes';
import type { MergeReceipt } from '../../shared/api/releases';
import { Button } from '../../shared/ui/Button';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconPlus } from '../../shared/ui/icons';
import { Tabs, type TabItem } from '../../shared/ui/Tabs';
import { ChangeReviewDetail } from './components/ChangeReviewDetail';
import {
  type AwaitingSubview,
  type ChangeListMode,
  ChangeSetManagementSection,
} from './components/ChangeSetManagementSection';
import { ReleaseHistoryDetail } from './components/ReleaseHistoryDetail';
import { ReleaseHistoryList } from './components/ReleaseHistoryList';
import { parsePositiveReleaseParam } from './model/releaseFormatters';
import styles from './ReleasesPage.module.css';

type ReleasesPageTab = 'changes' | 'history';

const PAGE_TABS: readonly TabItem[] = [
  { id: 'changes', label: '改动单' },
  { id: 'history', label: '发布记录' },
];

function parseModeParam(
  raw: string | null,
  isAdmin: boolean,
  isAnyDomainOwner: boolean,
): ChangeListMode {
  if (raw === 'awaiting') {
    return 'awaiting';
  }
  if (raw === 'all' && isAdmin) {
    return 'all';
  }
  if (raw === 'visible_approved') {
    if (isAdmin) {
      return 'all';
    }
    if (isAnyDomainOwner) {
      return 'visible_approved';
    }
  }
  return 'mine';
}

function parseAwaitingSubviewParam(raw: string | null): AwaitingSubview {
  return raw === 'tasks' ? 'tasks' : 'changes';
}

function parseStatusParam(raw: string | null): ChangeStatus {
  if (
    raw === 'draft' ||
    raw === 'in_review' ||
    raw === 'rejected' ||
    raw === 'approved' ||
    raw === 'published' ||
    raw === 'abandoned'
  ) {
    return raw;
  }
  return 'draft';
}

function parsePositiveVersion(raw: string | null): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

/** 渲染“发布与历史”页面：支持改动单与发布记录双页签，?review= 进送审/审批/发布详情，?tab=history&release=N 进只读发布历史详情。 */
export function ReleasesPage(): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const [searchParams, setSearchParams] = useSearchParams();
  const [createOpen, setCreateOpen] = useState(false);

  const { setHeaderSlots } = workspace;
  const canCreate = useMemo(() => getEditableChangeDomains(session).length > 0, [session]);
  const isAnyDomainOwner = useMemo(
    () => session.domains.some((domain) => domain.isOwner),
    [session.domains],
  );

  const rawReleaseParam = searchParams.get('release');
  const hasRawReleaseParam = rawReleaseParam !== null && rawReleaseParam.trim().length > 0;
  const selectedRelease = parsePositiveReleaseParam(rawReleaseParam);

  const activeTab: ReleasesPageTab =
    searchParams.get('tab') === 'history' || hasRawReleaseParam ? 'history' : 'changes';

  const reviewChangeId =
    activeTab === 'changes' ? searchParams.get('review')?.trim() || null : null;
  const requestedVersion = parsePositiveVersion(searchParams.get('version'));
  const highlightedTaskId = searchParams.get('task')?.trim() || null;
  const requestedMergeBatchId =
    activeTab === 'changes' ? searchParams.get('merge')?.trim() || null : null;

  const rawViewParam = searchParams.get('view');
  const listMode = parseModeParam(rawViewParam, session.member.isAdmin, isAnyDomainOwner);
  const awaitingSubview = parseAwaitingSubviewParam(searchParams.get('subview'));
  const listStatus =
    rawViewParam === 'visible_approved' && session.member.isAdmin && !searchParams.get('status')
      ? 'approved'
      : parseStatusParam(searchParams.get('status'));

  const isInDetailView = hasRawReleaseParam || Boolean(reviewChangeId);
  const showHeaderCreate = !isInDetailView && activeTab === 'changes' && canCreate;

  useEffect(() => {
    setHeaderSlots({
      primaryActionSlot: showHeaderCreate ? (
        <Button
          kind="primary"
          size="sm"
          icon={IconPlus}
          data-testid="releases-create-change"
          onClick={() => setCreateOpen(true)}
        >
          新建改动单
        </Button>
      ) : undefined,
    });
    return () => {
      setHeaderSlots({});
    };
  }, [setHeaderSlots, showHeaderCreate]);

  const handleTabChange = useCallback(
    (nextTab: string) => {
      if (nextTab !== 'changes' && nextTab !== 'history') {
        return;
      }
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.delete('review');
          updated.delete('version');
          updated.delete('task');
          updated.delete('merge');
          updated.delete('release');
          if (nextTab === 'history') {
            updated.set('tab', 'history');
          } else {
            updated.delete('tab');
          }
          return updated;
        },
        { replace: false },
      );
    },
    [setSearchParams],
  );

  const handleNavigationStateChange = useCallback(
    (next: { mode: ChangeListMode; awaitingSubview: AwaitingSubview; status: ChangeStatus }) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.delete('tab');
          updated.delete('release');
          if (next.mode === 'mine') {
            updated.delete('view');
          } else {
            updated.set('view', next.mode);
          }

          if (next.mode === 'awaiting') {
            if (next.awaitingSubview === 'tasks') {
              updated.set('subview', 'tasks');
            } else {
              updated.delete('subview');
            }
            updated.delete('status');
          } else if (next.mode === 'visible_approved') {
            updated.delete('subview');
            updated.delete('status');
          } else {
            updated.delete('subview');
            if (next.status === 'draft') {
              updated.delete('status');
            } else {
              updated.set('status', next.status);
            }
          }
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const handleOpenReviewDetail = useCallback(
    (
      changeId: string,
      options?: { version?: number; taskId?: string; mergeBatchId?: string },
    ) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.delete('tab');
          updated.delete('release');
          updated.set('review', changeId);
          if (options?.version !== undefined) {
            updated.set('version', String(options.version));
          } else {
            updated.delete('version');
          }
          if (options?.taskId) {
            updated.set('task', options.taskId);
          } else {
            updated.delete('task');
          }
          if (options?.mergeBatchId) {
            updated.set('merge', options.mergeBatchId);
          } else {
            updated.delete('merge');
          }
          return updated;
        },
        { replace: false },
      );
    },
    [setSearchParams],
  );

  const handleSelectVersion = useCallback(
    (target: number | 'draft') => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.delete('task');
          updated.delete('merge');
          if (target === 'draft') {
            updated.delete('version');
          } else {
            updated.set('version', String(target));
          }
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const handleSelectMergeBatch = useCallback(
    (batchId: string | null) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.delete('version');
          updated.delete('task');
          if (batchId) {
            updated.set('merge', batchId);
          } else {
            updated.delete('merge');
          }
          return updated;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const handleOpenRollbackDraft = useCallback(
    (receipt: MergeReceipt) => {
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.delete('tab');
          updated.delete('release');
          updated.delete('version');
          updated.delete('task');
          updated.set('review', receipt.id);
          if (receipt.mergeBatchId) {
            updated.set('merge', receipt.mergeBatchId);
          } else {
            updated.delete('merge');
          }
          return updated;
        },
        { replace: false },
      );
    },
    [setSearchParams],
  );

  const handleBackToChangesList = useCallback(() => {
    setSearchParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        updated.delete('tab');
        updated.delete('release');
        updated.delete('review');
        updated.delete('version');
        updated.delete('task');
        updated.delete('merge');
        return updated;
      },
      { replace: false },
    );
  }, [setSearchParams]);

  const handleOpenReleaseDetail = useCallback(
    (release: number) => {
      if (!Number.isSafeInteger(release) || release < 1) {
        return;
      }
      setSearchParams(
        (prev) => {
          const updated = new URLSearchParams(prev);
          updated.set('tab', 'history');
          updated.set('release', String(release));
          updated.delete('review');
          updated.delete('version');
          updated.delete('task');
          updated.delete('merge');
          return updated;
        },
        { replace: false },
      );
    },
    [setSearchParams],
  );

  const handleBackToHistoryList = useCallback(() => {
    setSearchParams(
      (prev) => {
        const updated = new URLSearchParams(prev);
        updated.set('tab', 'history');
        updated.delete('release');
        updated.delete('review');
        updated.delete('version');
        updated.delete('task');
        updated.delete('merge');
        return updated;
      },
      { replace: false },
    );
  }, [setSearchParams]);

  return (
    <div className={styles.page} data-testid="releases-page">
      {!isInDetailView && (
        <div className={styles.pageTabs} data-testid="releases-page-tabs">
          <Tabs
            aria-label="发布与历史视图"
            items={PAGE_TABS}
            value={activeTab}
            onValueChange={handleTabChange}
          />
        </div>
      )}

      {hasRawReleaseParam ? (
        selectedRelease !== null ? (
          <ReleaseHistoryDetail
            key={selectedRelease}
            release={selectedRelease}
            onBackToList={handleBackToHistoryList}
            onOpenRollbackDraft={handleOpenRollbackDraft}
          />
        ) : (
          <div className={styles.invalidReleaseBox} data-testid="release-invalid-notice">
            <ErrorNotice
              message="发布号无效，正式发布从发布 1 开始。"
              action={
                <Button size="sm" kind="secondary" onClick={handleBackToHistoryList}>
                  返回发布记录
                </Button>
              }
            />
          </div>
        )
      ) : activeTab === 'history' ? (
        <ReleaseHistoryList onOpenRelease={handleOpenReleaseDetail} />
      ) : reviewChangeId ? (
        <ChangeReviewDetail
          key={reviewChangeId}
          changeId={reviewChangeId}
          requestedVersion={requestedVersion}
          highlightedTaskId={highlightedTaskId}
          requestedMergeBatchId={requestedMergeBatchId}
          onSelectVersion={handleSelectVersion}
          onSelectMergeBatch={handleSelectMergeBatch}
          onBackToList={handleBackToChangesList}
          onOpenReleaseDetail={handleOpenReleaseDetail}
        />
      ) : (
        <ChangeSetManagementSection
          variant="releases"
          externalCreateOpen={createOpen}
          onExternalCreateOpenChange={setCreateOpen}
          controlledMode={listMode}
          controlledAwaitingSubview={awaitingSubview}
          controlledStatus={listStatus}
          onNavigationStateChange={handleNavigationStateChange}
          onOpenReviewDetail={handleOpenReviewDetail}
          onOpenReleaseDetail={handleOpenReleaseDetail}
        />
      )}
    </div>
  );
}
