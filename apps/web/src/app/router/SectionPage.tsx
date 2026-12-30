// 工作台按需加载页面路由：负责权限门控与各业务页面懒加载，保留业务域与改动单查询上下文。
import { lazy, type ReactElement, Suspense } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { canAccessChanges } from '../../shared/api/changes';
import { Button } from '../../shared/ui/Button';
import { EmptyState } from '../../shared/ui/EmptyState';
import { canAccessNavItem, NAV_ITEMS, type NavItemId } from './navigation';
import { useAuthenticatedSession } from '../session/SessionContext';
import { useWorkspace } from '../WorkspaceContext';

const LazyOverviewPage = lazy(() =>
  import('../../features/overview/OverviewPage').then((mod) => ({ default: mod.OverviewPage })),
);
const LazyOverviewChangesSection = lazy(() =>
  import('../../features/releases/components/ChangeSetManagementSection').then((mod) => ({
    default: mod.ChangeSetManagementSection,
  })),
);
const LazyCreateChangeDialog = lazy(() =>
  import('../../features/releases/components/CreateChangeDialog').then((mod) => ({
    default: mod.CreateChangeDialog,
  })),
);
const LazyObjectTypesPage = lazy(() =>
  import('../../features/object-types/ObjectTypesPage').then((mod) => ({
    default: mod.ObjectTypesPage,
  })),
);
const LazyCreateObjectInPlaceHost = lazy(() =>
  import('../../features/object-types/components/CreateObjectInPlaceHost').then((mod) => ({
    default: mod.CreateObjectInPlaceHost,
  })),
);
const LazyLinkTypesPage = lazy(() =>
  import('../../features/link-types/LinkTypesPage').then((mod) => ({
    default: mod.LinkTypesPage,
  })),
);
const LazyTypeGraphPage = lazy(() =>
  import('../../features/type-graph/TypeGraphPage').then((mod) => ({
    default: mod.TypeGraphPage,
  })),
);
const LazyReusablePage = lazy(() =>
  import('../../features/reusable/ReusablePage').then((mod) => ({
    default: mod.ReusablePage,
  })),
);
const LazyActionTypesPage = lazy(() =>
  import('../../features/action-types/ActionTypesPage').then((mod) => ({
    default: mod.ActionTypesPage,
  })),
);
const LazyRulesPage = lazy(() =>
  import('../../features/rules/RulesPage').then((mod) => ({
    default: mod.RulesPage,
  })),
);
const LazyExplorePage = lazy(() =>
  import('../../features/explore/ExplorePage').then((mod) => ({
    default: mod.ExplorePage,
  })),
);
const LazyHealthPage = lazy(() =>
  import('../../features/health/HealthPage').then((mod) => ({
    default: mod.HealthPage,
  })),
);
const LazyReleasesPage = lazy(() =>
  import('../../features/releases/ReleasesPage').then((mod) => ({ default: mod.ReleasesPage })),
);
const LazyActionLogPage = lazy(() =>
  import('../../features/action-log/ActionLogPage').then((mod) => ({ default: mod.ActionLogPage })),
);
const LazyConsumerAppsPage = lazy(() =>
  import('../../features/consumer-apps/ConsumerAppsPage').then((mod) => ({
    default: mod.ConsumerAppsPage,
  })),
);
const LazyMembersPage = lazy(() =>
  import('../../features/members/MembersPage').then((mod) => ({ default: mod.MembersPage })),
);
const LazyDomainsPage = lazy(() =>
  import('../../features/members/DomainsPage').then((mod) => ({ default: mod.DomainsPage })),
);
const LazySettingsPage = lazy(() =>
  import('../../features/settings/SettingsPage').then((mod) => ({ default: mod.SettingsPage })),
);
const LazyDataConnectionsPage = lazy(() =>
  import('../../features/data-assets/DataConnectionsPage').then((mod) => ({
    default: mod.DataConnectionsPage,
  })),
);

export interface SectionPageProps {
  itemId: NavItemId;
}

/** 按路由编号渲染对应工作台页面；访问控制通过后按需懒加载已开放页面，其余页面呈现简短不可用说明。 */
export default function SectionPage({ itemId }: SectionPageProps): ReactElement {
  const session = useAuthenticatedSession();
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const item = NAV_ITEMS.find((entry) => entry.id === itemId);
  if (!item) {
    return (
      <EmptyState
        message="未找到对应页面。"
        action={
          <Button
            kind="primary"
            onClick={() => {
              void navigate(workspace.buildPathWithDomain('/'));
            }}
          >
            返回总览
          </Button>
        }
      />
    );
  }

  const canAccess = canAccessNavItem(item, session, workspace.activeDomain);

  if (item.id === 'action-logs') {
    const requestedOperationId = searchParams.get('operation')?.trim() || null;
    if (!canAccess && !requestedOperationId) {
      return (
        <EmptyState
          icon={item.icon}
          message="无权访问此页面。"
          action={
            <Button
              kind="primary"
              onClick={() => {
                void navigate(workspace.buildPathWithDomain('/'));
              }}
            >
              返回总览
            </Button>
          }
        />
      );
    }

    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载行动记录…</div>}>
        <LazyActionLogPage canReadList={canAccess} />
      </Suspense>
    );
  }

  if (!canAccess) {
    return (
      <EmptyState
        icon={item.icon}
        message="无权访问此页面。"
        action={
          <Button
            kind="primary"
            onClick={() => {
              void navigate(workspace.buildPathWithDomain('/'));
            }}
          >
            返回总览
          </Button>
        }
      />
    );
  }

  if (item.id === 'overview') {
    const showChanges = canAccessChanges(session);
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载总览…</div>}>
        <LazyOverviewPage
          changesSection={
            showChanges ? (
              <Suspense fallback={<div role="status">正在加载我的改动单…</div>}>
                <LazyOverviewChangesSection variant="overview" />
              </Suspense>
            ) : null
          }
        />
      </Suspense>
    );
  }

  if (item.id === 'object-types') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载对象类型…</div>}>
        <LazyObjectTypesPage
          renderCreateChangeDialog={({ open, onOpenChange, onCreated }) =>
            open ? (
              <Suspense fallback={null}>
                <LazyCreateChangeDialog
                  open={open}
                  onOpenChange={onOpenChange}
                  onCreated={onCreated}
                />
              </Suspense>
            ) : null
          }
        />
      </Suspense>
    );
  }

  if (item.id === 'link-types') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载链接类型…</div>}>
        <LazyLinkTypesPage
          renderCreateChangeDialog={({ open, onOpenChange, onCreated }) =>
            open ? (
              <Suspense fallback={null}>
                <LazyCreateChangeDialog
                  open={open}
                  onOpenChange={onOpenChange}
                  onCreated={onCreated}
                />
              </Suspense>
            ) : null
          }
        />
      </Suspense>
    );
  }

  if (item.id === 'type-graph') {
    const renderChangeDialog = ({
      open,
      onOpenChange,
      onCreated,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      onCreated?: (changeId: string) => void;
    }) =>
      open ? (
        <Suspense fallback={null}>
          <LazyCreateChangeDialog
            open={open}
            onOpenChange={onOpenChange}
            onCreated={onCreated}
          />
        </Suspense>
      ) : null;

    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载类型图…</div>}>
        <LazyTypeGraphPage
          renderCreateChangeDialog={renderChangeDialog}
          renderCreateObjectFlow={({
            mounted,
            request,
            onRequestConsumed,
            onObjectCreated,
          }) =>
            mounted ? (
              <Suspense fallback={null}>
                <LazyCreateObjectInPlaceHost
                  request={request}
                  onRequestConsumed={onRequestConsumed}
                  onObjectCreated={onObjectCreated}
                  renderCreateChangeDialog={renderChangeDialog}
                />
              </Suspense>
            ) : null
          }
        />
      </Suspense>
    );
  }

  if (item.id === 'reusable') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载可复用定义…</div>}>
        <LazyReusablePage
          renderCreateChangeDialog={({ open, onOpenChange, onCreated }) =>
            open ? (
              <Suspense fallback={null}>
                <LazyCreateChangeDialog
                  open={open}
                  onOpenChange={onOpenChange}
                  onCreated={onCreated}
                />
              </Suspense>
            ) : null
          }
        />
      </Suspense>
    );
  }

  if (item.id === 'action-types') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载行动类型…</div>}>
        <LazyActionTypesPage
          renderCreateChangeDialog={({ open, onOpenChange, onCreated }) =>
            open ? (
              <Suspense fallback={null}>
                <LazyCreateChangeDialog
                  open={open}
                  onOpenChange={onOpenChange}
                  onCreated={onCreated}
                />
              </Suspense>
            ) : null
          }
        />
      </Suspense>
    );
  }

  if (item.id === 'rules') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载函数与查询…</div>}>
        <LazyRulesPage
          renderCreateChangeDialog={({ open, onOpenChange, onCreated }) =>
            open ? (
              <Suspense fallback={null}>
                <LazyCreateChangeDialog
                  open={open}
                  onOpenChange={onOpenChange}
                  onCreated={onCreated}
                />
              </Suspense>
            ) : null
          }
        />
      </Suspense>
    );
  }

  if (item.id === 'explore') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载对象浏览…</div>}>
        <LazyExplorePage />
      </Suspense>
    );
  }

  if (item.id === 'health') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载健康检查…</div>}>
        <LazyHealthPage />
      </Suspense>
    );
  }

  if (item.id === 'releases') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载发布与历史…</div>}>
        <LazyReleasesPage />
      </Suspense>
    );
  }

  if (item.id === 'apps') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载消费应用…</div>}>
        <LazyConsumerAppsPage />
      </Suspense>
    );
  }

  if (item.id === 'members') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载成员与权限…</div>}>
        <LazyMembersPage />
      </Suspense>
    );
  }

  if (item.id === 'domains') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载分组…</div>}>
        <LazyDomainsPage />
      </Suspense>
    );
  }

  if (item.id === 'settings') {
    return (
      <Suspense key={item.id} fallback={<div role="status">正在加载平台设置…</div>}>
        <LazySettingsPage />
      </Suspense>
    );
  }

  if (item.id === 'data-assets') {
    const tab = searchParams.get('tab');
    if (!tab || tab === 'status' || tab === 'connections') {
      return (
        <Suspense key={item.id} fallback={<div role="status">正在加载数据资产…</div>}>
          <LazyDataConnectionsPage />
        </Suspense>
      );
    }

    return (
      <EmptyState
        icon={item.icon}
        message={`${item.label}该视图暂不可用。`}
        action={
          <Button
            kind="secondary"
            onClick={() => {
              void navigate(workspace.buildPathWithDomain('/data-assets?tab=connections'));
            }}
          >
            查看数据连接
          </Button>
        }
      />
    );
  }

  return (
    <EmptyState
      icon={item.icon}
      message={`${item.label}暂不可用。`}
      action={
        <Button
          kind="secondary"
          onClick={() => {
            void navigate(workspace.buildPathWithDomain('/'));
          }}
        >
          返回总览
        </Button>
      }
    />
  );
}
