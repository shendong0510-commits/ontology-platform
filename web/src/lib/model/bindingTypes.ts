import type { Finding } from './types';
export interface DataType {
  base: string;
  array: boolean;
}
export interface AssetColumn {
  name: string;
  dataType: DataType | null;
  nullable: boolean;
  physicalType?: string;
  comment?: string | null;
}
export type AssetLayer = 'DWD' | 'ADS' | 'DIM' | 'ODS' | 'unknown';
export type AssetStateModel = 'current' | 'history' | 'event' | 'aggregate' | 'mixed' | 'unknown';
export interface AssetSemanticsInput {
  layer: AssetLayer;
  grain: string;
  stateModel: AssetStateModel;
  candidateKeys: string[];
  businessTime: string;
  owner: string;
  sourceUpdatedAt: string | null;
  ontologyReady: { confirmed: boolean; evidence: string };
}
export interface WarehouseCapabilities {
  readOnly: true;
  authentication: 'local-file';
  snapshot: 'transaction-per-file';
  crossSourceAtomic: false;
  maxRowsPerTable: number;
  queryTimeoutMs: number;
  parameterizedValues: boolean;
  structuredFilterPushdown: boolean;
  arbitrarySql: false;
}
export interface WarehouseSource {
  sourceId: string;
  displayName: string;
  adapter: 'duckdb';
  connectionRef: string;
  credentialRef: null;
  fileName: string;
  createdAt: string;
  createdBy: string;
  observedAt: string;
  tableCount: number;
  capabilities: WarehouseCapabilities;
}
export interface WarehouseSourceList {
  items: WarehouseSource[];
  total: number;
}
type AssetAvailability = { state: 'available' } | { state: 'unavailable'; code: string; message: string };
export interface Asset {
  assetId: string;
  displayName: string;
  description: string;
  tableComment?: string | null;
  columnCount: number;
  rowCount: number | null;
  columns?: AssetColumn[];
  schemaVersion: number;
  dataVersion: number | null;
  schemaHash: string;
  dataHash: string | null;
  updatedAt: string | null;
  asOf?: string | null;
  observedAt?: string;
  notice?: string;
  usedBy?: string[];
  sourceKind?: string;
  uploadedAt?: string | null;
  sourceId?: string;
  connectionRef?: string;
  locator?: { schema: string; table: string };
  layer?: AssetLayer;
  grain?: string;
  stateModel?: AssetStateModel;
  candidateKeys?: string[];
  businessTime?: string;
  owner?: string;
  sourceUpdatedAt?: string | null;
  syncedAt?: string | null;
  ontologyReady?: AssetSemanticsInput['ontologyReady'] & { confirmedBy: string | null; confirmedAt: string | null };
  semanticWarnings?: string[];
  physicalSchemaFingerprint?: string;
  capabilities?: WarehouseCapabilities;
  availability?: AssetAvailability;
  observedSourceVersion?: string | null;
}
export interface AssetPreview extends Asset {
  items: Record<string, unknown>[];
  total: number;
  truncated: boolean;
}
export interface BindingFinding extends Finding {
  ruleId: string;
  severity: string;
}
interface ReadModelPublication {
  version: string;
  builtAt: string;
  sourceObservedAt: string;
  asOf: string | null;
}
export interface ReadModelStatus extends Partial<ReadModelPublication> {
  state: 'unbuilt' | 'ready' | 'failed' | 'stale' | 'refreshing' | 'unavailable' | 'interrupted';
  readable?: boolean;
  rowCount?: number;
  failedAt?: string;
  failureCode?: string;
  code?: string;
  message?: string;
  lastSuccess?: ReadModelPublication;
  refreshStartedAt?: string;
  attemptKind?: 'build' | 'refresh';
}
export interface BindingCheck {
  bindingRid: string;
  bindingVersion: number;
  state: string;
  valid: boolean;
  checkedAt?: string;
  rowCount: number | null;
  findings: BindingFinding[];
  currentFindings?: BindingFinding[];
  observedAt?: string;
  coverage: {
    fields?: { mapped: number; total: number; requiredMapped: number; requiredTotal: number };
    values?: { validRows: number; totalRows: number; requiredRatio: number | null; titleRatio: number | null };
    links?: { matched: number; nonNullKeys: number; ratio: number | null };
  };
  dependencies: { assets: Record<string, Asset | null> };
  dependencyFingerprint: string;
  asOf?: string | null;
  readModel?: ReadModelStatus;
}
export type MergedBinding = import('./types').Binding & { health: BindingCheck };
export interface DriftAlert {
  id: string;
  bindingRid: string;
  detectedAt: string;
  acknowledgedAt: string | null;
  changes: { assetId: string; previous: Asset | null; current: Asset | null }[];
  resolution: string;
}
