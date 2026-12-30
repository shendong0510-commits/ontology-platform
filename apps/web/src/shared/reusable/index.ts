// 共享可复用定义与分组能力公开导出：供可复用定义页、对象类型页、链接类型页与全局搜索共用，避免跨功能模块引用。
export {
  type ApiNameStyle,
  suggestApiName,
  type SuggestApiNameOptions,
} from './apiName';
export {
  ConstraintsEditor,
  type ConstraintsEditorProps,
  extractConstraintsState,
} from './ConstraintsEditor';
export {
  DefinitionUsesSection,
  type DefinitionUsesSectionProps,
} from './DefinitionUsesSection';
export {
  LabelsEditor,
  type LabelsEditorProps,
} from './LabelsEditor';
export {
  ALL_LABELS_FILTER,
  applySharedPropertyToLocalFields,
  buildDefinitionTargetPath,
  collectDistinctLabels,
  DEFINITION_KIND_LABELS,
  detachSharedPropertyFromLocalFields,
  evaluateInterfacePropertyMatch,
  formatConstraintsSummary,
  getModelingReusableDocument,
  groupItemsByPrimaryLabel,
  type InterfaceMatchEvaluation,
  type InterfacePropertyCandidate,
  isInterfaceDraft,
  isSharedPropertyDraft,
  isValueTypeDraft,
  labelFilterValueToApiParam,
  mapReusablePointerToField,
  normalizeAllowedValues,
  normalizeDefinitionLabels,
  normalizePropertyConstraints,
  normalizeValueRange,
  type PrimaryLabelGroup,
  REUSABLE_BASE_TYPE_LABELS,
  REUSABLE_KIND_LABELS,
  REUSABLE_ROLE_LABELS,
  REUSABLE_STATUS_LABELS,
  REUSABLE_VISIBILITY_LABELS,
  SHARED_INHERITED_FIELDS_TEXT,
  suggestLocalPropertyApiNameFromShared,
  UNGROUPED_FILTER,
  UNGROUPED_LABEL,
  validateInterfacePropertyApiName,
  validatePatternConstraint,
  validateReusableApiNameFormat,
} from './reusableModel';
export {
  type ResolvedReusableEntry,
  SharedPropertyPickerDialog,
  type SharedPropertyPickerDialogProps,
  useModelingReusableCatalog,
  type UseModelingReusableCatalogResult,
  useSelectedReusableEntries,
  type UseSelectedReusableEntriesResult,
} from './ReusablePickers';
