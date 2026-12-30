// 成员与权限主页面：管理员按页签与 URL 同步成员、分组与数据范围子视图，分组负责人仅管理当前可控分组的成员。
import { type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import {
  shouldIgnoreReadError,
  toUiError,
  useDefinitionCatalog,
} from '../../shared/api/accessApi';
import type { SessionDomain } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { cx } from '../../shared/ui/cx';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconRefresh } from '../../shared/ui/icons';
import { type TabItem, Tabs } from '../../shared/ui/Tabs';
import { DataScopePanel, type DataScopeSection } from './DataScopePanel';
import { DomainMembersPanel } from './DomainMembersPanel';
import { DomainsPanel } from './DomainsPanel';
import styles from './MembersCommon.module.css';
import { PlantsPanel } from './PlantsPanel';
import { PlatformMembersPanel } from './PlatformMembersPanel';

type MembersTabId = 'members' | 'domains' | 'data-scope';
type AdminMembersScope = 'platform' | 'domain';

function canManageDomainMembers(domain: SessionDomain): boolean {
  return domain.isOwner || domain.operations.includes('domain.manage_members');
}

function parseDataScopeSection(raw: string | null): DataScopeSection {
  if (
    raw === 'member-plants' ||
    raw === 'groups' ||
    raw === 'sensitive-releases' ||
    raw === 'plants'
  ) {
    return raw;
  }
  return 'plants';
}

/** 渲染 /members 页面：保留 from=workspace 等参数，将页签、状态与数据范围子视图稳定落在 URL 中。 */
export function MembersPage(): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const [searchParams, setSearchParams] = useSearchParams();
  const [adminMembersScope, setAdminMembersScope] = useState<AdminMembersScope>('platform');
  const prevStatusParamRef = useRef<string | null>(searchParams.get('status'));

  const canManagePlatformMembers =
    session.member.isAdmin ||
    session.domains.some((domain) => domain.operations.includes('platform.manage_members'));
  const canManageDomains =
    session.member.isAdmin ||
    session.domains.some((domain) => domain.operations.includes('platform.manage_domains'));
  const canManageDataScope =
    session.member.isAdmin ||
    session.domains.some((domain) => domain.operations.includes('platform.manage_data_scope'));

  const {
    catalog,
    isLoading: isCatalogLoading,
    isFetching: isCatalogFetching,
    error: catalogError,
    refetch: refetchCatalog,
  } = useDefinitionCatalog({
    requestClient,
    queryScope: workspace.queryScope,
    enabled: canManageDataScope,
  });
  const hasCatalogError = Boolean(catalogError && !shouldIgnoreReadError(catalogError));
  const showDataScopeTab = canManageDataScope && !hasCatalogError && catalog.hasDataScopeDefinitions;

  const rawStatus = searchParams.get('status');

  // 通过初始化进度条点击 /members?status=pending 时确保回到平台成员待加入视图
  useEffect(() => {
    if (rawStatus === 'pending' && prevStatusParamRef.current !== 'pending') {
      setAdminMembersScope('platform');
    }
    prevStatusParamRef.current = rawStatus;
  }, [rawStatus]);

  const ownerManagedDomain = useMemo<SessionDomain | null>(() => {
    if (workspace.activeDomain && canManageDomainMembers(workspace.activeDomain)) {
      return workspace.activeDomain;
    }
    return session.domains.find(canManageDomainMembers) ?? null;
  }, [session.domains, workspace.activeDomain]);

  const handleTabChange = useCallback(
    (nextTab: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (nextTab === 'members') {
            next.delete('tab');
            next.delete('scope');
            next.delete('grantDomain');
            next.delete('grantMember');
          } else if (nextTab === 'domains') {
            next.set('tab', 'domains');
            next.delete('status');
            next.delete('scope');
            next.delete('grantDomain');
            next.delete('grantMember');
          } else if (nextTab === 'data-scope') {
            next.set('tab', 'data-scope');
            next.delete('status');
            if (!next.get('scope')) {
              next.set('scope', 'plants');
            }
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const handleDataScopeSectionChange = useCallback(
    (nextSection: DataScopeSection) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.set('tab', 'data-scope');
          next.set('scope', nextSection);
          next.delete('status');
          if (nextSection !== 'member-plants') {
            next.delete('grantDomain');
            next.delete('grantMember');
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // 非平台成员管理员（即分组负责人）：仅可查看并管理当前可控分组的成员，绝不请求平台成员总表
  if (!canManagePlatformMembers) {
    if (!ownerManagedDomain) {
      return (
        <div className={styles.page}>
          <EmptyState message="当前分组暂无可管理的成员权限。" />
        </div>
      );
    }

    return (
      <div className={styles.page}>
        <DomainMembersPanel
          key={ownerManagedDomain.id}
          domainId={ownerManagedDomain.id}
          domainName={ownerManagedDomain.name}
          canManage
        />
      </div>
    );
  }

  const rawTab = searchParams.get('tab');
  const rawScope = searchParams.get('scope');
  const isPlantsEntry = rawTab === 'plants' && canManageDataScope;
  const isDataScopeUrl = rawTab === 'data-scope' && canManageDataScope;
  const waitingForCatalog = isCatalogLoading && (isDataScopeUrl || isPlantsEntry);
  const isStandalonePlants = isPlantsEntry && !showDataScopeTab && !isCatalogLoading;

  let activeTab: MembersTabId = 'members';
  if (rawTab === 'domains' && canManageDomains) {
    activeTab = 'domains';
  } else if ((rawTab === 'data-scope' || isPlantsEntry) && showDataScopeTab) {
    activeTab = 'data-scope';
  }

  // 从初始化进度点“维护范围值清单”（/members?tab=plants）始终落到范围值清单子视图
  const activeDataScopeSection: DataScopeSection = isPlantsEntry
    ? 'plants'
    : parseDataScopeSection(rawScope);

  const tabItems: TabItem[] = [{ id: 'members', label: '成员' }];
  if (canManageDomains) {
    tabItems.push({ id: 'domains', label: '分组' });
  }
  if (showDataScopeTab) {
    tabItems.push({ id: 'data-scope', label: '数据范围' });
  }

  const activeAdminDomain = workspace.activeDomain;
  const effectiveAdminScope: AdminMembersScope =
    activeAdminDomain && adminMembersScope === 'domain' && rawStatus !== 'pending'
      ? 'domain'
      : 'platform';

  const isDataScopeBlockedByCatalogError = isDataScopeUrl && !waitingForCatalog && hasCatalogError;
  const showMembersScopeSwitch =
    !waitingForCatalog &&
    !isStandalonePlants &&
    !isDataScopeBlockedByCatalogError &&
    activeTab === 'members';

  const catalogErrorNotice = hasCatalogError ? (
    <ErrorNotice
      message={toUiError(catalogError, '无法读取定义目录，请重试。').message}
      requestId={toUiError(catalogError).requestId ?? undefined}
      action={
        <Button
          kind="secondary"
          size="sm"
          icon={IconRefresh}
          loading={isCatalogFetching}
          onClick={() => void refetchCatalog()}
        >
          重试
        </Button>
      }
    />
  ) : null;

  return (
    <div className={styles.page}>
      <div className={styles.tabsBar}>
        <Tabs
          aria-label="成员与权限分区"
          items={tabItems}
          value={
            isStandalonePlants || waitingForCatalog || isDataScopeBlockedByCatalogError
              ? ''
              : activeTab
          }
          onValueChange={handleTabChange}
          className={styles.tabsFlex}
        />

        {showMembersScopeSwitch &&
          (activeAdminDomain ? (
            <div className={styles.scopeSwitch} role="group" aria-label="成员范围切换">
              <button
                type="button"
                aria-pressed={effectiveAdminScope === 'platform'}
                className={cx(
                  styles.scopeButton,
                  effectiveAdminScope === 'platform' && styles.scopeButtonActive,
                )}
                onClick={() => setAdminMembersScope('platform')}
              >
                <span className={styles.scopeButtonText}>平台成员</span>
              </button>
              <button
                type="button"
                aria-pressed={effectiveAdminScope === 'domain'}
                title={`组内成员：${activeAdminDomain.name}`}
                className={cx(
                  styles.scopeButton,
                  effectiveAdminScope === 'domain' && styles.scopeButtonActive,
                )}
                onClick={() => {
                  setAdminMembersScope('domain');
                  if (rawStatus) {
                    setSearchParams(
                      (prev) => {
                        const next = new URLSearchParams(prev);
                        next.delete('status');
                        return next;
                      },
                      { replace: true },
                    );
                  }
                }}
              >
                <span className={styles.scopeButtonText}>组内：{activeAdminDomain.name}</span>
              </button>
            </div>
          ) : (
            <span className={styles.scopeHint}>全平台成员</span>
          ))}
      </div>

      {!isDataScopeBlockedByCatalogError && catalogErrorNotice}

      {waitingForCatalog ? (
        <div role="status" className={styles.loadingText}>
          正在加载…
        </div>
      ) : isDataScopeBlockedByCatalogError ? (
        catalogErrorNotice
      ) : isStandalonePlants ? (
        <div className={styles.section} data-testid="standalone-plants-section">
          <PlantsPanel showTitle />
        </div>
      ) : activeTab === 'domains' ? (
        <DomainsPanel />
      ) : activeTab === 'data-scope' ? (
        <DataScopePanel
          section={activeDataScopeSection}
          onSectionChange={handleDataScopeSectionChange}
          sensitiveProperties={catalog.sensitiveProperties}
          onReloadCatalog={refetchCatalog}
        />
      ) : effectiveAdminScope === 'domain' && activeAdminDomain ? (
        <DomainMembersPanel
          key={activeAdminDomain.id}
          domainId={activeAdminDomain.id}
          domainName={activeAdminDomain.name}
          canManage
          hideHeaderTitle
        />
      ) : (
        <PlatformMembersPanel />
      )}
    </div>
  );
}

export default MembersPage;
