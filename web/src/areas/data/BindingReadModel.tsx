import { Button, Tag } from '@blueprintjs/core';
import { useLayoutEffect, useRef, useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import type { MergedBinding, ReadModelStatus } from '@/lib/model/bindingTypes';
import { useWorkspace } from '@/lib/state/context';
import { readModelCanRead, readModelTime } from '@/lib/text/readModelText';

const statusLabels = {
  unbuilt: '未索引',
  ready: '可读取',
  failed: '首次索引失败',
  stale: '待重新索引',
  refreshing: '正在索引',
  unavailable: '来源不可读取',
  interrupted: '索引中断',
};

export function BindingReadModel({
  binding,
  sync,
  reviewSource,
}: {
  binding: MergedBinding;
  sync: (binding: MergedBinding, published?: ReadModelStatus) => Promise<void>;
  reviewSource?: { href: string; label: string };
}) {
  const { profile, token, identity } = useWorkspace();
  const path = prefix(profile) + '/read-models/' + encodeURIComponent(binding.target);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusAfterRequest = useRef(false);
  const [pending, setPending] = useState<'build' | 'refresh'>();
  const [issue, setIssue] = useState<{ error: ApiError; priorVersion?: string }>();
  const [statusError, setStatusError] = useState<ApiError>();
  const model = binding.health.readModel;
  const readable = readModelCanRead(model);
  const failed = model?.state === 'failed';
  const last = model?.lastSuccess ?? (model?.version ? model : undefined);
  // 这次索引失败时，版本和完成时间都属于上次成功的索引，不是本次。
  const previous = !readable || failed;
  const action = last ? 'refresh' : 'build';
  const active = pending ?? (model?.state === 'refreshing' ? (model.attemptKind ?? 'refresh') : undefined);
  const finishedIssue = issue && (!readable || model?.version === issue.priorVersion) ? issue.error : undefined;
  const canRun =
    identity.source === 'human' &&
    ['assets:read', 'models:validate'].every(operation => identity.operations.includes(operation));
  const title = binding.bindingKind === 'object' ? '对象索引' : '关系索引';
  const status = active
    ? active === 'refresh'
      ? '正在重新索引'
      : '正在索引'
    : model?.state === 'unavailable' && model.code === 'READ_MODEL_SOURCE_CHANGED'
      ? '来源已变化'
      : model?.state === 'failed' && last
        ? '刷新索引失败'
        : model?.state === 'interrupted' && last
          ? '索引中断'
          : model
            ? statusLabels[model.state]
            : '状态暂不可用';
  const actionLabel =
    action === 'refresh'
      ? readable
        ? '重新索引'
        : '再试一次'
      : model?.state === 'unbuilt'
        ? '索引到对象库'
        : '重新索引';
  useLayoutEffect(() => {
    if (!pending && focusAfterRequest.current) {
      focusAfterRequest.current = false;
      heading.current?.focus({ preventScroll: true });
    }
  }, [pending]);

  const observe = async (published?: ReadModelStatus) => {
    setStatusError(undefined);
    try {
      await sync(binding, published);
    } catch (error) {
      setStatusError(error as ApiError);
    }
  };

  const run = async () => {
    setPending(action);
    setIssue(undefined);
    let published: ReadModelStatus | undefined;
    try {
      published = (await request<ReadModelStatus>(path + '/' + action, token, 'POST', {})).data;
    } catch (error) {
      const failure = error as ApiError;
      setIssue({ error: failure, priorVersion: last?.version });
      const receipt = failure.details?.find(item => item.bindingVersion === binding.version && item.readModel);
      published = receipt?.readModel as ReadModelStatus | undefined;
    } finally {
      await observe(published);
      focusAfterRequest.current = true;
      setPending(undefined);
    }
  };

  return (
    <section className="binding-read-model" aria-label={title}>
      <div className="binding-read-model-head">
        <h2 ref={heading} tabIndex={-1}>
          {title}
        </h2>
        <Tag
          minimal
          intent={failed || (model?.failedAt && !readable) ? 'danger' : model?.state === 'stale' ? 'warning' : 'none'}
        >
          {status}
        </Tag>
        {model && canRun && (
          <Button
            small
            intent={readable ? 'none' : 'primary'}
            icon={action === 'refresh' ? 'refresh' : 'build'}
            loading={!!pending}
            disabled={!!active}
            onClick={() => void run()}
          >
            {actionLabel}
          </Button>
        )}
        {(!model || statusError) && !active && (
          <Button small onClick={() => void observe()}>
            重试读取状态
          </Button>
        )}
      </div>
      <div className="binding-read-model-info" aria-live="polite">
        {active && (
          <p className="read-model-message">
            {readable ? '当前版本仍可读取。来源检查完成后切换到新版本。' : '正在核对挂接与来源，完成后可在对象页读取。'}
          </p>
        )}
        {last && (
          <>
            {readable && model?.rowCount !== undefined && (
              <span>
                {model.rowCount.toLocaleString('zh-CN')} {binding.bindingKind === 'object' ? '条对象' : '条关系'}
              </span>
            )}
            <span>
              {previous ? '上次成功版本' : '版本'} <code title={last.version}>{last.version?.slice(0, 12)}</code>
            </span>
            {last.builtAt && (
              <span>
                {previous ? '上次成功索引' : '索引完成'} <Time value={last.builtAt} />
              </span>
            )}
            {last.sourceObservedAt && (
              <span>
                来源观察 <Time value={last.sourceObservedAt} />
              </span>
            )}
            <span>来源数据时点 {last.asOf ? <Time value={last.asOf} /> : '未知'}</span>
          </>
        )}
        {/* 失败原因来自服务端保存的状态，直接打开或刷新页面也能看到；旧索引可读时同样列出。 */}
        {(!active || model?.failedAt) && (!readable || failed || finishedIssue) && (
          <p className="read-model-message">
            {model?.failedAt && (
              <>
                {failed && (last ? '本次刷新失败 ' : '本次索引失败 ')}
                <Time value={model.failedAt} /> ·{' '}
              </>
            )}
            {model?.failedAt ? model.message : (finishedIssue?.message ?? model?.message ?? '请刷新当前挂接状态。')}
            {failed && readable && ' 对象页仍可查询上次成功发布的数据。'}
            {failed && !last && ' 当前没有已发布的对象版本。'}
            {model?.state === 'unbuilt' && !finishedIssue && ' 就绪后可在实例页读取。'}
            {model && !canRun && ' 此操作需要校验与资产读取权限。'}
            {(model?.failureCode || finishedIssue) && <code>{model?.failureCode ?? finishedIssue?.code}</code>}
            {reviewSource && <a href={reviewSource.href}>{reviewSource.label} →</a>}
          </p>
        )}
        {statusError && !pending && (
          <p className="read-model-message">
            状态读取失败。{statusError.message}
            <code>{statusError.code}</code>
          </p>
        )}
      </div>
    </section>
  );
}

function Time({ value }: { value: string }) {
  return (
    <time dateTime={value} title={value}>
      {readModelTime(value)}
    </time>
  );
}
