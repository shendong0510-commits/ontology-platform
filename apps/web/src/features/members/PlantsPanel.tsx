// 范围值清单维护面板（管理员）：新增范围值（范围值创建后不可修改）与重命名已有厂，支持从初始化进度直达。
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  type FormEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import {
  useAuthenticatedSession,
  useRequestClient,
  useSessionController,
} from '../../app/session/SessionContext';
import { useWorkspace } from '../../app/WorkspaceContext';
import type {
  ChangeReceipt,
  CreatePlant,
  Plant,
  PlantPage,
  Rename,
} from '../../shared/api/generated';
import { buildQueryKey } from '../../shared/api/requests';
import { Button } from '../../shared/ui/Button';
import { Dialog } from '../../shared/ui/Dialog';
import { EmptyState } from '../../shared/ui/EmptyState';
import { ErrorNotice } from '../../shared/ui/ErrorNotice';
import { IconPlus, IconRefresh } from '../../shared/ui/icons';
import { Input } from '../../shared/ui/Input';
import { useToast } from '../../shared/ui/Toast';
import {
  buildUrlWithQuery,
  fetchAllPages,
  formatRevisionEtag,
  getVersionConflictInfo,
  shouldIgnoreReadError,
  shouldIgnoreWriteError,
  toUiError,
  type UiErrorInfo,
  useIdempotentKey,
  useVersionConflictToast,
} from '../../shared/api/accessApi';
import styles from './MembersCommon.module.css';

interface PlantFormDialogProps {
  open: boolean;
  mode: 'create' | 'rename';
  target: Plant | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

function PlantFormDialog({
  open,
  mode,
  target,
  onOpenChange,
  onSaved,
}: PlantFormDialogProps): ReactElement {
  const session = useAuthenticatedSession();
  const sessionController = useSessionController();
  const requestClient = useRequestClient();
  const { show } = useToast();
  const notifyConflict = useVersionConflictToast();
  const writeKey = useIdempotentKey();

  const [plantKey, setPlantKey] = useState('');
  const [name, setName] = useState('');
  const [fieldErrors, setFieldErrors] = useState<{ key?: string; name?: string }>({});
  const [submitError, setSubmitError] = useState<UiErrorInfo | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    if (mode === 'rename' && target) {
      setPlantKey(target.key);
      setName(target.name);
    } else {
      setPlantKey('');
      setName('');
    }
    setFieldErrors({});
    setSubmitError(null);
    writeKey.resetKey();
  }, [open, mode, target, writeKey]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }

    const trimmedKey = plantKey.trim();
    const trimmedName = name.trim();
    const nextErrors: { key?: string; name?: string } = {};
    if (mode === 'create' && !trimmedKey) {
      nextErrors.key = '请填写范围值。';
    }
    if (!trimmedName) {
      nextErrors.name = '请填写显示名称。';
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors);
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    setFieldErrors({});

    try {
      if (mode === 'create') {
        const payload: CreatePlant = { key: trimmedKey, name: trimmedName };
        const idempKey = writeKey.resolveKey(JSON.stringify({ op: 'plant:create', payload }));
        await requestClient.post<ChangeReceipt>('/api/v1/plants', payload, {
          idempotencyKey: idempKey,
        });
        writeKey.resetKey();
        show({ title: `已新增范围值“${trimmedName}”。`, tone: 'ok' });
        onOpenChange(false);
        onSaved();
        if (session.initialization && !session.initialization.plants) {
          sessionController.retryBootstrap();
        }
      } else if (target) {
        const payload: Rename = { name: trimmedName };
        const etag = formatRevisionEtag(target.revision);
        const idempKey = writeKey.resolveKey(
          JSON.stringify({ op: 'plant:rename', id: target.id, etag, payload }),
        );
        await requestClient.patch<ChangeReceipt>(
          `/api/v1/plants/${encodeURIComponent(target.id)}`,
          payload,
          {
            idempotencyKey: idempKey,
            precondition: { kind: 'existing-resource', etag },
          },
        );
        writeKey.resetKey();
        show({ title: `已将范围值重命名为“${trimmedName}”。`, tone: 'ok' });
        onOpenChange(false);
        onSaved();
      }
    } catch (error: unknown) {
      const conflict = getVersionConflictInfo(error);
      if (conflict) {
        writeKey.resetKey();
        setSubmitError(toUiError(error));
        notifyConflict(conflict, () => {
          onOpenChange(false);
          onSaved();
        });
        return;
      }
      if (shouldIgnoreWriteError(error)) {
        return;
      }
      const parsed = toUiError(
        error,
        mode === 'create' ? '新增范围值失败，请稍后重试。' : '重命名范围值失败，请稍后重试。',
      );
      setSubmitError(parsed);
      setFieldErrors({
        key: parsed.fieldErrors.key,
        name: parsed.fieldErrors.name,
      });
    } finally {
      setSubmitting(false);
    }
  }

  const formId = mode === 'create' ? 'create-plant-form' : `rename-plant-form-${target?.id ?? ''}`;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!submitting) {
          onOpenChange(nextOpen);
        }
      }}
      title={mode === 'create' ? '新增范围值' : '重命名范围值'}
      size="sm"
      footer={
        <div className={styles.dialogFooter}>
          <Button kind="secondary" disabled={submitting} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button kind="primary" type="submit" form={formId} loading={submitting}>
            {mode === 'create' ? '新增' : '保存'}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        className={styles.formStack}
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
      >
        {submitError && (
          <ErrorNotice
            message={submitError.message}
            requestId={submitError.requestId ?? undefined}
            action={
              submitError.isConflict ? (
                <Button
                  kind="secondary"
                  size="sm"
                  icon={IconRefresh}
                  onClick={() => {
                    onOpenChange(false);
                    onSaved();
                  }}
                >
                  重新载入
                </Button>
              ) : undefined
            }
          />
        )}

        {mode === 'create' ? (
          <Input
            name="key"
            label="范围值"
            hint={!fieldErrors.key ? '与数据中的值一致，创建后不可修改。' : undefined}
            required
            monospace
            value={plantKey}
            onChange={(event) => {
              setPlantKey(event.target.value);
              setFieldErrors((prev) => ({ ...prev, key: undefined }));
            }}
            error={fieldErrors.key}
            disabled={submitting}
          />
        ) : (
          <div className={styles.readOnlyField}>
            <span className={styles.readOnlyLabel}>范围值（不可修改）</span>
            <div className={styles.readOnlyValue}>{target?.key ?? ''}</div>
          </div>
        )}

        <Input
          name="name"
          label="显示名称"
          required
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setFieldErrors((prev) => ({ ...prev, name: undefined }));
          }}
          error={fieldErrors.name}
          disabled={submitting}
        />
      </form>
    </Dialog>
  );
}

export interface PlantsPanelProps {
  showTitle?: boolean;
}

/** 渲染范围值清单管理视图。 */
export function PlantsPanel({ showTitle = false }: PlantsPanelProps): ReactElement {
  const requestClient = useRequestClient();
  const workspace = useWorkspace();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Plant | null>(null);

  const listQueryKey = useMemo(
    () => buildQueryKey('access:plants', workspace.queryScope),
    [workspace.queryScope],
  );

  const plantsQuery = useQuery({
    queryKey: listQueryKey,
    queryFn: ({ signal }) =>
      fetchAllPages<Plant>(async (cursor) => {
        const url = buildUrlWithQuery('/api/v1/plants', { cursor, pageSize: 100 });
        const response = await requestClient.get<PlantPage>(url, { signal });
        return response.data;
      }),
  });

  const plants = useMemo(() => plantsQuery.data ?? [], [plantsQuery.data]);

  const refreshPlants = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: listQueryKey });
  }, [listQueryKey, queryClient]);

  const isEmpty = !plantsQuery.isPending && !plantsQuery.error && plants.length === 0;

  const toolbarActions = (
    <>
      <Button
        kind="secondary"
        size="sm"
        icon={IconRefresh}
        loading={plantsQuery.isFetching && !plantsQuery.isPending}
        onClick={() => void refreshPlants()}
      >
        刷新
      </Button>
      {!isEmpty && (
        <Button
          kind="primary"
          size="sm"
          icon={IconPlus}
          data-init-focus="create-plant"
          onClick={() => setCreateOpen(true)}
        >
          新增范围值
        </Button>
      )}
    </>
  );

  return (
    <section className={styles.section} aria-label="范围值清单管理">
      {showTitle ? (
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>范围值清单</h2>
          <div className={styles.toolbarRight}>{toolbarActions}</div>
        </div>
      ) : (
        <div className={styles.toolbarEnd}>{toolbarActions}</div>
      )}

      {plantsQuery.isPending ? (
        <div role="status" className={styles.loadingText}>
          正在加载范围值清单…
        </div>
      ) : plantsQuery.error && !shouldIgnoreReadError(plantsQuery.error) ? (
        <ErrorNotice
          message={toUiError(plantsQuery.error, '无法读取范围值清单，请稍后重试。').message}
          requestId={toUiError(plantsQuery.error).requestId ?? undefined}
          action={
            <Button kind="secondary" size="sm" icon={IconRefresh} onClick={() => void refreshPlants()}>
              重试
            </Button>
          }
        />
      ) : plants.length === 0 ? (
        <EmptyState
          message="尚未添加范围值。"
          action={
            <Button
              kind="primary"
              size="sm"
              icon={IconPlus}
              data-init-focus="create-plant"
              onClick={() => setCreateOpen(true)}
            >
              新增范围值
            </Button>
          }
        />
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>显示名称</th>
                <th>范围值</th>
                <th className={styles.alignRight}>操作</th>
              </tr>
            </thead>
            <tbody>
              {plants.map((plant) => (
                <tr key={plant.id} data-plant-id={plant.id}>
                  <td>
                    <span className={styles.primaryText}>{plant.name}</span>
                  </td>
                  <td>
                    <span className={styles.mono}>{plant.key}</span>
                  </td>
                  <td className={styles.alignRight}>
                    <div className={styles.rowActions}>
                      <Button
                        kind="secondary"
                        size="sm"
                        onClick={() => setRenameTarget(plant)}
                      >
                        重命名
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <PlantFormDialog
        open={createOpen}
        mode="create"
        target={null}
        onOpenChange={setCreateOpen}
        onSaved={() => {
          void refreshPlants();
        }}
      />

      <PlantFormDialog
        open={Boolean(renameTarget)}
        mode="rename"
        target={renameTarget}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setRenameTarget(null);
          }
        }}
        onSaved={() => {
          void refreshPlants();
        }}
      />
    </section>
  );
}
