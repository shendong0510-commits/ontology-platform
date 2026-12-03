import { useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { useWorkspace } from '@/lib/state/context';
import { navigate, route } from '@/lib/state/router';
import type { Resource } from '@/lib/model/types';
import { editorText as text } from '@/lib/text/uiText';

/** 把表单里的定义放进未保存的改动，完成后回到它的详情。 */
export function useStage(onClose: () => void) {
  const { stage, profile, params } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  async function run(value: Resource, editing: boolean) {
    setBusy(true);
    setError(undefined);
    try {
      const cs = await stage(value, editing ? text.rationaleEdit : text.rationaleNew);
      onClose();
      navigate(
        route(profile, 'catalog', {
          ...Object.fromEntries(params),
          kind: value.kind,
          new: undefined,
          edit: undefined,
          step: undefined,
          field: undefined,
          rid: value.rid,
          cs: cs.id,
        }),
        { permitDirty: true },
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', String(caught), '—'));
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}
