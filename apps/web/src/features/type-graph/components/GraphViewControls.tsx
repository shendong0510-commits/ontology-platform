import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useRequestClient } from '../../../app/session/SessionContext';
import { ApiProblemError, type SessionDomain } from '../../../shared/api/requests';
import {
  deleteGraphView, listGraphViews, saveGraphView, type GraphView,
} from '../../../shared/api/graphViews';
import { GroupMark } from '../../../shared/visuals';
import { Button, Dialog, Popover } from '../../../shared/ui';
import type { UseTypeGraphResult } from '../hooks/useTypeGraph';
import { createElkLayoutAdapter } from '../layout/elkLayoutAdapter';
import { OBJECT_NODE_HEIGHT, OBJECT_NODE_WIDTH } from '../model/graphModel';
import canvas from '../TypeGraphPage.module.css';
import styles from './GraphViewControls.module.css';

type Editing =
  | { action: 'delete'; view: GraphView }
  | { action: 'save'; id: string; revision: number | null };

interface Props {
  graph: UseTypeGraphResult;
  domains: readonly SessionDomain[];
}

/** 每个视图属于当前成员和分组。进入视图后拖动仅作用于个人坐标。 */
export function GraphViewControls({ graph, domains }: Props) {
  const client = useRequestClient();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [name, setName] = useState('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const lastWrite = useRef({ snapshot: '', key: '' });
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { effectiveDomainId: domain, verifiedChangeId: change, personalView: current } = graph;
  const views = useQuery({
    queryKey: ['graph-views', graph.scopeKey, domain, change],
    queryFn: ({ signal }) => listGraphViews(client, domain, change, signal),
    enabled: open,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const allNodes = useMemo(() => graph.graph?.nodes ?? [], [graph.graph]);
  const byId = useMemo(() => new Map(domains.map((item) => [item.id, item])), [domains]);
  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const node of allNodes) result.set(node.domainId, (result.get(node.domainId) ?? 0) + 1);
    return result;
  }, [allNodes]);
  const groupOptions = !current && !domain && graph.viewMode.kind === 'all'
    ? domains.filter((d) => counts.has(d.id)) : [];
  const candidates = useMemo(() => {
    const term = search.trim().toLocaleLowerCase();
    return allNodes.filter((n) => !term ||
      [n.name, n.apiName, byId.get(n.domainId)?.name].some((s) => s?.toLocaleLowerCase().includes(term)));
  }, [search, allNodes, byId]);

  function choose(view: GraphView | null) {
    setOpen(false);
    graph.openView(view);
  }

  function edit(update: boolean) {
    const target = update ? current : null;
    setOpen(false);
    setName(target?.name ?? '');
    setSearch('');
    setError('');
    const visible = new Set(graph.visibleNodes.map((n) => n.id));
    setSelected(new Set(allNodes.filter((n) => visible.has(n.id)).map((n) => n.id)));
    setEditing({ action: 'save', id: target?.id ?? crypto.randomUUID(), revision: target?.revision ?? null });
  }

  async function commit() {
    if (!editing || saving) return;
    setSaving(true);
    setError('');
    try {
      let view = current;
      if (editing.action === 'delete') {
        const key = 'delete:' + editing.view.id + ':' + editing.view.revision;
        await deleteGraphView(client, domain, editing.view, key);
        if (view?.id === editing.view.id) view = null;
      } else {
        const picked = allNodes.filter((n) => selected.has(n.id));
        if (!picked.length || picked.length !== selected.size) {
          setError('对象范围已变化，请重新选择。');
          return;
        }
        // 新选到的折叠组成员还没有坐标。按关系补排，保留已打开视图的手工位置。
        let positions = picked.flatMap(({ id }) => {
          const pos = graph.positions.get(id);
          return pos ? [{ id, x: Math.round(pos.x), y: Math.round(pos.y) }] : [];
        });
        if (positions.length !== picked.length) {
          const adapter = createElkLayoutAdapter();
          try {
            const result = await adapter.computeLayout({
              nodes: picked.map(({ id }) => ({ id, width: OBJECT_NODE_WIDTH, height: OBJECT_NODE_HEIGHT })),
              edges: graph.graph?.edges.filter((e) => selected.has(e.from) && selected.has(e.to)) ?? [],
              savedPositions: editing.revision === null ? [] : positions,
              mode: 'hierarchy',
            });
            if (!mounted.current) return;
            positions = [...result.positions].map(([id, { x, y }]) => ({ id, x, y }));
          } finally {
            adapter.terminate();
          }
        }
        const body = { name: name.trim(), positions };
        const snapshot = JSON.stringify([editing, body]);
        if (lastWrite.current.snapshot !== snapshot) {
          lastWrite.current = { snapshot, key: crypto.randomUUID() };
        }
        view = await saveGraphView(client, domain, change, editing.id, editing.revision, body, lastWrite.current.key);
      }
      if (!mounted.current) return;
      setEditing(null);
      if (editing.action === 'save' || current !== view) choose(view);
      else setOpen(true);
    } catch (cause) {
      if (!mounted.current) return;
      const problem = cause instanceof ApiProblemError ? cause.problem : null;
      setError(problem?.status === 412 ? '视图已在其他页面更改，请重新打开。'
        : problem?.detail || '操作未完成，请重试。');
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  const canSave = editing?.action === 'delete' || (name.trim() && selected.size > 0 && selected.size <= 2000);
  return (
    <>
      <Popover open={open} onOpenChange={setOpen} className={styles.popup}
        trigger={<button type="button" className={canvas.topActionBtn} data-testid="graph-views">
          视图
        </button>}>
        {groupOptions.length > 1 && (
          <section className={styles.section} aria-label="按分组展示">
            <div className={styles.row}>
              <strong>分组</strong>
              <Button size="sm" kind="ghost" onClick={() => {
                graph.foldDomains(graph.collapsedDomains.length === 0);
                setOpen(false);
              }}>{graph.collapsedDomains.length ? '全部展开' : '全部折叠'}</Button>
            </div>
            {groupOptions.map((d) => {
              const folded = graph.collapsedDomains.includes(d.id);
              return (
                <button key={d.id} type="button" className={styles.choice}
                  aria-expanded={!folded} onClick={() => { graph.toggleDomain(d.id); setOpen(false); }}>
                  <GroupMark domain={d} size={16} />
                  <span className={styles.truncate}>{d.name}</span>
                  <span>{counts.get(d.id)}</span><span className={styles.muted}>{folded ? '展开' : '折叠'}</span>
                </button>
              );
            })}
          </section>
        )}
        <section className={styles.section} aria-label="个人视图">
          <div className={styles.row}>
            <strong>个人视图</strong>
            <Button size="sm" kind="ghost" onClick={() => edit(false)}>{current ? '另存为' : '新建视图'}</Button>
          </div>
          {current && <Button size="sm" onClick={() => edit(true)}
            disabled={graph.viewMode.kind !== 'all'}>更新视图</Button>}
          {views.isError
            ? <Button size="sm" onClick={() => void views.refetch()}>重新加载个人视图</Button>
            : views.isFetching ? <span role="status">正在加载…</span>
            : views.data?.map((view) => (
              <div key={view.id} className={styles.row}>
                <button type="button" className={styles.choice} aria-pressed={view.id === current?.id}
                  disabled={!view.positions.length} onClick={() => choose(view)}>
                  <span className={styles.truncate}>{view.name}</span>
                  <span className={styles.muted}>{view.positions.length || '无可见对象'}</span>
                </button>
                <Button size="sm" kind="ghost" aria-label={'删除视图 ' + view.name} onClick={() => {
                  setOpen(false); setEditing({ action: 'delete', view }); setError('');
                }}>删除</Button>
              </div>
            ))}
        </section>
      </Popover>
      {current && (
        <div className={canvas.focusPill}>
          <span className={canvas.focusPillText} title={current.name}>{current.name}</span>
          <button type="button" className={canvas.focusPillExit} onClick={() => choose(null)}>退出视图</button>
        </div>
      )}
      <Dialog open={Boolean(editing)} onOpenChange={(value) => { if (!value && !saving) setEditing(null); }}
        title={editing?.action === 'delete' ? '删除个人视图' : editing?.revision ? '更新个人视图' : '新建个人视图'}
        size="sm" footer={<>
          <Button disabled={saving} onClick={() => setEditing(null)}>取消</Button>
          <Button kind={editing?.action === 'delete' ? 'danger' : 'primary'} disabled={!canSave} loading={saving}
            onClick={() => void commit()}>{editing?.action === 'delete' ? '删除视图' : '保存视图'}</Button>
        </>}>
        {editing?.action === 'delete' ? <p>删除「{editing.view.name}」后，对象和关系仍会保留。</p> : (
          <fieldset className={styles.form} disabled={saving}>
            <label htmlFor="graph-view-name">视图名称</label>
            <input id="graph-view-name" className={styles.input} maxLength={80} value={name}
              onChange={(e) => setName(e.target.value)} />
            <div className={styles.row}>
              <strong>对象类型 · 已选 {selected.size}</strong>
              <Button kind="ghost" size="sm" onClick={() => {
                const all = candidates.every((n) => selected.has(n.id));
                const next = new Set(selected);
                for (const n of candidates) { if (all) next.delete(n.id); else next.add(n.id); }
                setSelected(next);
              }}>{candidates.every((n) => selected.has(n.id)) ? '取消全选' : '全选'}</Button>
            </div>
            <input type="search" className={styles.input} value={search} aria-label="筛选对象或分组"
              placeholder="搜索对象或分组" onChange={(e) => setSearch(e.target.value)} />
            <div className={styles.list}>
              {candidates.map((n) => (
                <label key={n.id} className={styles.choice}>
                  <input type="checkbox" checked={selected.has(n.id)} onChange={(e) => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(n.id); else next.delete(n.id);
                    setSelected(next);
                  }} />
                  <span className={styles.truncate} title={n.name}>{n.name}</span>
                  <span className={styles.muted}>{byId.get(n.domainId)?.name}</span>
                </label>
              ))}
              {!candidates.length && <span>没有匹配的对象</span>}
            </div>
            {selected.size > 2000 && <span role="alert">每个视图最多可选 2000 个对象。</span>}
          </fieldset>
        )}
        {error && <p role="alert">{error}</p>}
      </Dialog>
    </>
  );
}
