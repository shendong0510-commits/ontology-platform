import { useEffect } from 'react';

export const reviewGroups = ['pending', 'merged', 'closed'] as const;
export type ReviewGroup = (typeof reviewGroups)[number];

export function reviewGroup(state: string): ReviewGroup {
  if (state === 'merged') return 'merged';
  if (state === 'closed' || state === 'withdrawn') return 'closed';
  return 'pending';
}

export function queueContext(params: URLSearchParams) {
  return {
    tab: params.get('tab') ?? undefined,
    group: params.get('group') ?? undefined,
    state: params.get('state') ?? undefined,
    page: params.get('page') ?? undefined,
    changeSet: params.get('changeSet') ?? undefined,
    mode: params.get('mode') ?? undefined,
    focus: params.get('focus') ?? undefined,
  };
}

export const reviewEntryId = (id: string) => 'review-entry-' + id;

export function useQueueFocus(id: string | null, ready: boolean, fallback: string) {
  useEffect(() => {
    if (!id || !ready) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(reviewEntryId(id)) ?? document.getElementById(fallback);
      if (target) target.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [id, ready, fallback]);
}
