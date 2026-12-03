import { copy } from '@/lib/text/uiText';
import { useEffect, useRef, useState } from 'react';
import type { Envelope, PageData } from '@/lib/model/types';
import { errors } from '@/lib/text/uiText';

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public requestId: string,
    public status = 0,
    public details: Record<string, unknown>[] = [],
  ) {
    super(message);
  }
}
export async function request<T>(
  path: string,
  token: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
  idempotency?: string,
): Promise<Envelope<T>> {
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      signal,
      cache: 'no-store',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ApiError('NETWORK_ERROR', errors.NETWORK_ERROR, copy.c382);
  }
  const result = await response.json();
  if (!response.ok)
    throw new ApiError(
      result.error?.code ?? 'HTTP_ERROR',
      result.error?.message ?? copy.c383,
      result.requestId ?? copy.c002,
      response.status,
      result.error?.details ?? [],
    );
  return result as Envelope<T>;
}
export function prefix(profile: string) {
  return `/api/v1/profiles/${encodeURIComponent(profile)}`;
}
export async function listAll<T>(path: string, token: string, signal?: AbortSignal): Promise<Envelope<T[]>> {
  let cursor: string | null = null;
  const items: T[] = [];
  let result: Envelope<PageData<T>>;
  do {
    const query = new URLSearchParams({ pageSize: '200', ...(cursor ? { cursor } : {}) });
    result = await request<PageData<T>>(
      `${path}${path.includes('?') ? '&' : '?'}${query}`,
      token,
      'GET',
      undefined,
      signal,
    );
    items.push(...result.data.items);
    cursor = result.data.nextCursor;
  } while (cursor);
  return { ...result, data: items };
}
export function useLoad<T>(
  key: string,
  loader: (signal: AbortSignal) => Promise<T>,
  retainPrevious = false,
  retainOnError = false,
) {
  const [attempt, setAttempt] = useState(0);
  const id = `${key}:${attempt}`;
  const [state, setState] = useState<{ id: string; data?: T; error?: ApiError }>({ id: '' });
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    inFlight.current = controller;
    loader(controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setState({ id, data });
      })
      .catch(error => {
        if (!controller.signal.aborted)
          setState(previous => ({
            id,
            data: retainOnError ? previous.data : undefined,
            error: error instanceof ApiError ? error : new ApiError('UNEXPECTED', copy.c001, copy.c002),
          }));
      });
    return () => {
      controller.abort();
      if (inFlight.current === controller) inFlight.current = null;
    };
  }, [id, loader, retainOnError]);
  const updateData = (update: (previous: T) => T) => {
    // A completed write is authoritative. Older in-flight reads must not replace it.
    inFlight.current?.abort();
    setState(previous =>
      previous.data === undefined ? previous : { ...previous, data: update(previous.data), error: undefined },
    );
  };
  return {
    loading: state.id !== id,
    data: state.id === id || retainPrevious ? state.data : undefined,
    error: state.id === id || retainOnError ? state.error : undefined,
    retry: () => setAttempt(n => n + 1),
    updateData,
  };
}
