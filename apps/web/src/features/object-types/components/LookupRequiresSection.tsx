// 对象编辑“更多设置”中的查找前提配置区：按需读取当前改动单真实外键链接，支持顺序选择、自定义角色、就地查重与保底保留原配置。
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import { getLink, listLinks, type LinkSummary } from '../../../shared/api/links';
import {
  ApiProblemError,
  isAbortOrStaleError,
  type ParsedProblem,
} from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { Input } from '../../../shared/ui/Input';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import {
  type EditableLookupRequirement,
  type EditableProperty,
  suggestDefaultLookupRole,
  validateLookupRequiresEntries,
} from '../model/draftModel';
import styles from './ObjectDraftEditor.module.css';

interface ForeignKeyLinkOption {
  readonly propertyStableId: string;
  readonly linkId: string;
  readonly targetTypeName: string;
  readonly targetTypeApiName: string;
  readonly defaultRole: string;
  readonly deprecated: boolean;
}

export interface LookupRequiresSectionProps {
  scopeKey: string;
  changeId: string | null;
  objectStableId: string | null;
  properties: readonly EditableProperty[];
  value: readonly EditableLookupRequirement[];
  disabled: boolean;
  /** 从“关系”页签切回“定义”页签时递增，以便按需感知同改动单新建或调整的外键链接。 */
  refreshToken: number;
  findingMessage?: string;
  onChange: (next: readonly EditableLookupRequirement[]) => void;
}

const LINK_PAGE_SIZE = 200;
const MAX_LINK_PAGES = 50;
const DETAIL_BATCH_SIZE = 6;

function extractLinkLoadProblem(error: unknown): ParsedProblem {
  if (error instanceof ApiProblemError) {
    return error.problem;
  }
  return {
    status: 0,
    code: 'link_load_failed',
    title: '读取外键链接失败',
    detail: error instanceof Error && error.message ? error.message : '无法读取当前改动单的外键链接。',
    requestId: null,
    retryable: true,
    fieldErrors: [],
  };
}

/** 渲染对象类型的查找前提配置；绝不因链接加载中、不可见或无匹配而丢弃原有配置。 */
export function LookupRequiresSection({
  scopeKey,
  changeId,
  objectStableId,
  properties,
  value,
  disabled,
  refreshToken,
  findingMessage,
  onChange,
}: LookupRequiresSectionProps): ReactElement {
  const requestClient = useRequestClient();
  const [fkOptionsByPropId, setFkOptionsByPropId] = useState<
    ReadonlyMap<string, ForeignKeyLinkOption>
  >(() => new Map());
  const [loadedObjectKey, setLoadedObjectKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<ParsedProblem | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [pendingPropertyId, setPendingPropertyId] = useState<string | null>(null);

  const loadSeqRef = useRef(0);
  const currentLoadKey = objectStableId ? `${scopeKey}::${changeId ?? 'published'}::${objectStableId}` : null;

  useEffect(() => {
    loadSeqRef.current += 1;
    const mySeq = loadSeqRef.current;

    if (!objectStableId || !currentLoadKey) {
      setFkOptionsByPropId(new Map());
      setLoadedObjectKey(null);
      setLoading(false);
      setLoadError(null);
      return;
    }

    const controller = new AbortController();
    setLoading(true);
    setLoadError(null);

    const loadForeignKeyLinks = async (): Promise<void> => {
      try {
        const candidateSummaries: LinkSummary[] = [];
        let cursor: string | undefined;
        const seenCursors = new Set<string>();

        for (let pageIndex = 0; pageIndex < MAX_LINK_PAGES; pageIndex += 1) {
          const page = await listLinks(
            requestClient,
            {
              change: changeId,
              objectType: objectStableId,
              pageSize: LINK_PAGE_SIZE,
              cursor,
            },
            controller.signal,
          );
          if (controller.signal.aborted || loadSeqRef.current !== mySeq) {
            return;
          }
          for (const item of page.items) {
            if (
              item.to === objectStableId &&
              (item.sourceKind === 'fk' || item.sourceKind === undefined)
            ) {
              candidateSummaries.push(item);
            }
          }
          if (!page.next || seenCursors.has(page.next)) {
            break;
          }
          seenCursors.add(page.next);
          cursor = page.next;
        }

        const resolvedMap = new Map<string, ForeignKeyLinkOption>();
        for (let start = 0; start < candidateSummaries.length; start += DETAIL_BATCH_SIZE) {
          const batch = candidateSummaries.slice(start, start + DETAIL_BATCH_SIZE);
          const batchResults = await Promise.all(
            batch.map(async (summary) => {
              try {
                const record = await getLink(requestClient, summary.id, {
                  change: changeId,
                  signal: controller.signal,
                });
                return { summary, detail: record.data };
              } catch (err: unknown) {
                if (isAbortOrStaleError(err)) {
                  throw err;
                }
                // 跨域不可见或刚移除的单条链接按无匹配跳过，不影响其余可读外键链接
                if (
                  err instanceof ApiProblemError &&
                  (err.problem.status === 403 || err.problem.status === 404)
                ) {
                  return null;
                }
                throw err;
              }
            }),
          );

          if (controller.signal.aborted || loadSeqRef.current !== mySeq) {
            return;
          }

          for (const item of batchResults) {
            if (!item) {
              continue;
            }
            const { summary, detail } = item;
            if (detail.document.to !== objectStableId) {
              continue;
            }
            const source = detail.document.source;
            if (!source || source.kind !== 'fk') {
              continue;
            }
            const propertyStableId = source.property?.trim();
            if (!propertyStableId) {
              continue;
            }
            const targetTypeApiName =
              detail.summary.fromApiName?.trim() || summary.fromApiName?.trim() || '';
            const targetTypeName =
              detail.summary.fromName?.trim() ||
              summary.fromName?.trim() ||
              targetTypeApiName ||
              '目标对象类型';
            const deprecated =
              detail.summary.status === 'deprecated' || detail.document.status === 'deprecated';
            const existing = resolvedMap.get(propertyStableId);
            if (existing && !existing.deprecated && deprecated) {
              continue;
            }
            resolvedMap.set(propertyStableId, {
              propertyStableId,
              linkId: summary.id,
              targetTypeName,
              targetTypeApiName,
              defaultRole: suggestDefaultLookupRole(targetTypeApiName),
              deprecated,
            });
          }
        }

        if (controller.signal.aborted || loadSeqRef.current !== mySeq) {
          return;
        }
        setFkOptionsByPropId(resolvedMap);
        setLoadedObjectKey(currentLoadKey);
        setLoading(false);
        setLoadError(null);
      } catch (caught: unknown) {
        if (
          controller.signal.aborted ||
          loadSeqRef.current !== mySeq ||
          isAbortOrStaleError(caught)
        ) {
          return;
        }
        setLoading(false);
        setLoadError(extractLinkLoadProblem(caught));
      }
    };

    void loadForeignKeyLinks();

    return () => {
      controller.abort();
      loadSeqRef.current += 1;
    };
  }, [changeId, currentLoadKey, objectStableId, refreshToken, requestClient, retryTick]);

  const propByStableId = useMemo(() => {
    const map = new Map<string, { readonly prop: EditableProperty; readonly index: number }>();
    properties.forEach((prop, index) => {
      if (prop.stableId) {
        map.set(prop.stableId, { prop, index });
      }
    });
    return map;
  }, [properties]);

  const effectiveLinkMap = useMemo<ReadonlyMap<string, ForeignKeyLinkOption>>(
    () => (loadedObjectKey === currentLoadKey ? fkOptionsByPropId : new Map()),
    [currentLoadKey, fkOptionsByPropId, loadedObjectKey],
  );

  const defaultRoleByProperty = useMemo(() => {
    const map = new Map<string, string>();
    for (const [propId, opt] of effectiveLinkMap.entries()) {
      if (opt.defaultRole) {
        map.set(propId, opt.defaultRole);
      }
    }
    return map;
  }, [effectiveLinkMap]);

  const entryErrors = useMemo(
    () => validateLookupRequiresEntries(value, defaultRoleByProperty),
    [defaultRoleByProperty, value],
  );

  const selectedPropertyIds = useMemo(
    () => new Set(value.map((entry) => entry.property)),
    [value],
  );

  const availableAddOptions = useMemo<SelectOption<string>[]>(() => {
    const candidates: Array<{
      readonly order: number;
      readonly option: SelectOption<string>;
    }> = [];

    for (const opt of effectiveLinkMap.values()) {
      if (opt.deprecated || selectedPropertyIds.has(opt.propertyStableId)) {
        continue;
      }
      const matched = propByStableId.get(opt.propertyStableId);
      if (!matched) {
        continue;
      }
      const { prop, index } = matched;
      const propLabel = prop.name.trim() || prop.apiName.trim() || '未命名属性';
      const descParts: string[] = [];
      if (prop.apiName.trim() && prop.apiName.trim() !== propLabel) {
        descParts.push(prop.apiName.trim());
      }
      if (opt.defaultRole) {
        descParts.push(`默认角色 ${opt.defaultRole}`);
      }
      candidates.push({
        order: index,
        option: {
          value: opt.propertyStableId,
          label: `${propLabel} → ${opt.targetTypeName}`,
          description: descParts.length > 0 ? descParts.join(' · ') : undefined,
        },
      });
    }

    candidates.sort((a, b) => a.order - b.order);
    return candidates.map((item) => item.option);
  }, [effectiveLinkMap, propByStableId, selectedPropertyIds]);

  const effectivePendingPropertyId =
    pendingPropertyId && availableAddOptions.some((opt) => opt.value === pendingPropertyId)
      ? pendingPropertyId
      : null;

  const isLinkCatalogReady = Boolean(currentLoadKey && loadedObjectKey === currentLoadKey && !loading && !loadError);

  function handleAdd(): void {
    if (!effectivePendingPropertyId || disabled) {
      return;
    }
    if (value.some((entry) => entry.property === effectivePendingPropertyId)) {
      setPendingPropertyId(null);
      return;
    }
    onChange([...value, { property: effectivePendingPropertyId }]);
    setPendingPropertyId(null);
  }

  function handleMove(index: number, direction: -1 | 1): void {
    if (disabled) {
      return;
    }
    const target = index + direction;
    if (target < 0 || target >= value.length) {
      return;
    }
    const next = [...value];
    const moved = next[index];
    const swapped = next[target];
    if (!moved || !swapped) {
      return;
    }
    next[index] = swapped;
    next[target] = moved;
    onChange(next);
  }

  function handleRemove(index: number): void {
    if (disabled) {
      return;
    }
    onChange(value.filter((_, idx) => idx !== index));
  }

  function handleRoleChange(index: number, nextRole: string): void {
    if (disabled) {
      return;
    }
    onChange(
      value.map((entry, idx) =>
        idx === index
          ? nextRole.length > 0
            ? { property: entry.property, role: nextRole }
            : { property: entry.property }
          : entry,
      ),
    );
  }

  return (
    <div className={styles.lookupSection} data-testid="object-lookup-requires">
      <div className={styles.lookupHeader}>
        <span className={styles.lookupTitle}>查找前提</span>
        {loading && (
          <span className={styles.lookupStatus} role="status">
            正在读取外键链接…
          </span>
        )}
      </div>

      {loadError && (
        <ErrorNotice
          message={loadError.detail || loadError.title}
          requestId={loadError.requestId ?? undefined}
          action={
            <Button
              size="sm"
              kind="secondary"
              onClick={() => setRetryTick((tick) => tick + 1)}
            >
              重试
            </Button>
          }
        />
      )}

      {value.length > 0 && (
        <ol className={styles.lookupList} aria-label="已配置的查找前提顺序">
          {(() => {
            const seenPropertyCounts = new Map<string, number>();
            return value.map((entry, index) => {
              const occurrence = seenPropertyCounts.get(entry.property) ?? 0;
              seenPropertyCounts.set(entry.property, occurrence + 1);
              const matchedProp = propByStableId.get(entry.property)?.prop;
              const linkOpt = effectiveLinkMap.get(entry.property);
              const propLabel =
                matchedProp?.name.trim() ||
                matchedProp?.apiName.trim() ||
                `已保存外键 #${index + 1}`;
              const propApiName = matchedProp?.apiName.trim() ?? '';
              const rowError = entryErrors[index] ?? null;
              const rolePlaceholder = linkOpt?.defaultRole
                ? `默认 ${linkOpt.defaultRole}`
                : '自定义角色（可选）';

              return (
                <li
                  key={`${entry.property}#${occurrence}`}
                  className={styles.lookupRow}
                  data-testid={`lookup-require-row-${index}`}
                >
                <span className={styles.lookupOrder} aria-hidden="true">
                  {index + 1}
                </span>

                <div className={styles.lookupMeta}>
                  <div className={styles.lookupPropLine}>
                    <span className={styles.lookupPropName}>{propLabel}</span>
                    {propApiName && propApiName !== propLabel && (
                      <code className={styles.lookupPropApi}>{propApiName}</code>
                    )}
                    {linkOpt && (
                      <span className={styles.lookupTarget}>
                        → {linkOpt.targetTypeName}
                        {linkOpt.deprecated ? '（已停用）' : ''}
                      </span>
                    )}
                  </div>
                  {isLinkCatalogReady && !linkOpt && (
                    <span className={styles.lookupUnmatched}>未匹配到当前可见外键链接</span>
                  )}
                </div>

                <div className={styles.lookupRoleField}>
                  <Input
                    aria-label={`查找前提第 ${index + 1} 项角色名`}
                    size="sm"
                    monospace
                    disabled={disabled}
                    placeholder={rolePlaceholder}
                    value={entry.role ?? ''}
                    error={rowError ?? undefined}
                    onChange={(event) => handleRoleChange(index, event.target.value)}
                  />
                </div>

                {!disabled && (
                  <div className={styles.lookupRowActions}>
                    <Button
                      size="sm"
                      kind="ghost"
                      disabled={index === 0}
                      aria-label={`上移第 ${index + 1} 项查找前提`}
                      onClick={() => handleMove(index, -1)}
                    >
                      上移
                    </Button>
                    <Button
                      size="sm"
                      kind="ghost"
                      disabled={index === value.length - 1}
                      aria-label={`下移第 ${index + 1} 项查找前提`}
                      onClick={() => handleMove(index, 1)}
                    >
                      下移
                    </Button>
                    <Button
                      size="sm"
                      kind="ghost"
                      aria-label={`移除第 ${index + 1} 项查找前提`}
                      onClick={() => handleRemove(index)}
                    >
                      移除
                    </Button>
                  </div>
                )}
              </li>
              );
            });
          })()}
        </ol>
      )}

      {!disabled && availableAddOptions.length > 0 && (
        <div className={styles.lookupAddRow}>
          <Select
            aria-label="选择查找前提外键属性"
            size="sm"
            options={availableAddOptions}
            value={effectivePendingPropertyId}
            placeholder="选择外键属性添加前提"
            onValueChange={setPendingPropertyId}
          />
          <Button
            size="sm"
            kind="secondary"
            disabled={!effectivePendingPropertyId}
            onClick={handleAdd}
            data-testid="lookup-require-add-btn"
          >
            添加
          </Button>
        </div>
      )}

      {value.length === 0 && availableAddOptions.length === 0 && !loading && !loadError && (
        <div className={styles.lookupEmpty}>
          {objectStableId ? '暂无可选外键链接' : '保存对象并建立外键链接后可选'}
        </div>
      )}

      {findingMessage && (
        <div className={styles.lookupFinding} role="alert">
          {findingMessage}
        </div>
      )}
    </div>
  );
}
