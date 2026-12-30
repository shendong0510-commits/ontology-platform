// 共享选表器公共导出入口：供数据资产页与建模向导复用，隔离内部细节组件。
export {
  TablePicker,
  type TablePickerConnectionTrigger,
  type TablePickerProps,
  type TableProfileLoader,
  type TableSelectionPayload,
} from './TablePicker';
export type {
  TableBrowseActionContext,
  TablePreviewSlotContext,
} from './TableDetailPane';
export {
  canConfirmTableIdentity,
  canFetchTableProfile,
  type CandidateKeySuggestion,
  type ColumnPrimaryKeyEligibility,
  computeCandidateKeySuggestions,
  type ConfirmedCandidateKeyRecord,
  formatSchemaVersionDisplay,
  getSourceColumnPrimaryKeyEligibility,
  getTableSelectability,
  isCursorInvalidError,
  mapSourceColumnBaseType,
  matchColumnProfile,
  resolveValidConfirmedCandidateKey,
  type SchemaVersionDisplay,
  type SourcePlatformBaseType,
  type TableSelectability,
} from './tableModel';
export type { TableProfileLoaderParams } from './useTablePickerData';
export { createConnectionTriggerToken } from './tablePickerStateStore';
export {
  TableStatusSummaryCard,
  type TableStatusSummaryCardProps,
} from './TableStatusSummaryCard';
export {
  TableSnapshotHistory,
  type TableSnapshotHistoryProps,
} from './TableSnapshotHistory';
export {
  TableExactCountSection,
  type TableExactCountSectionProps,
} from './TableExactCountSection';
export {
  TableSettingsDialog,
  type TableSettingsDialogProps,
} from './TableSettingsDialog';
export {
  ObjectSourceDataStatusPanel,
  type ObjectSourceDataStatusPanelProps,
} from './ObjectSourceDataStatusPanel';
export {
  isTableJobInFlight,
  type StartExactCountArgs,
  type StartRecheckArgs,
  type TableJobPhase,
  type TableJobTrackerState,
  useDataTableJobTracker,
  type UseDataTableJobTrackerOptions,
} from './useDataTableJobTracker';
export {
  buildTableStatusIndex,
  buildWatermarkColumnKey,
  type EmptyTableStatusResolution,
  type EvaluateTableUnusedEligibilityInput,
  evaluateTableUnusedEligibility,
  formatBigIntCount,
  formatCheckState,
  formatDataStatusState,
  formatLagDuration,
  formatWatermarkSummary,
  hasEffectiveTimezoneForTimestampColumn,
  isTerminalDataJobState,
  matchWatermarkColumnOption,
  type ResolveEmptyTableStatusInput,
  resolveEmptyTableStatusState,
  resolveStaleAfterMinutes,
  resolveWatermarkColumns,
  shortenSnapshotId,
  type StatusGuidance,
  type StatusLabelDisplay,
  summarizeStatusGuidance,
  type TableUnusedEligibility,
  type WatermarkColumnIdentity,
  type WatermarkColumnOption,
} from './statusModel';
