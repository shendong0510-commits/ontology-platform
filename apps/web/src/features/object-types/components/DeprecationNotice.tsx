// 停用信息统一展示块：复用在对象/属性的只读与编辑视图中，解析可见替代项跳转且对无权替代项仅作客观提示、不泄露 UUID。
import { useQuery } from '@tanstack/react-query';
import { type ReactElement, type RefObject, useMemo } from 'react';
import { Link } from 'react-router';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import {
  buildDefinitionDetailQueryKey,
  buildDefinitionNavigationPath,
  type DefinitionDetailRecord,
  type Deprecation,
  getDefinition,
} from '../../../shared/api/definitions';
import { ApiProblemError, isAbortOrStaleError } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { StatusDot } from '../../../shared/ui/StatusDot';
import { checkDeprecationDeadlinePassed, isReplacementHidden } from '../model/deprecation';
import styles from './DeprecationNotice.module.css';

export interface ReplacementPropertyRef {
  readonly stableId?: string;
  readonly rowKey?: string;
  readonly name?: string;
  readonly apiName?: string;
}

export interface DeprecationNoticeProps {
  readonly targetKind: 'objectType' | 'property';
  readonly deprecation: Deprecation | undefined;
  readonly changeId?: string | null;
  readonly siblingProperties?: readonly ReplacementPropertyRef[];
  readonly onSelectReplacementProperty?: (stableId: string) => void;
  /** 仅可写编辑态传入，只读视图绝不显示编辑或恢复动作。 */
  readonly onEditDeprecation?: () => void;
  readonly onRestoreActive?: () => void;
  readonly editButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly restoreButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly disabled?: boolean;
  readonly compact?: boolean;
}

/** 渲染已停用对象类型或属性的停用原因、期限与替代方案，绝不暴露内部 UUID。 */
export function DeprecationNotice({
  targetKind,
  deprecation,
  changeId = null,
  siblingProperties = [],
  onSelectReplacementProperty,
  onEditDeprecation,
  onRestoreActive,
  editButtonRef,
  restoreButtonRef,
  disabled = false,
  compact = false,
}: DeprecationNoticeProps): ReactElement | null {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const replacedBy = deprecation?.replacedBy?.trim() ?? '';
  const hasNoReplacementReason = Boolean(deprecation?.noReplacementReason?.trim());
  const hiddenReplacement = isReplacementHidden('deprecated', deprecation);

  const shouldResolveObjectReplacement = targetKind === 'objectType' && replacedBy.length > 0;

  const replacementQueryKey = useMemo(
    () =>
      shouldResolveObjectReplacement
        ? buildDefinitionDetailQueryKey(workspace.queryScope, replacedBy, changeId, {
            domainScope: workspace.selectedDomainValue,
          })
        : (['definitions:replacement-detail:idle'] as const),
    [
      shouldResolveObjectReplacement,
      workspace.queryScope,
      workspace.selectedDomainValue,
      replacedBy,
      changeId,
    ],
  );

  const replacementQuery = useQuery<DefinitionDetailRecord>({
    queryKey: replacementQueryKey,
    enabled: shouldResolveObjectReplacement,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      getDefinition(requestClient, replacedBy, {
        change: changeId ?? undefined,
        signal,
      }),
  });

  if (!deprecation) {
    return null;
  }

  const deadlineCheck = checkDeprecationDeadlinePassed(
    deprecation.deadline,
    session.settings.businessTimezone,
  );

  const renderReplacementValue = (): ReactElement => {
    if (hasNoReplacementReason) {
      return <span>{deprecation.noReplacementReason}</span>;
    }

    if (hiddenReplacement || !replacedBy) {
      return (
        <span className={styles.mutedText} data-testid="deprecation-hidden-replacement">
          已指定替代项（当前无权查看）
        </span>
      );
    }

    if (targetKind === 'property') {
      const matchedProp = siblingProperties.find((prop) => prop.stableId === replacedBy);
      if (!matchedProp) {
        return <span className={styles.mutedText}>已指定替代属性（当前不可见）</span>;
      }
      const label = matchedProp.name?.trim() || matchedProp.apiName?.trim() || '查看替代属性';
      if (onSelectReplacementProperty) {
        return (
          <button
            type="button"
            className={styles.replacementButton}
            data-testid="deprecation-replacement-link"
            onClick={() => onSelectReplacementProperty(replacedBy)}
          >
            {label}
          </button>
        );
      }
      return <span>{label}</span>;
    }

    const isCancelledOrStale = Boolean(
      replacementQuery.error && isAbortOrStaleError(replacementQuery.error),
    );
    if (replacementQuery.isPending || (isCancelledOrStale && replacementQuery.isFetching)) {
      return <span className={styles.mutedText}>正在读取替代项…</span>;
    }

    if (replacementQuery.error && !isCancelledOrStale) {
      if (
        replacementQuery.error instanceof ApiProblemError &&
        (replacementQuery.error.problem.status === 403 ||
          replacementQuery.error.problem.status === 404)
      ) {
        return (
          <span className={styles.mutedText} data-testid="deprecation-hidden-replacement">
            已指定替代项（当前无权查看）
          </span>
        );
      }
      return (
        <span className={styles.inlineRetry}>
          <span className={styles.mutedText}>替代项读取失败</span>
          <Button
            size="sm"
            kind="ghost"
            onClick={() => {
              void replacementQuery.refetch();
            }}
          >
            重试
          </Button>
        </span>
      );
    }

    const targetDoc = replacementQuery.data?.data.document;
    const targetLabel =
      targetDoc?.name?.trim() || targetDoc?.apiName?.trim() || '查看替代对象类型';
    const targetHref = buildDefinitionNavigationPath({
      kind: 'objectType',
      id: replacedBy,
      domainId: targetDoc?.domainId,
      fallbackDomainValue: workspace.selectedDomainValue,
      changeId: changeId ?? null,
      visibleDomains: session.domains,
    });

    if (!targetHref) {
      return <span>{targetLabel}</span>;
    }

    return (
      <Link
        to={targetHref}
        className={styles.replacementLink}
        data-testid="deprecation-replacement-link"
      >
        {targetLabel}
      </Link>
    );
  };

  return (
    <section
      className={cx(styles.notice, compact && styles.compact)}
      aria-label="停用信息"
      data-testid={
        targetKind === 'objectType' ? 'object-deprecation-notice' : 'property-deprecation-notice'
      }
    >
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          {deprecation.deadline && (
            <span className={styles.deadlineText} data-testid="deprecation-deadline-value">
              停用期限：{deprecation.deadline}{' '}
              <span className={styles.tzNote}>（{deadlineCheck.timezone}）</span>
            </span>
          )}
          {deadlineCheck.passed && <StatusDot tone="warn" label="已过期限" />}
        </div>

        {(onEditDeprecation || onRestoreActive) && !disabled && (
          <div className={styles.actions}>
            {onEditDeprecation && (
              <Button
                ref={editButtonRef}
                size="sm"
                kind="secondary"
                data-testid={
                  targetKind === 'objectType'
                    ? 'object-edit-deprecation-btn'
                    : 'property-edit-deprecation-btn'
                }
                onClick={onEditDeprecation}
              >
                变更停用信息
              </Button>
            )}
            {onRestoreActive && (
              <Button
                ref={restoreButtonRef}
                size="sm"
                kind="ghost"
                data-testid={
                  targetKind === 'objectType'
                    ? 'object-restore-active-btn'
                    : 'property-restore-active-btn'
                }
                onClick={onRestoreActive}
              >
                恢复使用
              </Button>
            )}
          </div>
        )}
      </div>

      <dl className={styles.metaList}>
        <div className={styles.metaRow}>
          <dt>停用原因</dt>
          <dd data-testid="deprecation-reason-value">{deprecation.reason}</dd>
        </div>
        <div className={styles.metaRow}>
          <dt>{hasNoReplacementReason ? '无替代原因' : '替代方案'}</dt>
          <dd>{renderReplacementValue()}</dd>
        </div>
      </dl>
    </section>
  );
}
