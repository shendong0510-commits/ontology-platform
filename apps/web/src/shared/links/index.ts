// 共享链接能力导出入口：供“链接类型”页与“对象类型”详情关系页签共同复用，避免跨功能模块引用。
export {
  LinkChangePickerDialog,
  type LinkChangePickerDialogProps,
  LinkTargetDomainDialog,
  type LinkTargetDomainDialogProps,
} from './LinkChangeAndDomainDialogs';
export { linkEndpoint, LinkEndpoint } from './LinkEndpoints';
export {
  LinkDetailContent,
  type LinkDetailContentProps,
  type LinkDetailReadonlyNotice,
} from './LinkDetailContent';
export {
  buildDirectionalViewsForObject,
  buildLinkDraftFromWizard,
  buildLinkSourceFromWizard,
  buildRelativeQuantityPreview,
  computeCardinalityLimits,
  computeLinkApprovalScope,
  inferForeignKeyDirectionAndProperty,
  type InferredForeignKeyMatch,
  LINK_CARDINALITY_LABELS,
  LINK_PROPERTY_TYPE_LABELS,
  LINK_SOURCE_KIND_LABELS,
  LINK_STATUS_LABELS,
  LINK_VISIBILITY_LABELS,
  type LinkApprovalScopeDomain,
  type LinkApprovalScopePreview,
  type LinkCommitPlan,
  type LinkSourceKind,
  type LinkWizardMode,
  type LinkWizardState,
  type LinkWizardStepId,
  resolveLinkSentences,
} from './linkModel';
export {
  buildLinkScopeKey,
  type LinkScopeDescriptor,
  pruneOtherLinkAuthScopes,
  setScopedLinkWizardState,
} from './linkStore';
export {
  type LinkBlockingIssue,
  mapLinkPointerToLocation,
  resolveObjectPrimaryKeyInfo,
} from './linkValidation';
export {
  LinkWizardDialog,
  type LinkWizardDialogProps,
} from './LinkWizardDialog';
export {
  ObjectRelationsPanel,
  type ObjectRelationsPanelProps,
} from './ObjectRelationsPanel';
export type { LinkWizardCommittedPayload } from './useLinkWizard';
export { useObjectWizardDraft } from './useObjectWizardDraft';
