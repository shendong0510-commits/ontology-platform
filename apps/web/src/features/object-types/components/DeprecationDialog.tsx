// 停用与变更停用信息弹窗：本地填写并校验停用原因、业务日期期限与互斥替代方案，确认后一次性写入草稿。
import { useQuery } from '@tanstack/react-query';
import {
  type FormEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuthenticatedSession, useRequestClient } from '../../../app/session/SessionContext';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { resolveDomainName } from '../../../shared/api/changes';
import {
  buildDefinitionDetailQueryKey,
  buildReplacementCandidatesQueryKey,
  type DefinitionDetailRecord,
  type DefinitionPage,
  type DefinitionSummary,
  type Deprecation,
  getDefinition,
  listDefinitions,
} from '../../../shared/api/definitions';
import { ApiProblemError, isAbortOrStaleError, parseProblem } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { cx } from '../../../shared/ui/cx';
import { Dialog } from '../../../shared/ui/Dialog';
import { ErrorNotice } from '../../../shared/ui/ErrorNotice';
import { GSearch } from '../../../shared/ui/icons';
import { Input, Textarea } from '../../../shared/ui/Input';
import {
  getTodayInBusinessTimezone,
  OBJECT_DEPRECATION_LINK_CONSEQUENCE,
  validateDeprecationForm,
} from '../model/deprecation';
import styles from './DeprecationDialog.module.css';

export interface PropertyReplacementCandidate {
  readonly stableId: string;
  readonly name: string;
  readonly apiName: string;
}

export interface DeprecationDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly mode: 'deprecate' | 'edit';
  readonly targetKind: 'objectType' | 'property';
  readonly targetName: string;
  readonly targetStableId: string | null;
  readonly changeId: string | null;
  readonly initialDeprecation?: Deprecation;
  readonly initialHiddenReplacement?: boolean;
  readonly propertyCandidates?: readonly PropertyReplacementCandidate[];
  readonly finalFocus?: RefObject<HTMLElement | null>;
  readonly onConfirm: (deprecation: Deprecation) => void;
}

const CANDIDATE_PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 240;

/**
 * 停用与变更停用信息确认弹窗：
 * - 半填内容仅停留在弹窗局部状态，确认前绝不进入自动保存；
 * - 对象替代项按页可搜索选择，不预选、不手填 UUID、不扩权；
 * - 停用对象类型时固定提示关联链接后果（不随是否存在无权链接变化）。
 */
export function DeprecationDialog({
  open,
  onOpenChange,
  mode,
  targetKind,
  targetName,
  targetStableId,
  changeId,
  initialDeprecation,
  initialHiddenReplacement = false,
  propertyCandidates = [],
  finalFocus,
  onConfirm,
}: DeprecationDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const requestClient = useRequestClient();
  const workspace = useWorkspace();

  const { timezone } = useMemo(
    () => getTodayInBusinessTimezone(session.settings.businessTimezone),
    [session.settings.businessTimezone],
  );

  const [reason, setReason] = useState('');
  const [deadline, setDeadline] = useState('');
  const [replacementMode, setReplacementMode] = useState<'target' | 'none' | null>(null);
  const [replacedBy, setReplacedBy] = useState('');
  const [selectedCandidateLabel, setSelectedCandidateLabel] = useState<{
    name: string;
    apiName?: string;
    domainName?: string;
  } | null>(null);
  const [noReplacementReason, setNoReplacementReason] = useState('');
  const [submitted, setSubmitted] = useState(false);

  // 替代项检索状态（对象按接口分页检索，属性按本地已保存候选筛选）
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [accumulatedObjects, setAccumulatedObjects] = useState<DefinitionSummary[]>([]);
  const isComposingRef = useRef(false);
  const searchTimerRef = useRef<number | null>(null);
  const prevOpenRef = useRef(false);
  const lastAppliedPageKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) {
      return;
    }

    const initReason = initialDeprecation?.reason ?? '';
    const initDeadline = initialDeprecation?.deadline ?? '';
    const initReplacedBy = initialDeprecation?.replacedBy?.trim() ?? '';
    const initNoRep = initialDeprecation?.noReplacementReason ?? '';

    setReason(initReason);
    setDeadline(initDeadline);
    if (initNoRep.trim()) {
      setReplacementMode('none');
      setReplacedBy('');
      setNoReplacementReason(initNoRep);
    } else {
      // 直接展示替代项候选（绝不自动选中任何候选，也绝不默认勾选“无替代项”）
      setReplacementMode('target');
      setReplacedBy(initReplacedBy);
      setNoReplacementReason('');
    }
    setSelectedCandidateLabel(null);
    setSubmitted(false);
    setSearchInput('');
    setAppliedSearch('');
    setCursor(null);
    setAccumulatedObjects([]);
    lastAppliedPageKeyRef.current = null;
  }, [open, initialDeprecation]);

  useEffect(() => {
    return () => {
      if (searchTimerRef.current !== null) {
        window.clearTimeout(searchTimerRef.current);
      }
    };
  }, []);

  const shouldSearchObjects =
    open && targetKind === 'objectType' && replacementMode === 'target' && !replacedBy;

  const candidatesQueryKey = useMemo(
    () =>
      buildReplacementCandidatesQueryKey(workspace.queryScope, {
        changeId,
        q: appliedSearch,
        cursor,
        pageSize: CANDIDATE_PAGE_SIZE,
      }),
    [workspace.queryScope, changeId, appliedSearch, cursor],
  );

  const candidatesQuery = useQuery<DefinitionPage>({
    queryKey: candidatesQueryKey,
    enabled: shouldSearchObjects,
    staleTime: 15_000,
    retry: false,
    queryFn: ({ signal }) =>
      listDefinitions(
        requestClient,
        {
          change: changeId,
          q: appliedSearch || undefined,
          pageSize: CANDIDATE_PAGE_SIZE,
          cursor: cursor ?? undefined,
        },
        signal,
      ),
  });

  // 合并首页与续页候选，条件变更时清空重置，避免跨搜索条件残留旧候选
  useEffect(() => {
    if (!shouldSearchObjects || !candidatesQuery.data || candidatesQuery.isFetching) {
      return;
    }
    const pageKey = `${changeId ?? 'published'}|${appliedSearch}|${cursor ?? 'first'}`;
    if (lastAppliedPageKeyRef.current === pageKey) {
      return;
    }
    lastAppliedPageKeyRef.current = pageKey;
    const incoming = candidatesQuery.data.items.filter(
      (item) => item.id !== targetStableId && item.status !== 'deprecated',
    );
    if (cursor === null) {
      setAccumulatedObjects(incoming);
    } else {
      setAccumulatedObjects((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const merged = [...prev];
        for (const item of incoming) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return merged;
      });
    }
  }, [
    shouldSearchObjects,
    candidatesQuery.data,
    candidatesQuery.isFetching,
    changeId,
    appliedSearch,
    cursor,
    targetStableId,
  ]);

  // 编辑已有停用信息且当前替代项不在当前候选页时，单独读取一次名称供确认展示（绝不暴露 UUID）
  const matchedInLoadedObjects = useMemo(
    () => accumulatedObjects.find((item) => item.id === replacedBy) ?? null,
    [accumulatedObjects, replacedBy],
  );
  const needSelectedObjectDetail = Boolean(
    open &&
      targetKind === 'objectType' &&
      replacementMode === 'target' &&
      replacedBy &&
      !matchedInLoadedObjects &&
      !selectedCandidateLabel,
  );
  const selectedObjectQuery = useQuery<DefinitionDetailRecord>({
    queryKey: needSelectedObjectDetail
      ? buildDefinitionDetailQueryKey(workspace.queryScope, replacedBy, changeId, {
          domainScope: workspace.selectedDomainValue,
        })
      : (['definitions:replacement-selected:idle'] as const),
    enabled: needSelectedObjectDetail,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) =>
      getDefinition(requestClient, replacedBy, {
        change: changeId,
        signal,
      }),
  });

  const resolvedSelectedObject = useMemo(() => {
    if (!replacedBy) {
      return null;
    }
    if (selectedCandidateLabel) {
      return selectedCandidateLabel;
    }
    if (matchedInLoadedObjects) {
      return {
        name: matchedInLoadedObjects.name.trim() || '未命名对象类型',
        apiName: matchedInLoadedObjects.apiName,
        domainName: resolveDomainName(session.domains, matchedInLoadedObjects.domainId),
      };
    }
    const detailDoc = selectedObjectQuery.data?.data.document;
    if (detailDoc) {
      return {
        name: detailDoc.name?.trim() || detailDoc.apiName?.trim() || '未命名对象类型',
        apiName: detailDoc.apiName,
        domainName: resolveDomainName(session.domains, detailDoc.domainId),
      };
    }
    return null;
  }, [
    replacedBy,
    selectedCandidateLabel,
    matchedInLoadedObjects,
    selectedObjectQuery.data,
    session.domains,
  ]);

  const filteredPropertyCandidates = useMemo(() => {
    if (targetKind !== 'property') {
      return [];
    }
    const q = searchInput.trim().toLowerCase();
    return propertyCandidates.filter((prop) => {
      if (prop.stableId === targetStableId) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        prop.name.toLowerCase().includes(q) || prop.apiName.toLowerCase().includes(q)
      );
    });
  }, [targetKind, propertyCandidates, targetStableId, searchInput]);

  const resolvedSelectedProperty = useMemo(() => {
    if (targetKind !== 'property' || !replacedBy) {
      return null;
    }
    return propertyCandidates.find((prop) => prop.stableId === replacedBy) ?? null;
  }, [targetKind, replacedBy, propertyCandidates]);

  const validation = useMemo(
    () =>
      validateDeprecationForm({
        reason,
        deadline,
        replacementMode,
        replacedBy,
        noReplacementReason,
      }),
    [reason, deadline, replacementMode, replacedBy, noReplacementReason],
  );

  const candidatesErrorProblem = useMemo(() => {
    if (!candidatesQuery.error || isAbortOrStaleError(candidatesQuery.error)) {
      return null;
    }
    return candidatesQuery.error instanceof ApiProblemError
      ? candidatesQuery.error.problem
      : parseProblem(null);
  }, [candidatesQuery.error]);

  const applyObjectSearch = (rawValue: string): void => {
    const trimmed = rawValue.trim();
    if (trimmed === appliedSearch && cursor === null) {
      return;
    }
    lastAppliedPageKeyRef.current = null;
    setCursor(null);
    setAccumulatedObjects([]);
    setAppliedSearch(trimmed);
  };

  const handleSearchChange = (value: string): void => {
    setSearchInput(value);
    if (targetKind !== 'objectType') {
      return;
    }
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    if (isComposingRef.current) {
      return;
    }
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      applyObjectSearch(value);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setSubmitted(true);
    if (!validation.valid || !validation.deprecation) {
      return;
    }
    onConfirm(validation.deprecation);
    onOpenChange(false);
  };

  const isObjectSearchPending =
    targetKind === 'objectType' &&
    (searchInput.trim() !== appliedSearch || (candidatesQuery.isFetching && cursor === null));

  const isEdit = mode === 'edit';
  const kindLabel = targetKind === 'objectType' ? '对象类型' : '属性';
  const dialogTitle = isEdit
    ? `变更${kindLabel}停用信息`
    : `停用${kindLabel}「${targetName}」`;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={dialogTitle}
      size="md"
      finalFocus={finalFocus}
      footer={
        <div className={styles.footer}>
          <Button size="sm" kind="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            size="sm"
            kind="primary"
            type="submit"
            form="deprecation-confirm-form"
            data-testid="deprecation-dialog-confirm"
          >
            {isEdit ? '保存停用信息' : '确认停用'}
          </Button>
        </div>
      }
    >
      <form id="deprecation-confirm-form" className={styles.form} onSubmit={handleSubmit}>
        {targetKind === 'objectType' && (
          <div
            className={styles.consequenceBanner}
            role="note"
            data-testid="deprecation-link-consequence"
          >
            {OBJECT_DEPRECATION_LINK_CONSEQUENCE}
          </div>
        )}

        {isEdit && initialHiddenReplacement && !replacedBy && replacementMode !== 'none' && (
          <p className={styles.hiddenNote} data-testid="deprecation-hidden-edit-note">
            原替代项当前无权查看，请重新指定替代项或改选无替代项。
          </p>
        )}

        <Textarea
          name="deprecationReason"
          label="停用原因"
          required
          rows={3}
          value={reason}
          error={submitted ? (validation.reasonError ?? undefined) : undefined}
          data-testid="deprecation-reason-input"
          onChange={(event) => setReason(event.target.value)}
        />

        <Input
          type="date"
          name="deprecationDeadline"
          label={`停用期限（按 ${timezone} 业务日期）`}
          required
          value={deadline}
          error={submitted ? (validation.deadlineError ?? undefined) : undefined}
          data-testid="deprecation-deadline-input"
          onChange={(event) => setDeadline(event.target.value)}
        />

        <fieldset className={styles.fieldset}>
          <legend className={styles.legend}>替代方案</legend>
          <div className={styles.modeGroup} role="radiogroup" aria-label="替代方案">
            <label
              className={cx(
                styles.modeOption,
                replacementMode === 'target' && styles.modeOptionSelected,
              )}
            >
              <input
                type="radio"
                name="replacementMode"
                value="target"
                checked={replacementMode === 'target'}
                data-testid="deprecation-mode-target"
                onChange={() => {
                  setReplacementMode('target');
                  setNoReplacementReason('');
                }}
              />
              <span>{targetKind === 'objectType' ? '指定替代对象类型' : '指定替代属性'}</span>
            </label>

            <label
              className={cx(
                styles.modeOption,
                replacementMode === 'none' && styles.modeOptionSelected,
              )}
            >
              <input
                type="radio"
                name="replacementMode"
                value="none"
                checked={replacementMode === 'none'}
                data-testid="deprecation-mode-none"
                onChange={() => {
                  setReplacementMode('none');
                  setReplacedBy('');
                  setSelectedCandidateLabel(null);
                }}
              />
              <span>无替代项</span>
            </label>
          </div>

          {replacementMode === 'target' && targetKind === 'objectType' && (
            <div className={styles.pickerBlock}>
              {replacedBy ? (
                <div className={styles.selectedBar} data-testid="deprecation-selected-replacement">
                  <div className={styles.selectedSummary}>
                    <span className={styles.selectedName}>
                      已选：{resolvedSelectedObject?.name ?? '正在读取替代项…'}
                    </span>
                    {resolvedSelectedObject?.apiName && (
                      <code className={styles.candidateApi}>{resolvedSelectedObject.apiName}</code>
                    )}
                    {resolvedSelectedObject?.domainName && (
                      <span className={styles.candidateDomain}>
                        {resolvedSelectedObject.domainName}
                      </span>
                    )}
                  </div>
                  <Button
                    size="sm"
                    kind="ghost"
                    data-testid="deprecation-reselect-replacement"
                    onClick={() => {
                      setReplacedBy('');
                      setSelectedCandidateLabel(null);
                      lastAppliedPageKeyRef.current = null;
                    }}
                  >
                    重选
                  </Button>
                </div>
              ) : (
                <>
                  <Input
                    size="sm"
                    leadingIcon={GSearch}
                    aria-label="搜索替代对象"
                    placeholder="搜索名称或 API 名"
                    value={searchInput}
                    data-testid="deprecation-replacement-search"
                    onChange={(event) => handleSearchChange(event.target.value)}
                    onCompositionStart={() => {
                      isComposingRef.current = true;
                      if (searchTimerRef.current !== null) {
                        window.clearTimeout(searchTimerRef.current);
                        searchTimerRef.current = null;
                      }
                    }}
                    onCompositionEnd={(event) => {
                      isComposingRef.current = false;
                      const val = event.currentTarget.value;
                      setSearchInput(val);
                      applyObjectSearch(val);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        if (searchTimerRef.current !== null) {
                          window.clearTimeout(searchTimerRef.current);
                          searchTimerRef.current = null;
                        }
                        applyObjectSearch(searchInput);
                      }
                    }}
                  />

                  <div className={styles.candidateListWrap} data-testid="deprecation-candidate-list">
                    {candidatesErrorProblem ? (
                      <div className={styles.candidateStatusBox}>
                        <ErrorNotice
                          message={candidatesErrorProblem.detail || candidatesErrorProblem.title}
                          requestId={candidatesErrorProblem.requestId ?? undefined}
                          action={
                            <Button
                              size="sm"
                              kind="secondary"
                              onClick={() => {
                                void candidatesQuery.refetch();
                              }}
                            >
                              重试
                            </Button>
                          }
                        />
                      </div>
                    ) : candidatesQuery.isPending && accumulatedObjects.length === 0 ? (
                      <div className={styles.candidateStatusBox} role="status">
                        正在读取可选对象类型…
                      </div>
                    ) : accumulatedObjects.length === 0 ? (
                      <div className={styles.candidateStatusBox}>
                        {appliedSearch
                          ? '没有匹配的可见非停用对象类型。'
                          : '当前没有可选对象类型，可改选无替代项。'}
                      </div>
                    ) : (
                      <>
                        <ul className={styles.candidateList}>
                          {accumulatedObjects.map((item) => {
                            const domainName = resolveDomainName(session.domains, item.domainId);
                            return (
                              <li key={item.id} className={styles.candidateItem}>
                                <button
                                  type="button"
                                  disabled={isObjectSearchPending}
                                  className={styles.candidateButton}
                                  data-testid={`deprecation-candidate-${item.id}`}
                                  onClick={() => {
                                    setReplacedBy(item.id);
                                    setSelectedCandidateLabel({
                                      name: item.name.trim() || '未命名对象类型',
                                      apiName: item.apiName,
                                      domainName,
                                    });
                                  }}
                                >
                                  <span className={styles.candidateMain}>
                                    <span className={styles.candidateName}>
                                      {item.name.trim() || '未命名对象类型'}
                                    </span>
                                    {item.apiName && (
                                      <code className={styles.candidateApi}>{item.apiName}</code>
                                    )}
                                  </span>
                                  <span className={styles.candidateDomain}>{domainName}</span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                        {candidatesQuery.data?.next && (
                          <div className={styles.loadMoreRow}>
                            <Button
                              size="sm"
                              kind="ghost"
                              loading={candidatesQuery.isFetching}
                              data-testid="deprecation-candidates-more"
                              onClick={() => {
                                const nextCursor = candidatesQuery.data?.next?.trim();
                                if (nextCursor) {
                                  setCursor(nextCursor);
                                }
                              }}
                            >
                              加载更多
                            </Button>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {replacementMode === 'target' && targetKind === 'property' && (
            <div className={styles.pickerBlock}>
              {resolvedSelectedProperty ? (
                <div className={styles.selectedBar} data-testid="deprecation-selected-replacement">
                  <div className={styles.selectedSummary}>
                    <span className={styles.selectedName}>
                      已选：{resolvedSelectedProperty.name || resolvedSelectedProperty.apiName}
                    </span>
                    {resolvedSelectedProperty.apiName && (
                      <code className={styles.candidateApi}>
                        {resolvedSelectedProperty.apiName}
                      </code>
                    )}
                  </div>
                  <Button
                    size="sm"
                    kind="ghost"
                    data-testid="deprecation-reselect-replacement"
                    onClick={() => setReplacedBy('')}
                  >
                    重选
                  </Button>
                </div>
              ) : (
                <>
                  {propertyCandidates.length > 5 && (
                    <Input
                      size="sm"
                      leadingIcon={GSearch}
                      aria-label="筛选替代属性"
                      placeholder="搜索名称或 API 名"
                      value={searchInput}
                      onChange={(event) => setSearchInput(event.target.value)}
                    />
                  )}

                  <div className={styles.candidateListWrap} data-testid="deprecation-candidate-list">
                    {filteredPropertyCandidates.length === 0 ? (
                      <div className={styles.candidateStatusBox}>
                        当前对象没有可选的已保存非停用属性，可改选无替代项。
                      </div>
                    ) : (
                      <ul className={styles.candidateList}>
                        {filteredPropertyCandidates.map((prop) => (
                          <li key={prop.stableId} className={styles.candidateItem}>
                            <button
                              type="button"
                              className={styles.candidateButton}
                              data-testid={`deprecation-candidate-${prop.stableId}`}
                              onClick={() => setReplacedBy(prop.stableId)}
                            >
                              <span className={styles.candidateMain}>
                                <span className={styles.candidateName}>
                                  {prop.name || prop.apiName || '未命名属性'}
                                </span>
                                {prop.apiName && (
                                  <code className={styles.candidateApi}>{prop.apiName}</code>
                                )}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {replacementMode === 'none' && (
            <Textarea
              name="noReplacementReason"
              label="无替代理由"
              required
              rows={2}
              value={noReplacementReason}
              data-testid="deprecation-no-replacement-input"
              onChange={(event) => setNoReplacementReason(event.target.value)}
            />
          )}

          {submitted && validation.replacementError && (
            <span className={styles.fieldError} role="alert">
              {validation.replacementError}
            </span>
          )}
        </fieldset>
      </form>
    </Dialog>
  );
}
