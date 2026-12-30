// 在用成员选择器：仅管理员启用，支持关键字检索与完整游标分页加载。
import { useInfiniteQuery } from '@tanstack/react-query';
import { type ReactElement, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useWorkspace } from '../../../app/WorkspaceContext';
import { useRequestClient } from '../../../app/session/SessionContext';
import { shouldIgnoreReadError, toUiError } from '../../../shared/api/accessApi';
import {
  buildActiveMembersQueryKey,
  listActiveMembers,
  type Member,
} from '../../../shared/api/consumers';
import {
  Button,
  cx,
  ErrorNotice,
  GSearch,
  IconCheck,
  IconChevronDown,
  Input,
} from '../../../shared/ui';
import { flattenUniqueByKey } from '../model/consumerValidation';
import styles from '../ConsumerAppsPage.module.css';

export interface SelectedMemberSummary {
  id: string;
  name: string;
  email: string | null;
}

export interface MemberPickerProps {
  label: string;
  value: string;
  selectedName?: string;
  selectedEmail?: string | null;
  onChange: (member: SelectedMemberSummary) => void;
  enabled: boolean;
  error?: string;
  disabled?: boolean;
  placeholder?: string;
  id?: string;
  className?: string;
}

const MEMBER_PAGE_SIZE = 50;

/** 渲染支持搜索和分页的在用成员选择器；关闭展开态时不发成员请求，避免多余查询。 */
export function MemberPicker({
  label,
  value,
  selectedName,
  selectedEmail,
  onChange,
  enabled,
  error,
  disabled = false,
  placeholder = '选择在用成员',
  id,
  className,
}: MemberPickerProps): ReactElement {
  const requestClient = useRequestClient();
  const { queryScope } = useWorkspace();
  const autoId = useId();
  const triggerId = id ?? autoId;
  const labelId = `${triggerId}-label`;
  const errorId = error ? `${triggerId}-error` : undefined;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [open, setOpen] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 180);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchInput]);

  useEffect(() => {
    if (open) {
      const frame = window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
      });
      return () => {
        window.cancelAnimationFrame(frame);
      };
    }
    return undefined;
  }, [open]);

  const query = useInfiniteQuery({
    queryKey: buildActiveMembersQueryKey(queryScope, {
      q: debouncedSearch,
      pageSize: MEMBER_PAGE_SIZE,
    }),
    enabled: enabled && open,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      listActiveMembers(
        requestClient,
        {
          q: debouncedSearch,
          pageSize: MEMBER_PAGE_SIZE,
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: (lastPage) => lastPage.next,
  });

  const members = useMemo<Member[]>(
    () =>
      flattenUniqueByKey(
        query.data?.pages.map((page) => page.items),
        (item) => item.id,
      ),
    [query.data],
  );

  const matchedMember = useMemo(
    () => members.find((item) => item.id === value) ?? null,
    [members, value],
  );

  const displayName = matchedMember?.name ?? selectedName ?? '';
  const displayEmail = matchedMember?.email ?? selectedEmail ?? null;
  const showError = query.isError && !shouldIgnoreReadError(query.error);
  const uiError = showError ? toUiError(query.error, '在用成员加载失败。') : null;

  return (
    <div className={cx(styles.pickerField, className)}>
      <span id={labelId} className={styles.fieldLabel}>
        {label}
      </span>

      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        disabled={disabled || !enabled}
        aria-labelledby={labelId}
        aria-expanded={open}
        aria-invalid={error ? true : undefined}
        aria-describedby={errorId}
        className={cx(
          styles.pickerTrigger,
          open && styles.pickerTriggerOpen,
          Boolean(error) && styles.pickerTriggerInvalid,
        )}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className={cx(styles.pickerTriggerText, !displayName && styles.pickerPlaceholder)}>
          {displayName ? (
            <>
              <span>{displayName}</span>
              {displayEmail && <span className={styles.pickerTriggerMeta}>{displayEmail}</span>}
            </>
          ) : (
            placeholder
          )}
        </span>
        <IconChevronDown
          size={15}
          className={cx(styles.pickerChevron, open && styles.pickerChevronOpen)}
        />
      </button>

      {open && enabled && (
        <div
          className={styles.pickerPanel}
          role="region"
          aria-label={`${label}列表`}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setOpen(false);
              triggerRef.current?.focus();
            }
          }}
        >
          <div className={styles.pickerSearchRow}>
            <Input
              ref={searchInputRef}
              size="sm"
              leadingIcon={GSearch}
              value={searchInput}
              placeholder="按姓名或邮箱筛选"
              aria-label={`筛选${label}`}
              onChange={(event) => setSearchInput(event.target.value)}
            />
            <Button
              size="sm"
              kind="ghost"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
            >
              收起
            </Button>
          </div>

          {showError && uiError ? (
            <ErrorNotice
              message={uiError.message}
              requestId={uiError.requestId ?? undefined}
              action={
                <Button
                  size="sm"
                  onClick={() => {
                    void query.refetch();
                  }}
                >
                  重试
                </Button>
              }
            />
          ) : query.isPending || query.isError ? (
            <div role="status" className={styles.inlineStatus}>
              正在加载在用成员…
            </div>
          ) : members.length === 0 ? (
            <div className={styles.inlineEmpty}>未找到匹配的在用成员。</div>
          ) : (
            <>
              <div role="listbox" aria-label={label} className={styles.pickerList}>
                {members.map((member) => {
                  const selected = member.id === value;
                  return (
                    <button
                      key={member.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={cx(styles.pickerOption, selected && styles.pickerOptionSelected)}
                      onClick={() => {
                        onChange({
                          id: member.id,
                          name: member.name,
                          email: member.email,
                        });
                        setOpen(false);
                      }}
                    >
                      <span className={styles.pickerOptionMain}>
                        <span className={styles.pickerOptionName}>{member.name}</span>
                        {member.email && (
                          <span className={styles.pickerOptionMeta}>{member.email}</span>
                        )}
                      </span>
                      {selected && <IconCheck size={14} className={styles.pickerCheck} />}
                    </button>
                  );
                })}
              </div>

              {query.hasNextPage && (
                <div className={styles.pickerFooter}>
                  <Button
                    size="sm"
                    kind="secondary"
                    loading={query.isFetchingNextPage}
                    onClick={() => {
                      void query.fetchNextPage();
                    }}
                  >
                    加载更多成员
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {error && (
        <span id={errorId} role="alert" className={styles.fieldError}>
          {error}
        </span>
      )}
    </div>
  );
}
