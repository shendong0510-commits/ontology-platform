import { useCallback } from 'react';
import { listAll, prefix, useLoad } from '@/lib/api/api';
import type { Asset } from '@/lib/model/bindingTypes';
import { useWorkspace } from '@/lib/state/context';

/**
 * 只有能读取资产目录时才把来源 ID 换成名称。目录读取失败时，调用方仍然可以显示原始 ID。
 */
export function useAssetNames(enabled: boolean): Map<string, string> {
  const { profile, token, identity } = useWorkspace();
  const allowed = enabled && identity.operations.includes('assets:read');
  const loader = useCallback(
    (signal: AbortSignal) =>
      allowed
        ? listAll<Asset>(prefix(profile) + '/assets', token, signal).then(result => result.data)
        : Promise.resolve(undefined),
    [profile, token, allowed],
  );
  const load = useLoad(`asset-names:${profile}:${allowed}`, loader);
  return new Map((load.data ?? []).map(asset => [asset.assetId, asset.displayName || asset.assetId]));
}
