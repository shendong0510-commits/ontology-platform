// 建立与编辑有方向链接的四步向导弹窗：复用工作台 StepDialog，支持跳步聚焦字段、前后保活与幂等保存。
import { type ReactElement, useCallback, useMemo, useRef, useState } from 'react';
import type { WritableChangeContext } from '../../app/WorkspaceContext';
import type { LinkDetail } from '../api/links';
import type { QueryKeyScope, SessionDomain } from '../api/requests';
import { StepDialog, type StepDialogFocusTarget, type StepDialogStep } from '../ui';
import type { LinkWizardMode, LinkWizardStepId } from './linkModel';
import type { LinkScopeDescriptor } from './linkStore';
import { LinkKeysStep } from './LinkKeysStep';
import {
  LinkConfirmStep,
  LinkNamingStep,
  LinkTypeStep,
} from './LinkWizardSteps';
import { type LinkWizardCommittedPayload, useLinkWizard } from './useLinkWizard';

export interface LinkWizardDialogProps {
  open: boolean;
  mode: LinkWizardMode;
  scope: LinkScopeDescriptor;
  queryScope: QueryKeyScope;
  domains: readonly SessionDomain[];
  domainId: string;
  domainName: string;
  isAdmin: boolean;
  writableChange: WritableChangeContext | null;
  initialFromObjectId?: string | null;
  initialToObjectId?: string | null;
  initialEditStep?: 'naming' | 'keys';
  existingDetail?: LinkDetail | null;
  existingEtag?: string | null;
  onCommitted: (payload: LinkWizardCommittedPayload) => void;
  onClose: () => void;
}

/** 渲染链接 4 步向导（关系类型 → 两端与键 → 命名 → 确认），确认后整份提交至当前改动单。 */
export function LinkWizardDialog({
  open,
  mode,
  scope,
  queryScope,
  domains,
  domainId,
  domainName,
  isAdmin,
  writableChange,
  initialFromObjectId = null,
  initialToObjectId = null,
  initialEditStep,
  existingDetail = null,
  existingEtag = null,
  onCommitted,
  onClose,
}: LinkWizardDialogProps): ReactElement {
  const wizard = useLinkWizard({
    open,
    mode,
    scope,
    queryScope,
    domainId,
    writableChange,
    initialFromObjectId,
    initialToObjectId,
    initialEditStep,
    existingDetail,
    existingEtag,
    onCommitted,
    onClose,
  });

  const focusSeqRef = useRef(0);
  const [focusTarget, setFocusTarget] = useState<StepDialogFocusTarget | null>(null);

  const handleLocateField = useCallback(
    (stepId: LinkWizardStepId, fieldName: string) => {
      focusSeqRef.current += 1;
      wizard.setStep(stepId);
      setFocusTarget({
        stepId,
        fieldName,
        requestKey: focusSeqRef.current,
      });
    },
    [wizard],
  );

  const changeTitle = wizard.objectDraft.title;

  const steps = useMemo<readonly StepDialogStep[]>(
    () => [
      {
        id: 'type',
        title: '关系方式',
        hideHeading: true,
        content: <LinkTypeStep wizard={wizard} />,
      },
      {
        id: 'keys',
        title: '两端与键',
        hideHeading: true,
        content: (
          <LinkKeysStep
            wizard={wizard}
            domains={domains}
            queryScope={queryScope}
            domainId={domainId}
            isAdmin={isAdmin}
            attemptedField={focusTarget?.stepId === 'keys' ? focusTarget.fieldName : null}
          />
        ),
      },
      {
        id: 'naming',
        title: '双向命名',
        hideHeading: true,
        content: (
          <LinkNamingStep
            wizard={wizard}
            domains={domains}
            focusTarget={focusTarget}
            onLocateField={handleLocateField}
          />
        ),
      },
      {
        id: 'confirm',
        title: '保存位置',
        hideHeading: true,
        content: (
          <LinkConfirmStep
            domainName={domainName}
            changeTitle={changeTitle}
            wizard={wizard}
            domains={domains}
            onLocateField={handleLocateField}
          />
        ),
      },
    ],
    [changeTitle, domainId, domainName, domains, focusTarget, handleLocateField, isAdmin, queryScope, wizard],
  );

  const finishLabel = wizard.submitting
    ? wizard.canRetryCommit
      ? '正在重试确认…'
      : '正在保存…'
    : wizard.canRetryCommit
      ? '重试确认'
      : mode === 'edit'
        ? '保存链接修改'
        : '加入改动单';

  const finishDisabled =
    wizard.submitting ||
    wizard.conflict.active ||
    (!wizard.canRetryCommit && (wizard.staleBaseline || wizard.blockingIssues.length > 0));

  return (
    <StepDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setFocusTarget(null);
          wizard.handleClose();
        }
      }}
      title={mode === 'edit' ? '编辑链接类型' : '新建链接类型'}
      steps={steps}
      activeStepId={wizard.state.step}
      onStepChange={(stepId) => {
        if ((stepId === 'naming' || stepId === 'confirm') &&
            !wizard.canRetryCommit && !wizard.staleBaseline && !wizard.conflict.active) {
          const issue = wizard.blockingIssues.find((item) => item.stepId === 'keys');
          if (issue) {
            handleLocateField('keys', issue.fieldName);
            return;
          }
        }
        if (stepId === 'type' || stepId === 'keys' || stepId === 'naming' || stepId === 'confirm') {
          setFocusTarget(null);
          wizard.setStep(stepId);
        }
      }}
      focusTarget={focusTarget}
      finishLabel={finishLabel}
      finishDisabled={finishDisabled}
      onFinish={() => {
        void wizard.submitOrRetry();
      }}
      size="lg"
    />
  );
}
