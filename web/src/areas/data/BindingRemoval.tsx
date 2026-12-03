import { Button, Dialog, DialogBody, DialogFooter } from '@blueprintjs/core';
import { useState } from 'react';
import { ApiError } from '@/lib/api/api';
import { ErrorView } from '@/kit/components';
import { resourceLabel } from '@/lib/text/displayLabels';
import { useWorkspace } from '@/lib/state/context';
import { navigate, route, useDirty } from '@/lib/state/router';
import type { Binding, Resource } from '@/lib/model/types';

export function BindingRemoval({
  binding,
  target,
  dependencies,
  disabled,
  baseline,
}: {
  binding: Binding;
  target: Resource;
  dependencies: { binding: Binding; link: Resource }[];
  disabled: boolean;
  baseline: { version: number; revision?: number; csId?: string };
}) {
  const { profile, stageBindings } = useWorkspace();
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  useDirty(busy);
  const remove = async () => {
    if (disabled || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const change = await stageBindings([binding, ...dependencies.map(item => item.binding)], baseline, true);
      setOpen(false);
      navigate(route(profile, 'bindings', { cs: change.id }), { permitDirty: true });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', '没有成功，请重试。', '—'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        variant="minimal"
        disabled={disabled}
        onClick={() => {
          setError(undefined);
          setOpen(true);
        }}
      >
        移除挂接
      </Button>
      <Dialog
        isOpen={open}
        title="移除挂接"
        onClose={() => setOpen(false)}
        canOutsideClickClose={false}
        canEscapeKeyClose={!busy}
        isCloseButtonShown={!busy}
      >
        <DialogBody>
          <p>
            移除「{resourceLabel(target)}
            」的数据挂接。对象和链接的本体定义仍保留，来源文件不变。保存后，对象页会显示未挂接。
          </p>
          <h3>本次涉及的挂接</h3>
          <ul>
            <li>{resourceLabel(target)}</li>
            {dependencies.map(item => (
              <li key={item.binding.rid}>
                {resourceLabel(item.link)} <code>{item.link.apiName}</code>
              </li>
            ))}
          </ul>
          <p className="muted">依赖链接的挂接一并移除。最终依赖在保存时检查。</p>
          {error && <ErrorView error={error} retry={() => void remove()} />}
        </DialogBody>
        <DialogFooter
          actions={
            <>
              <Button disabled={busy} onClick={() => setOpen(false)}>
                取消
              </Button>
              <Button intent="danger" loading={busy} disabled={disabled} onClick={() => void remove()}>
                移除
              </Button>
            </>
          }
        />
      </Dialog>
    </>
  );
}
