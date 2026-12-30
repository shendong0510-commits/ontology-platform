// 从表建对象与确认映射向导弹窗：左步进栏与右操作区五步流程，保留权限、草稿恢复与幂等提交保护。
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import type { WritableChangeContext } from '../../../app/WorkspaceContext';
import type { DataTableDetailRecord } from '../../../shared/api/dataTables';
import type { QueryKeyScope } from '../../../shared/api/requests';
import { Button, Dialog, ErrorNotice, IconRefresh } from '../../../shared/ui';
import { ObjectStepRail } from '../components/ObjectStepRail';
import {
  type EditableObjectDraft,
  validateObjectApiNameFormat,
} from '../model/draftModel';
import type { ObjectTypesScopeDescriptor } from '../model/scopeStore';
import {
  ConfirmStep,
  DataScopeStep,
  NamingStep,
  type WizardFocusTarget,
} from './MappingDetailsStep';
import type { MappingWizardMode, MappingWizardStepId } from './mappingModel';
import { TableKeyStep } from './TableKeyStep';
import { TablePickStep, useWizardTablePicker } from './TablePickStep';
import {
  type MappingWizardCommitPayload,
  useTableMappingWizard,
} from './useTableMappingWizard';
import styles from './TableMappingWizard.module.css';

export interface TableMappingWizardProps {
  open: boolean;
  mode: MappingWizardMode;
  scope: ObjectTypesScopeDescriptor;
  queryScope: QueryKeyScope;
  domainId: string;
  domainName: string;
  isAdmin: boolean;
  writableChange: WritableChangeContext | null;
  existingDraft: EditableObjectDraft | null;
  preselectedTable?: DataTableDetailRecord | null;
  onRequireDraft?: (table: DataTableDetailRecord) => void;
  onDefine?: () => void;
  onCommitted: (payload: MappingWizardCommitPayload) => void;
  onCancel?: () => void;
  onClose: () => void;
}

const WIZARD_STEPS: ReadonlyArray<{
  readonly id: MappingWizardStepId;
  readonly label: string;
  readonly heading: string;
}> = [
  { id: 'table', label: '数据来源', heading: '选择数据表' },
  { id: 'naming', label: '基本信息', heading: '设置对象名称和图标' },
  { id: 'properties', label: '属性', heading: '确认属性和主键' },
  { id: 'scope', label: '数据范围', heading: '设置数据范围' },
  { id: 'confirm', label: '确认', heading: '确认对象类型' },
];

const MODE_META: Record<
  MappingWizardMode,
  { readonly title: string; readonly submitLabel: string }
> = {
  create: {
    title: '新建对象类型',
    submitLabel: '保存草稿',
  },
  attach: {
    title: '从数据表接入来源',
    submitLabel: '确认接入并保存',
  },
  edit: {
    title: '修改表映射',
    submitLabel: '保存映射修改',
  },
};

/** 渲染 5 步从表建模向导；确认前不触发自动保存，取消清空临时状态，关闭或切走可在同作用域恢复。 */
export function TableMappingWizard({
  open,
  mode,
  scope,
  queryScope,
  domainId,
  domainName,
  isAdmin,
  onRequireDraft,
  onDefine,
  writableChange,
  existingDraft,
  preselectedTable = null,
  onCommitted,
  onCancel,
  onClose,
}: TableMappingWizardProps): ReactElement {
  const requestClient = useRequestClient();
  const wizard = useTableMappingWizard({
    open,
    mode,
    scope,
    queryScope,
    domainId,
    writableChange,
    existingDraft,
    preselectedTable,
    onCommitted,
    onCancel,
    onClose,
  });

  const meta = MODE_META[mode];
  const { state } = wizard;
  const hasMainTable = Boolean(state.mainTableBinding);
  const allowedInUseTableId =
    existingDraft?.sourceKind === 'table'
      ? (existingDraft.tableSource?.main.tableId ?? null)
      : null;

  const tablePicker = useWizardTablePicker({
    open,
    enabled: open && state.step === 'table',
    requestClient,
    queryScope,
    domainId,
    allowedInUseTableId,
    currentMainTableBinding: state.mainTableBinding,
    currentMainTableDetail: state.mainTableDetail,
    loadProfile: wizard.loadTablePickerProfile,
    onPickTable: (payload) => {
      if (!writableChange && onRequireDraft) {
        onRequireDraft({ data: payload.detail, etag: payload.etag });
      } else {
        wizard.handleTablePicked(payload);
      }
    },
    onKeepCurrentTable: () => wizard.goToStep(mode === 'create' ? 'naming' : 'properties'),
  });

  const stepIndex = Math.max(
    0,
    WIZARD_STEPS.findIndex((item) => item.id === state.step),
  );
  const activeStepMeta = WIZARD_STEPS[stepIndex] ?? WIZARD_STEPS[0];
  const prevStep = stepIndex > 0 ? WIZARD_STEPS[stepIndex - 1] : null;
  const nextStep = stepIndex < WIZARD_STEPS.length - 1 ? WIZARD_STEPS[stepIndex + 1] : null;

  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [focusTarget, setFocusTarget] = useState<WizardFocusTarget | null>(null);

  const goToStep = (
    step: MappingWizardStepId,
    target: WizardFocusTarget | null = null,
  ): void => {
    if (wizard.committing) {
      return;
    }
    setFocusTarget(target);
    wizard.goToStep(step);
  };

  // 切换步骤时将焦点移至缺项对应控件或步骤标题，避免卸载原步骤后焦点退回页面根部
  useEffect(() => {
    if (!open) {
      setFocusTarget(null);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      if (focusTarget === 'title' && state.step === 'properties') {
        const titleRadio = bodyRef.current?.querySelector<HTMLElement>(
          'input[type="radio"][name="wizard-title-prop"]:not(:disabled)',
        );
        if (titleRadio) {
          titleRadio.focus();
          return;
        }
      }
      if (focusTarget === 'plantProperty' && state.step === 'scope') {
        const plantTrigger = bodyRef.current?.querySelector<HTMLElement>(
          '[data-focus-target="plantProperty"] button:not(:disabled)',
        );
        if (plantTrigger) {
          plantTrigger.focus();
          return;
        }
      }
      const active = document.activeElement;
      const focusInsideBody = Boolean(
        active && active !== document.body && bodyRef.current?.contains(active),
      );
      if (!focusInsideBody) {
        headingRef.current?.focus({ preventScroll: true });
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [focusTarget, open, state.step]);

  const hasPropertiesBlocking = wizard.validation.blockingItems.some(
    (item) => item.step === 'properties',
  );
  const hasScopeBlocking = wizard.validation.blockingItems.some((item) => item.step === 'scope');
  const hasNamingBlocking = (mode === 'create' && !state.name.trim()) ||
    Boolean(validateObjectApiNameFormat(state.apiName));

  const canAdvanceCurrentStep = (() => {
    if (state.step === 'table') {
      return tablePicker.canAdvance;
    }
    if (state.step === 'properties') {
      return hasMainTable && Boolean(state.primaryKeyRowKey) && !hasPropertiesBlocking;
    }
    if (state.step === 'naming') {
      return !hasNamingBlocking;
    }
    if (state.step === 'scope') {
      return !hasScopeBlocking;
    }
    return false;
  })();

  const firstBlocking = state.existingBaseDraft?.scopedIdentifier
    ? null
    : (wizard.validation.blockingItems[0] ?? null);

  const pendingCommitMessage =
    state.pendingCommitPlan?.kind === 'create'
      ? '保存结果待确认，重试不会重复创建；期间修改会在确认后补存。'
      : '保存结果待确认，重试不会重复写入；期间修改会在确认后补存。';

  const concreteCommitErrorMessage =
    !wizard.committing && !wizard.canRetryCommit && !wizard.baseDraftConflict && wizard.commitError
      ? wizard.commitError.detail && wizard.commitError.detail !== wizard.commitError.title
        ? `${wizard.commitError.title}：${wizard.commitError.detail}`
        : wizard.commitError.title
      : null;

  const handleNextClick = (): void => {
    if (state.step === 'table') {
      tablePicker.confirmSelectedTable();
      return;
    }
    if (nextStep) {
      goToStep(nextStep.id);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          wizard.dismissWizard();
        }
      }}
      title={meta.title}
      size="lg"
      className={styles.wizardDialog}
    >
      <div className={styles.wizardLayout} data-testid="table-mapping-wizard">
        {/* 左侧步进导航栏 */}
        <ObjectStepRail
          label="从表建模步骤"
          steps={WIZARD_STEPS}
          current={state.step}
          isComplete={(id) =>
            WIZARD_STEPS.findIndex((step) => step.id === id) < stepIndex &&
            (id !== 'table' || hasMainTable)
          }
          isDisabled={(id) =>
            wizard.committing || (id !== 'table' &&
              (!hasMainTable || (state.step === 'table' && !tablePicker.canReturnToCurrentMainTable)))
          }
          onSelect={goToStep}
        />

        {/* 右侧主区：步骤标题、可滚动内容、固定底栏 */}
        <div className={styles.wizardMain}>
          <div className={styles.wizardHead}>
            <h3 ref={headingRef} tabIndex={-1} className={styles.wizardHeading}>
              {activeStepMeta?.heading}
            </h3>
          </div>

          <div ref={bodyRef} className={styles.wizardBody}>
            {!wizard.committing && wizard.canRetryCommit && (
              <div
                className={styles.pendingCommitNotice}
                role="status"
                data-testid="mapping-pending-commit-notice"
              >
                {pendingCommitMessage}
              </div>
            )}

            {wizard.baseDraftConflict && (
              <div className={styles.noticeSpacer} data-testid="mapping-base-draft-conflict">
                <ErrorNotice
                  message="对象草稿已更新，旧配置无法直接保存。重新配置将放弃本次映射。"
                  action={
                    <Button
                      kind="secondary"
                      size="sm"
                      disabled={wizard.committing}
                      onClick={() => {
                        setFocusTarget(null);
                        wizard.resetFromLatestDraft();
                      }}
                      data-testid="mapping-reset-to-latest"
                    >
                      按最新草稿重新配置
                    </Button>
                  }
                />
              </div>
            )}

            {concreteCommitErrorMessage && (
              <div className={styles.noticeSpacer}>
                <ErrorNotice
                  message={concreteCommitErrorMessage}
                  requestId={wizard.commitError?.requestId ?? undefined}
                />
              </div>
            )}

            {state.step === 'table' && (
              <TablePickStep
                domainId={domainId}
                isAdmin={isAdmin}
                onDefine={mode === 'create' ? onDefine : undefined}
                onReturn={wizard.dismissWizard}
                picker={tablePicker}
                allowedInUseTableId={allowedInUseTableId}
                currentMainTableBinding={state.mainTableBinding}
              />
            )}

            {state.step === 'properties' && (
              <TableKeyStep
                state={state}
                proposal={wizard.proposal}
                proposalLoading={wizard.proposalLoading}
                proposalError={wizard.proposalError}
                onRetryProposal={wizard.retryProposal}
                mainProfile={wizard.mainProfile}
                titlePreviewTitles={wizard.titlePreviewTitles}
                validation={wizard.validation}
                reviewLoading={wizard.reviewLoading}
                reviewError={wizard.reviewError}
                onRetryReview={wizard.retryReview}
                onChangeMainTable={() => goToStep('table')}
                onGrainChange={(grain) => wizard.setObjectField({ grain })}
                onPrimaryKeyChange={(primaryKeyRowKey) =>
                  wizard.setObjectField({ primaryKeyRowKey })
                }
                onTitleChange={(titleRowKey) => wizard.setObjectField({ titleRowKey })}
                onUpdateProperty={wizard.updateProperty}
                onTogglePropertySelected={wizard.togglePropertySelected}
                onAddActionProperty={wizard.addActionProperty}
                onRemoveActionProperty={wizard.removeActionProperty}
                onBindPropertyToColumn={wizard.bindPropertyToColumn}
                onConvertPropertyToAction={wizard.convertPropertyToAction}
                onAcceptRenamedColumn={wizard.acceptRenamedColumn}
                onSelectAllSupportedColumns={wizard.selectAllSupportedColumns}
                extensionsPanelOpen={wizard.extensionsPanelOpen}
                onToggleExtensionsPanel={wizard.setExtensionsPanelOpen}
                canQueryExtensions={wizard.canQueryExtensions}
                extSearchInput={wizard.extSearchInput}
                onExtSearchChange={wizard.setExtSearchInput}
                extCandidates={wizard.extCandidates}
                extLoading={wizard.extLoading}
                extError={wizard.extError}
                extPageIndex={wizard.extPageIndex}
                extHasNextPage={wizard.extHasNextPage}
                extHasPrevPage={wizard.extHasPrevPage}
                onNextExtPage={wizard.goToNextExtPage}
                onPrevExtPage={wizard.goToPrevExtPage}
                onRetryExtCandidates={wizard.retryExtCandidates}
                extensionPreviews={wizard.extensionPreviews}
                onPreviewExtensionKey={wizard.previewExtensionKey}
                onAddExtension={wizard.addExtensionTable}
                onRemoveExtension={wizard.removeExtensionTable}
                extensionReviewErrors={wizard.extensionReviewErrors}
                onRetryExtensionReview={wizard.retryExtensionReview}
              />
            )}

            {state.step === 'naming' && (
              <NamingStep
                state={state}
                focusTarget={focusTarget}
                onSetObjectField={wizard.setObjectField}
              />
            )}

            {state.step === 'scope' && (
              <DataScopeStep
                state={state}
                domainName={domainName}
                proposal={wizard.proposal}
                validation={wizard.validation}
                focusTarget={focusTarget}
                onSetObjectField={wizard.setObjectField}
              />
            )}

            {state.step === 'confirm' && (
              <ConfirmStep
                state={state}
                domainName={domainName}
                mainProfile={wizard.mainProfile}
                proposalLoading={wizard.proposalLoading}
                validation={wizard.validation}
                committing={wizard.committing}
                onGoToStep={goToStep}
              />
            )}
          </div>

          <div className={styles.wizardFoot}>
            <div className={styles.footerLeft}>
              {wizard.canRetryCommit ? (
                <Button
                  kind="ghost"
                  size="md"
                  disabled={wizard.committing}
                  onClick={wizard.dismissWizard}
                  data-testid="mapping-wizard-defer"
                >
                  稍后确认
                </Button>
              ) : (
                <Button
                  kind="ghost"
                  size="md"
                  disabled={wizard.committing}
                  onClick={wizard.cancelWizard}
                  data-testid="mapping-wizard-cancel"
                >
                  取消
                </Button>
              )}
            </div>

            <div className={styles.footerRight}>
              {wizard.committing && (
                <span className={styles.footerNote} role="status">
                  {wizard.canRetryCommit ? '正在核实结果…' : '正在保存…'}
                </span>
              )}

              {!wizard.committing &&
                !wizard.canRetryCommit &&
                !wizard.baseDraftConflict &&
                state.step === 'confirm' &&
                firstBlocking && (
                  <span
                    className={styles.footerBlocking}
                    role="alert"
                    data-testid="mapping-footer-blocking"
                  >
                    {firstBlocking.message}
                  </span>
                )}

              {prevStep && (
                <Button
                  kind="secondary"
                  size="md"
                  disabled={wizard.committing}
                  onClick={() => goToStep(prevStep.id)}
                >
                  上一步
                </Button>
              )}

              {nextStep && (
                <Button
                  kind={wizard.canRetryCommit ? 'secondary' : 'primary'}
                  size="md"
                  loading={state.step === 'table' && tablePicker.advancing}
                  disabled={wizard.committing || !canAdvanceCurrentStep}
                  onClick={handleNextClick}
                  data-testid="mapping-step-next"
                >
                  下一步
                </Button>
              )}

              {wizard.canRetryCommit ? (
                <Button
                  kind="primary"
                  size="md"
                  icon={IconRefresh}
                  disabled={wizard.committing}
                  onClick={wizard.retryCommit}
                  data-testid="mapping-retry-submit"
                >
                  {wizard.committing ? '正在重试…' : '重试确认'}
                </Button>
              ) : (
                state.step === 'confirm' && (
                  <Button
                    kind="primary"
                    size="md"
                    disabled={
                      wizard.committing ||
                      wizard.baseDraftConflict ||
                      wizard.validation.blocking.length > 0
                    }
                    onClick={wizard.confirmAndCommit}
                    data-testid="mapping-confirm-submit"
                  >
                    {wizard.committing ? '正在保存…' : meta.submitLabel}
                  </Button>
                )
              )}
            </div>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
