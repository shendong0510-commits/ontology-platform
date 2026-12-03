import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, prefix, request } from '@/lib/api/api';
import type { Positions, SavedLayout } from './graphModel';
import { graphText as text } from '@/lib/text/uiText';

interface LayoutState {
  positions: Positions;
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
    ready: false,
    status: 'loading',
    undo: 0,
    redo: 0,
    unsaved: false,
  });
  const pending = useRef<Positions>({}),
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
  useEffect(() => {
    candidate.current = changeSetId;
  }, [changeSetId]);
  const publish = useCallback((patch: Partial<LayoutState>) => {
    if (alive.current)
      setState(previous => ({ ...previous, ...patch, undo: undo.current.length, redo: redo.current.length }));
  }, []);
  const read = useCallback(async () => {
    if (!canRead) {
      publish({ ready: true, status: 'saved' });
      return;
    }
    try {
      const result = (await request<SavedLayout>(path, token)).data;
      version.current = result.layoutVersion;
      if (!dirty.current) pending.current = result.positions;
      publish({
        positions: pending.current,
        ready: true,
        status: dirty.current ? 'pending' : 'saved',
        error: undefined,
      });
    } catch (caught) {
      publish({ status: 'failed', error: caught as ApiError });
    }
  }, [path, token, canRead, publish]);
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
          pending.current = { ...latest.positions, ...pending.current };
        }
        while (dirty.current) {
          const sent = structuredClone(pending.current);
          const result = (
            await request<SavedLayout>(path, token, 'PUT', {
              layoutVersion: version.current,
              viewKind: 'typeGraph',
              positions: sent,
              changeSetId: candidate.current,
            })
          ).data;
          version.current = result.layoutVersion;
          dirty.current = JSON.stringify(sent) !== JSON.stringify(pending.current);
          if (!dirty.current) pending.current = result.positions;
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
    [path, token, canWrite, publish],
  );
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
        if (!dirty.current) {
          pending.current = result.positions;
          publish({ positions: pending.current, status: 'saved' });
        }
      } catch (caught) {
        if (caught instanceof ApiError && caught.code === 'LAYOUT_CONFLICT') {
          try {
            const latest = (await request<SavedLayout>(path, token)).data;
            version.current = latest.layoutVersion;
            if (!dirty.current) {
              pending.current = latest.positions;
              publish({ positions: pending.current, status: 'saved' });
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
    [canWrite, state.ready, path, token, publish, save],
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
    commit,
    ensure,
    retry: () => (dirty.current ? save(true) : read()),
    undoMove: (current: Positions) => step('undo', current),
    redoMove: (current: Positions) => step('redo', current),
  };
}
