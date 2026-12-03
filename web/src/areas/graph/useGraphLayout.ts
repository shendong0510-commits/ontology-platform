import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import { automaticPorts, type EdgePorts, type LayoutPorts, type Positions, type SavedLayout } from './graphModel';
import { graphText as text } from '@/lib/text/uiText';

interface LayoutState {
  positions: Positions;
  edgePorts: LayoutPorts;
  ready: boolean;
  status: 'loading' | 'saved' | 'pending' | 'saving' | 'failed' | 'conflict';
  error?: ApiError;
  undo: number;
  redo: number;
  unsaved: boolean;
}
export function useGraphLayout(
  profile: string,
  token: string,
  canRead: boolean,
  canWrite: boolean,
  changeSetId?: string,
) {
  const path = prefix(profile) + '/layouts/typeGraph';
  const [state, setState] = useState<LayoutState>({
    positions: {},
    edgePorts: automaticPorts,
    ready: false,
    status: 'loading',
    undo: 0,
    redo: 0,
    unsaved: false,
  });
  const pending = useRef<Positions>({}),
    persisted = useRef<Positions>({}),
    version = useRef(0),
    timer = useRef<number>(undefined),
    busy = useRef(false),
    dirty = useRef(false),
    blocked = useRef(false);
  const undo = useRef<Positions[]>([]),
    redo = useRef<Positions[]>([]),
    alive = useRef(true);
  const initializing = useRef(false),
    attempted = useRef('');
  const candidate = useRef(changeSetId);
  const portEdits = useRef(new Map<string, { pair: EdgePorts; draft: string }>());
  useEffect(() => {
    candidate.current = changeSetId;
  }, [changeSetId]);
  const publish = useCallback((patch: Partial<LayoutState>) => {
    if (alive.current)
      setState(previous => ({ ...previous, ...patch, undo: undo.current.length, redo: redo.current.length }));
  }, []);
  const adoptPositions = useCallback((latest: Positions) => {
    // Another tab may move cards while this one is only pinning a link.
    // Carry over the coordinates actually edited here when retrying a save.
    const edits = Object.entries(pending.current).filter(
      ([rid, point]) => point.x !== persisted.current[rid]?.x || point.y !== persisted.current[rid]?.y,
    );
    pending.current = dirty.current && edits.length ? { ...latest, ...Object.fromEntries(edits) } : latest;
    persisted.current = latest;
  }, []);
  const read = useCallback(async () => {
    if (!canRead) {
      publish({ ready: true, status: 'saved' });
      return;
    }
    try {
      const result = (await request<SavedLayout>(path, token)).data;
      version.current = result.layoutVersion;
      adoptPositions(result.positions);
      publish({
        positions: pending.current,
        ...(!dirty.current && { edgePorts: result.edgePorts ?? automaticPorts }),
        ready: true,
        status: dirty.current ? 'pending' : 'saved',
        error: undefined,
      });
    } catch (caught) {
      publish({ status: 'failed', error: caught as ApiError });
    }
  }, [path, token, canRead, publish, adoptPositions]);
  useEffect(() => {
    alive.current = true;
    void read();
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
    };
  }, [read]);
  const save = useCallback(
    async (recover = false) => {
      if (busy.current || !canWrite) return;
      busy.current = true;
      blocked.current = false;
      window.clearTimeout(timer.current);
      publish({ status: 'saving', error: undefined });
      try {
        if (recover) {
          const latest = (await request<SavedLayout>(path, token)).data;
          version.current = latest.layoutVersion;
          adoptPositions(latest.positions);
        }
        while (dirty.current) {
          const sent = structuredClone(pending.current);
          // A newly staged link can only be validated in the draft that owns it.
          const draft = portEdits.current.values().next().value?.draft ?? candidate.current;
          const edits = [...portEdits.current].filter(([, edit]) => edit.draft === draft);
          const result = (
            await request<SavedLayout>(path, token, 'PUT', {
              layoutVersion: version.current,
              viewKind: 'typeGraph',
              positions: sent,
              ...(edits.length > 0 && { edgePorts: Object.fromEntries(edits.map(([rid, edit]) => [rid, edit.pair])) }),
              changeSetId: draft,
            })
          ).data;
          version.current = result.layoutVersion;
          for (const [rid, edit] of edits) {
            if (portEdits.current.get(rid) === edit) portEdits.current.delete(rid);
          }
          dirty.current = portEdits.current.size > 0 || JSON.stringify(sent) !== JSON.stringify(pending.current);
          persisted.current = result.positions;
          if (!dirty.current) {
            pending.current = result.positions;
            publish({ edgePorts: result.edgePorts ?? automaticPorts });
          }
        }
        publish({ positions: pending.current, ready: true, status: 'saved', unsaved: false });
      } catch (caught) {
        blocked.current = true;
        const error = caught instanceof ApiError ? caught : new ApiError('UNEXPECTED', text.layoutFailure, 'local');
        publish({ status: error.code === 'LAYOUT_CONFLICT' ? 'conflict' : 'failed', error });
      } finally {
        busy.current = false;
      }
    },
    [path, token, canWrite, publish, adoptPositions],
  );
  const pin = (rid: string, pair: EdgePorts, draft: string) => {
    if (!canWrite || (!pair.source && !pair.target)) return;
    portEdits.current.set(rid, { pair, draft });
    dirty.current = true;
    setState(previous => ({
      ...previous,
      edgePorts: { ...previous.edgePorts, [rid]: pair },
      unsaved: true,
    }));
    if (!blocked.current) void save();
  };
  const commit = useCallback(
    (next: Positions, before: Positions, history = true) => {
      if (!canWrite || JSON.stringify(next) === JSON.stringify(before)) return;
      if (history) {
        undo.current = [...undo.current.slice(-19), structuredClone(before)];
        redo.current = [];
      }
      pending.current = structuredClone(next);
      dirty.current = true;
      publish({ positions: pending.current, status: blocked.current ? 'failed' : 'pending', unsaved: true });
      window.clearTimeout(timer.current);
      if (!blocked.current) timer.current = window.setTimeout(() => void save(), 400);
    },
    [canWrite, publish, save],
  );
  const ensure = useCallback(
    async (next: Positions) => {
      // First view pins the arrangement, without creating undo or dirty state.
      // A racing first tab adopts the winner. Viewing must remain usable when
      // this best-effort write fails, and a read-only token never attempts it.
      const signature = JSON.stringify(next);
      if (
        !canWrite ||
        !state.ready ||
        busy.current ||
        dirty.current ||
        initializing.current ||
        signature === attempted.current ||
        signature === JSON.stringify(pending.current)
      )
        return;
      attempted.current = signature;
      initializing.current = true;
      busy.current = true;
      try {
        const result = (
          await request<SavedLayout>(path, token, 'PUT', {
            layoutVersion: version.current,
            viewKind: 'typeGraph',
            positions: next,
            changeSetId: candidate.current,
          })
        ).data;
        version.current = result.layoutVersion;
        adoptPositions(result.positions);
        if (!dirty.current) {
          publish({ positions: pending.current, edgePorts: result.edgePorts ?? automaticPorts, status: 'saved' });
        }
      } catch (caught) {
        if (caught instanceof ApiError && caught.code === 'LAYOUT_CONFLICT') {
          try {
            const latest = (await request<SavedLayout>(path, token)).data;
            version.current = latest.layoutVersion;
            adoptPositions(latest.positions);
            if (!dirty.current) {
              publish({ positions: pending.current, edgePorts: latest.edgePorts ?? automaticPorts, status: 'saved' });
            }
          } catch {
            /* A failed initialization is only a default view, not lost user input. */
          }
        }
      } finally {
        initializing.current = false;
        busy.current = false;
        if (dirty.current) timer.current = window.setTimeout(() => void save(), 400);
      }
    },
    [canWrite, state.ready, path, token, publish, save, adoptPositions],
  );
  const step = (direction: 'undo' | 'redo', current: Positions) => {
    const source = direction === 'undo' ? undo : redo,
      target = direction === 'undo' ? redo : undo;
    const next = source.current.pop();
    if (!next) return;
    target.current.push(structuredClone(current));
    commit(next, current, false);
  };
  return {
    ...state,
    pin,
    commit,
    ensure,
    retry: () => (dirty.current ? save(true) : read()),
    undoMove: (current: Positions) => step('undo', current),
    redoMove: (current: Positions) => step('redo', current),
  };
}
