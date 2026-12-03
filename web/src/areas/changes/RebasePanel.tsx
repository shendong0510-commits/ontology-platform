import { Button, Radio, RadioGroup, Tag } from '@blueprintjs/core';
import { useCallback, useState } from 'react';
import { ApiError, prefix, request, useLoad } from '@/lib/api/api';
import { ErrorView, Heading, Loading, State } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { navigate, useDirty } from '@/lib/state/router';
import type { ChangeSet, Resource } from '@/lib/model/types';
import { fields } from '@/lib/text/uiText';
import '@/areas/changes/rebase.css';

type Decision = 'current' | 'candidate' | 'identical' | 'conflict';
interface RebaseResource {
  resourceRid: string;
  kind: string;
  apiName: string;
  displayName: string;
  decision: Decision;
  base: Resource | null;
  current: Resource | null;
  candidate: Resource | null;
}
interface RebasePlan {
  changeSetId: string;
  revision: number;
  baseVersion: number;
  currentVersion: number;
  requiresWithdrawal: boolean;
  resources: RebaseResource[];
  conflictCount: number;
  planHash: string;
}
interface Resolution {
  signature: string;
  choice: 'current' | 'candidate';
}
const decisionLabel: Record<Decision, string> = {
  current: '跟随当前版',
  candidate: '保留草稿',
  identical: '双方相同',
  conflict: '需要选择',
};
const signature = (resource: RebaseResource) => JSON.stringify([resource.base, resource.current, resource.candidate]);

function flattened(value: unknown, path = '', result: Record<string, unknown> = {}): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (!['version', 'rid', 'kind'].includes(key)) flattened(child, path + '/' + key, result);
    }
  } else if (
    Array.isArray(value) &&
    value.length &&
    value.every(item => item && typeof item === 'object' && typeof item.rid === 'string')
  ) {
    for (const item of value) flattened(item, path + '/' + item.rid, result);
  } else result[path || '/'] = value;
  return result;
}
function Value({ value }: { value: unknown }) {
  return (
    <span>
      {value === null || value === undefined
        ? '—'
        : value === ''
          ? '空字符串'
          : typeof value === 'boolean'
            ? value
              ? '是'
              : '否'
            : typeof value === 'object'
              ? JSON.stringify(value)
              : String(value)}
    </span>
  );
}
function Compare({ resource }: { resource: RebaseResource }) {
  const documents = [resource.base, resource.current, resource.candidate];
  const sides = documents.map(document => (document ? flattened(document) : {}));
  const paths = [...new Set(sides.flatMap(side => Object.keys(side)))].filter(path => {
    const values = sides.map(side => JSON.stringify(side[path] ?? null));
    return values.some(value => value !== values[0]);
  });
  const label = (path: string) => {
    const parts = path.split('/').filter(Boolean);
    const property =
      parts[0] === 'properties'
        ? documents.flatMap(document => document?.properties ?? []).find(prop => prop.rid === parts[1])
        : undefined;
    return (property ? property.displayName + ' · ' : '') + (fields[parts.at(-1) ?? ''] ?? parts.at(-1) ?? '定义');
  };
  return (
    <table className="rebase-comparison" aria-label="三方字段对比">
      <thead>
        <tr>
          <th>字段</th>
          <th>共同基线</th>
          <th>当前生效版</th>
          <th>我的候选</th>
        </tr>
      </thead>
      <tbody>
        {!resource.base || !resource.current || !resource.candidate ? (
          <tr className="rebase-presence">
            <th>资源状态</th>
            {documents.map((document, index) => (
              <td key={index}>{document ? '存在' : '不存在／已删除'}</td>
            ))}
          </tr>
        ) : null}
        {paths.map(path => (
          <tr key={path}>
            <th title={path}>{label(path)}</th>
            {sides.map((side, index) => (
              <td
                key={index}
                className={
                  index && JSON.stringify(side[path] ?? null) !== JSON.stringify(sides[0][path] ?? null)
                    ? 'is-changed'
                    : undefined
                }
              >
                <Value value={side[path]} />
              </td>
            ))}
          </tr>
        ))}
        {!paths.length && (
          <tr>
            <td colSpan={4} className="muted">
              当前内容相同，资源修订由校验器处理。
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

export function RebasePanel({
  changeSet,
  back,
  onComplete,
}: {
  changeSet: ChangeSet;
  back: string;
  onComplete: () => void;
}) {
  const { profile, token, identity, version, notify } = useWorkspace();
  const path = prefix(profile) + '/changesets/' + encodeURIComponent(changeSet.id) + '/rebase';
  const loader = useCallback(
    async (signal: AbortSignal) => (await request<RebasePlan>(path, token, 'GET', undefined, signal)).data,
    [path, token],
  );
  const load = useLoad('rebase:' + changeSet.id + ':' + version, loader);
  const [selected, setSelected] = useState('');
  const [choices, setChoices] = useState<Record<string, Resolution>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  useDirty(Object.keys(choices).length > 0 || busy);
  const plan = load.data;
  const conflicts = plan?.resources.filter(resource => resource.decision === 'conflict') ?? [];
  const choiceFor = (resource: RebaseResource) =>
    choices[resource.resourceRid]?.signature === signature(resource) ? choices[resource.resourceRid].choice : undefined;
  const unresolved = conflicts.filter(resource => !choiceFor(resource));
  const rows = plan
    ? [...plan.resources].sort(
        (left, right) => Number(right.decision === 'conflict') - Number(left.decision === 'conflict'),
      )
    : [];
  const chosen = rows.find(resource => resource.resourceRid === selected) ?? rows[0];
  const canApply = ['models:propose', 'models:validate'].every(operation => identity.operations.includes(operation));
  const refreshPlan = () => {
    setError(undefined);
    load.retry();
  };
  const apply = async () => {
    if (!plan || unresolved.length || !canApply || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await request<{ changeSet: ChangeSet; validation: { valid: boolean } }>(
        path,
        token,
        'POST',
        {
          revision: plan.revision,
          base_version: plan.baseVersion,
          targetVersion: plan.currentVersion,
          planHash: plan.planHash,
          resolutions: conflicts.map(resource => ({ resourceRid: resource.resourceRid, choice: choiceFor(resource) })),
        },
        undefined,
        crypto.randomUUID(),
      );
      notify(result.data.validation.valid ? '已对齐并通过检查，可以保存。' : '已对齐，候选仍有检查问题，请继续修复。');
      onComplete();
      const destination = new URL(back, location.origin);
      destination.searchParams.set('aligned', String(result.data.changeSet.revision));
      navigate(destination.pathname + destination.search, { permitDirty: true, replace: true });
    } catch (caught) {
      setError(caught as ApiError);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="breadcrumb">
        <a
          href={back}
          onClick={event => {
            if (busy) event.preventDefault();
          }}
        >
          ← 返回改动单
        </a>
        <code>{changeSet.id.slice(0, 8)}</code>
      </div>
      <Heading
        title="对齐并行改动"
        layer={changeSet.summary}
        actions={
          <Button variant="minimal" icon="refresh" disabled={busy} onClick={refreshPlan}>
            更新比较
          </Button>
        }
      />
      {load.error ? (
        <ErrorView error={load.error} retry={load.retry} />
      ) : !plan ? (
        <Loading />
      ) : (
        <>
          <div className="rebase-summary">
            <span>
              共同基线 <code>v{plan.baseVersion}</code> → 当前 <code>v{plan.currentVersion}</code>
            </span>
            <span>
              {plan.resources.length} 个资源 · {plan.conflictCount} 项冲突 · {unresolved.length} 项待选择
            </span>
          </div>
          <p className="rebase-guidance">
            无冲突的资源自动保留；冲突按整份资源选择，对齐后可继续改稿。旧批准不再沿用。
          </p>
          {error && <ErrorView error={error} retry={refreshPlan} />}
          {plan.requiresWithdrawal ? (
            <State
              title="请先撤回当前提案"
              description="送审或批准期间不能改动。撤回后可继续对齐。"
              action={<a href={back}>返回改动单</a>}
            />
          ) : (
            <>
              <div className="rebase-workspace">
                <aside className="rebase-resources" aria-label="参与对齐的资源">
                  {rows.map(resource => (
                    <button
                      type="button"
                      key={resource.resourceRid}
                      className={
                        'rebase-resource' + (chosen?.resourceRid === resource.resourceRid ? ' is-selected' : '')
                      }
                      onClick={() => setSelected(resource.resourceRid)}
                    >
                      <span>
                        {resource.decision === 'conflict' && choiceFor(resource)
                          ? '已选择'
                          : decisionLabel[resource.decision]}
                      </span>
                      <strong>{resource.displayName}</strong>
                      <code>{resource.apiName}</code>
                    </button>
                  ))}
                </aside>
                <section className="rebase-detail">
                  {chosen ? (
                    <>
                      <div className="rebase-resource-heading">
                        <h2>{chosen.displayName}</h2>
                        <code>{chosen.apiName}</code>
                        <Tag
                          minimal
                          intent={chosen.decision === 'conflict' && !choiceFor(chosen) ? 'warning' : undefined}
                        >
                          {chosen.decision === 'conflict' && choiceFor(chosen)
                            ? '已选择'
                            : decisionLabel[chosen.decision]}
                        </Tag>
                      </div>
                      {chosen.decision === 'conflict' && (
                        <RadioGroup
                          className="rebase-choices"
                          label="选择保留的资源版本"
                          inline
                          selectedValue={choiceFor(chosen) ?? ''}
                          onChange={event => {
                            const choice = event.currentTarget.value as Resolution['choice'];
                            setChoices(previous => ({
                              ...previous,
                              [chosen.resourceRid]: { signature: signature(chosen), choice },
                            }));
                          }}
                        >
                          <Radio value="current" disabled={busy || !canApply}>
                            采用当前生效版{!chosen.current && '（删除）'}
                          </Radio>
                          <Radio value="candidate" disabled={busy || !canApply}>
                            保留我的改动{!chosen.candidate && '（删除）'}
                          </Radio>
                        </RadioGroup>
                      )}
                      <Compare resource={chosen} />
                    </>
                  ) : (
                    <State title="没有需要对齐的改动" description="可以更新基线并重新校验。" />
                  )}
                </section>
              </div>
              <footer className="rebase-footer">
                <span>
                  {unresolved.length ? `请完成 ${unresolved.length} 项选择` : '对齐只更新未保存的改动，保存后生效。'}
                </span>
                <Button
                  intent="primary"
                  loading={busy}
                  disabled={!canApply || unresolved.length > 0 || load.loading}
                  onClick={() => void apply()}
                >
                  对齐并重新校验
                </Button>
              </footer>
            </>
          )}
        </>
      )}
    </>
  );
}
