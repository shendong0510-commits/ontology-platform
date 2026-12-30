// 数据资产“数据表”浏览视图：组装共享 TablePicker 浏览模式，支持无连接时原位直接登记，表合格时提供直达建对象入口。
import { useQueryClient } from '@tanstack/react-query';
import {
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  useAuthenticatedSession,
  useRequestClient,
} from '../../app/session/SessionContext';
import { useWorkspace, useWritableChange } from '../../app/WorkspaceContext';
import { canAccessChanges, getEditableChangeDomains } from '../../shared/api/changes';
import {
  buildDataConnectionDetailQueryKey,
  type ChangeReceipt,
  type DataConnectionDetailRecord,
  invalidateDataConnectionQueries,
} from '../../shared/api/dataConnections';
import { invalidateDataCatalogQueries, type TableMapping } from '../../shared/api/dataTables';
import { getWritableDefinitionDomains } from '../../shared/api/definitions';
import {
  type TableBrowseActionContext,
  TablePicker,
  type TablePickerConnectionTrigger,
} from '../../shared/data-assets';
import { Button } from '../../shared/ui/Button';
import { useToast } from '../../shared/ui/Toast';
import {
  buildConnectionViewScopeKey,
  readScopedConnectionViewState,
  type RecoverableWizardDraft,
  writeScopedConnectionViewState,
} from './connectionStateStore';
import styles from './DataConnectionsPage.module.css';
import { TableObjectPreview } from './TableObjectPreview';
import { RegisterConnectionDialog } from './RegisterConnectionDialog';
import { resolveTableMappingNavigation } from './tableMappingNavigation';

export interface DataTablesViewProps {
  canRead: boolean;
  connectionFilterTrigger: TablePickerConnectionTrigger | null;
  onConnectionFilterConsumed: (token: number) => void;
  initialTableId: string | null;
  onNavigateConnections: () => void;
}

let handoffTokenSeq = 0;

function createTableHandoffToken(): string {
  handoffTokenSeq += 1;
  return `${Date.now()}-${handoffTokenSeq}`;
}

/**
 * 渲染数据资产页的“数据表”浏览视图：
 * - 尚未登记连接时允许管理员原位直接登记并保留当前分组；
 * - 权限齐备且表已核实未占用时提供“从此表新建对象”直达入口，不以先手工建改动单为前提。
 */
export function DataTablesView({
  canRead,
  connectionFilterTrigger,
  onConnectionFilterConsumed,
  initialTableId,
  onNavigateConnections,
}: DataTablesViewProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const writableChange = useWritableChange();
  const { show } = useToast();
  const {
    setHeaderSlots,
    setInspector,
    queryScope,
    activeDomain,
    buildPathWithDomain,
  } = useWorkspace();

  const isAdmin = session.member.isAdmin;
  const activeDomainId = activeDomain?.id ?? null;
  const scopeKey = useMemo(() => buildConnectionViewScopeKey(queryScope), [queryScope]);

  const [registerOpen, setRegisterOpen] = useState(false);
  const [openingDefinitionId, setOpeningDefinitionId] = useState<string | null>(null);
  const [wizardDraft, setWizardDraft] = useState<RecoverableWizardDraft | null>(() =>
    isAdmin ? readScopedConnectionViewState(queryScope).wizardDraft : null,
  );
  const prevScopeKeyRef = useRef(scopeKey);
  const openDefAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      openDefAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) {
      return;
    }
    prevScopeKeyRef.current = scopeKey;
    openDefAbortRef.current?.abort();
    openDefAbortRef.current = null;
    setOpeningDefinitionId(null);
    setRegisterOpen(false);
    setWizardDraft(isAdmin ? readScopedConnectionViewState(queryScope).wizardDraft : null);
  }, [isAdmin, queryScope, scopeKey]);

  const canCreateObject = useMemo(() => {
    const writableDomains = getWritableDefinitionDomains(session);
    if (writableDomains.length === 0) {
      return false;
    }
    const canOpenChange =
      canAccessChanges(session) && getEditableChangeDomains(session).length > 0;
    return canOpenChange || Boolean(writableChange);
  }, [session, writableChange]);

  useEffect(() => {
    setHeaderSlots({});
    setInspector(null);
    return () => {
      setHeaderSlots({});
      setInspector(null);
    };
  }, [setHeaderSlots, setInspector]);

  const handleWizardDraftChange = useCallback(
    (nextDraft: RecoverableWizardDraft | null) => {
      setWizardDraft(nextDraft);
      writeScopedConnectionViewState(queryScope, { wizardDraft: nextDraft });
    },
    [queryScope],
  );

  const openRegisterWizard = useCallback(() => {
    if (!isAdmin) {
      return;
    }
    setRegisterOpen(true);
  }, [isAdmin]);

  const handleRegistered = useCallback(
    async (detail: DataConnectionDetailRecord | null, receipt: ChangeReceipt) => {
      setRegisterOpen(false);
      setWizardDraft(null);
      writeScopedConnectionViewState(queryScope, {
        selectedConnectionId: receipt.id,
        statusFilter: 'all',
        wizardDraft: null,
      });

      if (detail) {
        queryClient.setQueryData(
          buildDataConnectionDetailQueryKey(queryScope, receipt.id, activeDomainId),
          detail,
        );
      }

      await invalidateDataConnectionQueries(queryClient, queryScope, {
        connectionId: receipt.id,
        includeCatalogs: true,
      });
      await invalidateDataCatalogQueries(queryClient, queryScope, {
        connectionId: receipt.id,
      });

      if (detail) {
        if (detail.data.status === 'enabled') {
          show({
            title: '数据连接已登记并启用。',
            tone: 'ok',
          });
        } else {
          show({
            title: '数据连接已登记（当前保持停用）',
            description: '服务端复测未满足启用条件，请在连接详情中查看未通过项原因。',
            tone: 'warn',
          });
        }
      } else {
        show({
          title: '数据连接已提交登记',
          description: '正在读取连接最新状态与检测结论。',
          tone: 'info',
        });
      }
    },
    [activeDomainId, queryClient, queryScope, show],
  );

  // 平台减少重复定位的快捷跳转：仅传递稳定表 ID、修订与最少授权校验信息，保留当前分组上下文，不传详情、列结构或业务值
  const handleCreateObjectFromTable = useCallback(
    (context: TableBrowseActionContext) => {
      const targetPath = buildPathWithDomain('/object-types');
      const returnTo = buildPathWithDomain(`${location.pathname}${location.search}`);
      navigate(targetPath, {
        state: {
          createObjectFromTable: {
            token: createTableHandoffToken(),
            tableId: context.tableId,
            expectedRevision: context.revision,
            memberId: session.member.id,
            authzGeneration: session.authzGeneration,
            release: queryScope.release,
            returnTo,
          },
        },
      });
    },
    [
      buildPathWithDomain,
      location.pathname,
      location.search,
      navigate,
      queryScope.release,
      session.authzGeneration,
      session.member.id,
    ],
  );

  // 点击数据表已发布挂接定义时，单次请求核实真实 document.kind 与建模权限并直达对应独立详情页
  const handleOpenMappingDefinition = useCallback(
    async (mapping: TableMapping) => {
      const definitionId = mapping.definitionId.trim();
      if (!definitionId) {
        return;
      }
      openDefAbortRef.current?.abort();
      const controller = new AbortController();
      openDefAbortRef.current = controller;
      setOpeningDefinitionId(definitionId);

      try {
        const outcome = await resolveTableMappingNavigation({
          requestClient,
          session,
          definitionId,
          signal: controller.signal,
        });
        if (controller.signal.aborted || openDefAbortRef.current !== controller) {
          return;
        }
        if (outcome.status === 'navigate') {
          void navigate(outcome.path);
          return;
        }
        if (outcome.status === 'rejected') {
          show({ title: outcome.message, tone: outcome.tone });
        }
      } finally {
        if (openDefAbortRef.current === controller) {
          openDefAbortRef.current = null;
          setOpeningDefinitionId(null);
        }
      }
    },
    [navigate, requestClient, session, show],
  );

  // 仅当权限齐备且表经统一未占用核实通过时渲染主动作，不放无效按钮
  const renderBrowseActions = useCallback(
    (context: TableBrowseActionContext) => {
      if (!canCreateObject || !context.canUseForNewObject) {
        return null;
      }
      return (
        <Button
          kind="primary"
          size="sm"
          data-testid="table-create-object-btn"
          onClick={() => handleCreateObjectFromTable(context)}
        >
          从此表新建对象
        </Button>
      );
    },
    [canCreateObject, handleCreateObjectFromTable],
  );

  return (
    <div className={styles.tablesBody} data-testid="data-tables-view">
      {isAdmin && wizardDraft && !registerOpen && (
        <div role="status" className={styles.draftRecoveryBar}>
          <span className={styles.draftRecoveryText}>
            有未完成的数据连接登记草稿
            {wizardDraft.values.name.trim() ? `（${wizardDraft.values.name.trim()}）` : ''}。
          </span>
          <div className={styles.draftRecoveryActions}>
            <Button kind="secondary" size="sm" onClick={openRegisterWizard}>
              继续登记
            </Button>
            <Button
              kind="ghost"
              size="sm"
              onClick={() => handleWizardDraftChange(null)}
            >
              清空草稿
            </Button>
          </div>
        </div>
      )}

      <TablePicker
        mode="browse"
        requestClient={requestClient}
        queryScope={queryScope}
        domainId={activeDomainId}
        canRead={canRead}
        isAdmin={isAdmin}
        stateKey="data-assets-browse"
        initialConnectionFilter={connectionFilterTrigger}
        onConnectionFilterConsumed={onConnectionFilterConsumed}
        initialTableId={initialTableId}
        renderBrowseActions={renderBrowseActions}
        renderAuthorizedPreview={(context) => (
          <TableObjectPreview
            key={JSON.stringify([
              queryScope, context.table.id, context.table.revision, context.table.snapshotId,
              context.mappings,
            ])}
            {...context}
          />
        )}
        openingDefinitionId={openingDefinitionId}
        onOpenMappingDefinition={(mapping) => {
          void handleOpenMappingDefinition(mapping);
        }}
        onRegisterConnection={isAdmin ? openRegisterWizard : undefined}
        onNavigateConnections={onNavigateConnections}
        className={styles.tablesPickerFill}
      />

      {isAdmin && (
        <RegisterConnectionDialog
          open={registerOpen}
          onOpenChange={setRegisterOpen}
          queryScope={queryScope}
          activeDomainId={activeDomainId}
          initialDraft={wizardDraft}
          onDraftChange={handleWizardDraftChange}
          onRegistered={handleRegistered}
        />
      )}
    </div>
  );
}
