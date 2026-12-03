import { ApiError, prefix, request } from '@/lib/api/api';
import { errors } from '@/lib/text/uiText';

/** 预览时用 multipart 上传文件。确认或取消只需传预览编号，避免重复上传。 */
export interface ImportColumn {
  name: string;
  dataType: { base: string; array: boolean };
  nullable: boolean;
}
export interface ImportPreview {
  previewId: string;
  assetId: string;
  sourceKind: string;
  sheet: string | null;
  rowCount: number;
  items: Record<string, unknown>[];
  columns: ImportColumn[];
  sourceHeaders: Record<string, string>;
  normalizationChanged: boolean;
  nullCounts: Record<string, number>;
  candidateKeys: string[];
  baseSchemaVersion: number;
  baseDataVersion: number;
  previousColumns: ImportColumn[];
  usedBy: string[];
  expiresAt: string;
}
export interface ImportResult {
  assetId: string;
  sourceKind: string;
  schemaVersion: number;
  dataVersion: number;
  schemaChanged: boolean;
  asOf: string | null;
  observedAt: string;
  usedBy: string[];
}
export const importTypes = ['string', 'integer', 'decimal', 'double', 'boolean', 'date', 'timestamp'] as const;
export const assetIdPattern = /^[a-z][a-z0-9_]{0,99}$/;

/** 从文件名推一个合法的资产 ID：小写字母开头，只含小写字母、数字与下划线。 */
export function suggestAssetId(filename: string) {
  const base = filename
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const id = /^[a-z]/.test(base) ? base : `asset_${base}`;
  return id.slice(0, 100) || 'asset';
}

export async function previewImport(
  profile: string,
  token: string,
  form: FormData,
  signal?: AbortSignal,
): Promise<ImportPreview> {
  let response: Response;
  try {
    // 不设 Content-Type，让浏览器带上 multipart 的 boundary。
    response = await fetch(`${prefix(profile)}/asset-imports/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal,
      cache: 'no-store',
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('NETWORK_ERROR', errors.NETWORK_ERROR, '—');
  }
  const result = (await response.json().catch(() => ({}))) as {
    data?: ImportPreview;
    error?: { code?: string; message?: string; details?: Record<string, unknown>[] };
    requestId?: string;
  };
  if (!response.ok || !result.data)
    throw new ApiError(
      result.error?.code ?? 'HTTP_ERROR',
      result.error?.message ?? `HTTP ${response.status}`,
      result.requestId ?? '—',
      response.status,
      result.error?.details ?? [],
    );
  return result.data;
}

export async function confirmImport(
  profile: string,
  token: string,
  previewId: string,
  body: { columnTypes?: Record<string, string>; excludeColumns?: string[] },
  key: string,
) {
  return (
    await request<ImportResult>(
      `${prefix(profile)}/asset-imports/${encodeURIComponent(previewId)}/confirm`,
      token,
      'POST',
      body,
      undefined,
      key,
    )
  ).data;
}

export async function discardImport(profile: string, token: string, previewId: string) {
  try {
    await request(`${prefix(profile)}/asset-imports/${encodeURIComponent(previewId)}`, token, 'DELETE');
  } catch {
    /* 预览 30 分钟后自行过期，放弃失败不影响用户 */
  }
}
