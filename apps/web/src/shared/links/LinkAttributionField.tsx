// 多对多链接“分摊规则”可清空下拉选择组件：按需续页、同名补域/API 名、仅呈现单条就地错误重试。
import { type ReactElement, useMemo } from 'react';
import type { DefinitionDetail } from '../api/definitions';
import type { AttributionBasis } from '../api/links';
import type { ParsedProblem, SessionDomain } from '../api/requests';
import { Button, ErrorNotice, IconRefresh, Select, type SelectOption } from '../ui';
import {
  formatAttributionBasisLabel,
  formatAttributionName,
  type LinkAttributionState,
  UNSET_ATTRIBUTION_VALUE,
} from './linkAttribution';
import type { LinkSourceKind } from './linkModel';
import styles from './LinkWizard.module.css';

export interface LinkAttributionFieldProps {
  readonly value: string | null;
  readonly sourceKind: LinkSourceKind;
  readonly domains: readonly SessionDomain[];
  readonly viaObjectDetail: DefinitionDetail | null;
  readonly viaObjectDetailLoading: boolean;
  readonly viaObjectDetailError: ParsedProblem | null;
  readonly onRetryViaObjectDetail: () => void;
  readonly attribution: LinkAttributionState;
  readonly serverError?: string;
  readonly onChange: (ruleId: string | null) => void;
}

interface RuleOptionEntry {
  readonly id: string;
  readonly name: string;
  readonly domainId: string;
  readonly apiName?: string;
  readonly basis?: AttributionBasis;
  readonly basisLabel?: string;
}

/** 渲染多对多链接命名步折叠区内的分摊规则选择、按需翻页与单条错误重试。 */
export function LinkAttributionField({
  value,
  sourceKind,
  domains,
  viaObjectDetail,
  viaObjectDetailLoading,
  viaObjectDetailError,
  onRetryViaObjectDetail,
  attribution,
  serverError,
  onChange,
}: LinkAttributionFieldProps): ReactElement {
  const options = useMemo<readonly SelectOption<string>[]>(() => {
    const selectedId = value?.trim() || null;
    const selectedInEligible = Boolean(
      selectedId && attribution.eligibleHits.some((item) => item.id === selectedId),
    );

    const entries: RuleOptionEntry[] = [];
    if (selectedId && !selectedInEligible && attribution.selected.status === 'resolved') {
      const { hit, detail, name } = attribution.selected;
      if (hit) {
        entries.push({
          id: selectedId,
          name: name ?? formatAttributionName(hit),
          domainId: hit.domainId,
          apiName: hit.apiName,
          basis: hit.basis,
        });
      } else if (detail) {
        entries.push({
          id: selectedId,
          name: name ?? formatAttributionName(detail.document),
          domainId: detail.document.domainId,
          apiName: detail.document.apiName,
          basis: detail.document.basis,
          basisLabel: detail.basisLabel,
        });
      }
    }
    for (const hit of attribution.eligibleHits) {
      entries.push({
        id: hit.id,
        name: formatAttributionName(hit),
        domainId: hit.domainId,
        apiName: hit.apiName,
        basis: hit.basis,
      });
    }

    const nameCounts = new Map<string, number>();
    const nameDomainCounts = new Map<string, number>();
    for (const entry of entries) {
      nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
      const key = `${entry.name}\0${entry.domainId}`;
      nameDomainCounts.set(key, (nameDomainCounts.get(key) ?? 0) + 1);
    }

    const list: SelectOption<string>[] = [
      { value: UNSET_ATTRIBUTION_VALUE, label: '暂不指定' },
    ];

    if (selectedId && !selectedInEligible && attribution.selected.status !== 'resolved') {
      const fallbackLabel =
        attribution.selected.status === 'loading'
          ? '正在读取已选分摊规则…'
          : attribution.selected.status === 'error'
            ? '已绑定分摊规则（读取失败）'
            : '已绑定分摊规则（当前不可查看）';
      list.push({ value: selectedId, label: fallbackLabel });
    }

    for (const entry of entries) {
      const parts: string[] = [];
      const basisText =
        entry.basisLabel?.trim() || formatAttributionBasisLabel(entry.basis, viaObjectDetail);
      if (basisText) {
        parts.push(basisText);
      }
      // 仅在出现同名规则时补充业务域或 API 名用于区分，保持常规选项简洁
      if ((nameCounts.get(entry.name) ?? 0) > 1) {
        const domainName = domains.find((d) => d.id === entry.domainId)?.name?.trim() || '';
        if (domainName) {
          parts.push(domainName);
        }
        const sameDomainDup = (nameDomainCounts.get(`${entry.name}\0${entry.domainId}`) ?? 0) > 1;
        if ((sameDomainDup || !domainName) && entry.apiName?.trim()) {
          parts.push(entry.apiName.trim());
        }
      }
      list.push({
        value: entry.id,
        label: entry.name,
        description: parts.length > 0 ? parts.join(' · ') : undefined,
      });
    }

    const waitingCandidates =
      attribution.candidatesLoading || (sourceKind === 'via' && viaObjectDetailLoading);
    if (waitingCandidates) {
      list.push({
        value: '__attribution_loading__',
        label: '正在读取可选分摊规则…',
        disabled: true,
      });
    } else if (
      attribution.eligibleHits.length === 0 &&
      !attribution.candidatesError &&
      !attribution.hasMore
    ) {
      list.push({
        value: '__attribution_empty__',
        label: '暂无适用的分摊规则',
        disabled: true,
      });
    }

    return list;
  }, [
    attribution,
    domains,
    sourceKind,
    value,
    viaObjectDetail,
    viaObjectDetailLoading,
  ]);

  // 合并展示单条错误与重试，避免同一网络异常叠加多个报错条
  const activeError = attribution.candidatesError
    ? { problem: attribution.candidatesError, retry: attribution.retryCandidates }
    : sourceKind === 'via' && viaObjectDetailError
      ? { problem: viaObjectDetailError, retry: onRetryViaObjectDetail }
      : attribution.selected.status === 'error' && attribution.selected.error
        ? { problem: attribution.selected.error, retry: attribution.selected.retry }
        : null;

  return (
    <div className={styles.attributionField} data-field="attribution">
      <Select
        label="分摊规则"
        options={options}
        value={value ?? UNSET_ATTRIBUTION_VALUE}
        error={serverError}
        onValueChange={(next) => {
          if (!next || next === UNSET_ATTRIBUTION_VALUE) {
            onChange(null);
            return;
          }
          if (next !== value) {
            onChange(next);
          }
        }}
      />
      {attribution.hasMore && (
        <div className={styles.loadMoreRow}>
          <Button
            kind="ghost"
            size="sm"
            disabled={attribution.loadingMore}
            data-testid="link-attribution-load-more"
            onClick={attribution.loadMore}
          >
            {attribution.loadingMore ? '正在加载更多规则…' : '加载更多分摊规则'}
          </Button>
        </div>
      )}
      {activeError && (
        <ErrorNotice
          message={activeError.problem.detail || activeError.problem.title}
          requestId={activeError.problem.requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={activeError.retry}>
              重试
            </Button>
          }
        />
      )}
    </div>
  );
}
