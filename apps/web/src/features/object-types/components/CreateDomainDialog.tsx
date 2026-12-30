// 显式选择所属业务域弹窗：当当前视图为只读公共域或“全部业务域”时，让用户明确选择或切换至可写具体域再新建，绝不静默切换范围。
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { useActiveChange } from '../../../app/WorkspaceContext';
import type { SessionDomain } from '../../../shared/api/requests';
import { Button } from '../../../shared/ui/Button';
import { Dialog } from '../../../shared/ui/Dialog';
import { Select, type SelectOption } from '../../../shared/ui/Select';
import styles from './CreateDomainDialog.module.css';

export interface CreateDomainDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** all 表示当前处于“全部业务域”；readonly-domain 表示当前域（如公共域）不可写。 */
  reason: 'all-domains' | 'readonly-domain';
  currentDomainName: string;
  writableDomains: readonly SessionDomain[];
  /** 优先推荐的目标分组 ID，仍由用户显式确认。 */
  preferredDomainId: string | null;
  /** 可选传入当前改动单真实主分组 ID；省略时自动从当前改动单上下文读取，避免误标推荐值为改动单主分组。 */
  activeChangeMainDomainId?: string | null;
  onConfirmSwitchAndCreate: (domainId: string) => void;
  /** 仅在“全部业务域”下提供：保持全部业务域视图，仅指定新对象的归属域。 */
  onConfirmCreateInPlace?: (domainId: string) => void;
}

/** 渲染明确的目标可写域选择确认框，不悄悄修改工作台范围。 */
export function CreateDomainDialog({
  open,
  onOpenChange,
  reason,
  currentDomainName,
  writableDomains,
  preferredDomainId,
  activeChangeMainDomainId,
  onConfirmSwitchAndCreate,
  onConfirmCreateInPlace,
}: CreateDomainDialogProps): ReactElement {
  const activeChange = useActiveChange();
  const effectiveMainDomainId =
    activeChangeMainDomainId !== undefined
      ? activeChangeMainDomainId
      : (activeChange.change?.mainDomainId ?? null);
  const orderedDomains = useMemo(() => {
    if (!preferredDomainId) {
      return [...writableDomains];
    }
    const preferred = writableDomains.find((domain) => domain.id === preferredDomainId);
    if (!preferred) {
      return [...writableDomains];
    }
    return [preferred, ...writableDomains.filter((domain) => domain.id !== preferredDomainId)];
  }, [writableDomains, preferredDomainId]);

  const defaultDomainId = orderedDomains[0]?.id ?? null;
  const [selectedDomainId, setSelectedDomainId] = useState<string | null>(defaultDomainId);

  useEffect(() => {
    if (open) {
      setSelectedDomainId(defaultDomainId);
    }
  }, [open, defaultDomainId]);

  const options = useMemo<SelectOption<string>[]>(
    () =>
      orderedDomains.map((domain) => ({
        value: domain.id,
        label: domain.name,
        description:
          effectiveMainDomainId && domain.id === effectiveMainDomainId
            ? domain.isPublic
              ? '当前改动单主分组 · 公共分组'
              : '当前改动单主分组'
            : preferredDomainId && domain.id === preferredDomainId
              ? domain.isPublic
                ? '推荐归属 · 公共分组'
                : '推荐归属'
              : domain.isPublic
                ? '公共分组'
                : undefined,
      })),
    [orderedDomains, effectiveMainDomainId, preferredDomainId],
  );

  const selectedDomain = orderedDomains.find((domain) => domain.id === selectedDomainId) ?? null;

  const description =
    reason === 'readonly-domain'
      ? `当前分组「${currentDomainName}」为只读，请选择有编辑权限的分组。`
      : '请选择新建对象类型归属的分组。';

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="选择对象类型所属分组"
      description={description}
      size="sm"
      closeLabel="关闭选择分组"
      footer={
        <div className={styles.footer}>
          <Button kind="secondary" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <div className={styles.primaryGroup}>
            {reason === 'all-domains' && onConfirmCreateInPlace && (
              <Button
                kind="secondary"
                size="sm"
                disabled={!selectedDomainId}
                onClick={() => {
                  if (!selectedDomainId) {
                    return;
                  }
                  onOpenChange(false);
                  onConfirmCreateInPlace(selectedDomainId);
                }}
              >
                保持全部分组并新建
              </Button>
            )}
            <Button
              kind="primary"
              size="sm"
              disabled={!selectedDomainId}
              data-testid="object-types-confirm-target-domain"
              onClick={() => {
                if (!selectedDomainId) {
                  return;
                }
                onOpenChange(false);
                onConfirmSwitchAndCreate(selectedDomainId);
              }}
            >
              {selectedDomain ? `切换到「${selectedDomain.name}」并新建` : '切换并新建'}
            </Button>
          </div>
        </div>
      }
    >
      <div className={styles.body}>
        <Select
          label="目标分组"
          required
          options={options}
          value={selectedDomainId}
          placeholder="选择可编辑的具体分组"
          onValueChange={(nextValue) => setSelectedDomainId(nextValue)}
        />
      </div>
    </Dialog>
  );
}
