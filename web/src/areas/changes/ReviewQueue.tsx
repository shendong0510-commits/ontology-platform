import { Button, HTMLSelect } from '@blueprintjs/core';
import type { ColumnDef } from '@tanstack/react-table';
import { reviewEntryId, reviewGroup, reviewGroups, useQueueFocus, type ReviewGroup } from './reviewQueueModel';
import { State, Table } from '@/kit/components';
import { useWorkspace } from '@/lib/state/context';
import { route, updateParams } from '@/lib/state/router';
import { copy, reviewText, statuses } from '@/lib/text/uiText';

type Queue = 'changesets' | 'proposals';

const queueStates: Record<Queue, Record<ReviewGroup, readonly string[]>> = {
  changesets: {
    pending: ['draft', 'invalid', 'validated', 'in_review', 'approved', 'rejected', 'conflict', 'stale'],
    merged: ['merged'],
    closed: ['closed'],
  },
  proposals: {
    pending: ['in_review', 'approved', 'rejected', 'stale'],
    merged: ['merged'],
    closed: ['closed', 'withdrawn'],
  },
};

type QueueRow<T> = { id: string; state: string; updatedAt: string; record: T };
type Entry = (id: string) => { id: string; href: string };

const groupId = (group: ReviewGroup) => 'review-group-' + group;

export function ReviewQueue<T>({
  queue,
  rows,
  columns,
}: {
  queue: Queue;
  rows: QueueRow<T>[];
  columns: (entry: Entry) => ColumnDef<QueueRow<T>>[];
}) {
  const { profile, params, identity } = useWorkspace();
  const requestedGroup = params.get('group');
  const requestedState = params.get('state') ?? '';
  const group = reviewGroups.find(value => value === requestedGroup) ?? reviewGroup(requestedState);
  const states = queueStates[queue][group];
  const state = states.includes(requestedState) ? requestedState : '';
  const counts = { pending: 0, merged: 0, closed: 0 };
  for (const row of rows) counts[reviewGroup(row.state)] += 1;
  const filtered = rows
    .filter(row => reviewGroup(row.state) === group && (!state || row.state === state))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
  const requestedPage = Number(params.get('page') ?? 0);
  const page = Number.isSafeInteger(requestedPage)
    ? Math.min(Math.max(0, requestedPage), Math.max(0, Math.ceil(filtered.length / 50) - 1))
    : 0;
  useQueueFocus(params.get('focus'), true, groupId(group));

  function change(next: { group?: ReviewGroup; state?: string; page?: string; changeSet?: string }) {
    updateParams(params, { ...next, focus: undefined }, profile, 'reviews');
  }

  function entry(id: string) {
    return {
      id: reviewEntryId(id),
      href: route(profile, 'reviews', {
        tab: queue,
        group,
        state,
        page: page ? String(page) : undefined,
        changeSet: params.get('changeSet') ?? undefined,
        focus: id,
        [queue === 'changesets' ? 'id' : 'proposal']: id,
      }),
    };
  }

  return (
    <section className="review-queue">
      <div className="review-queue-tools">
        <div className="review-groups" role="group" aria-label={reviewText.queueGroups}>
          {reviewGroups.map(value => (
            <Button
              key={value}
              id={groupId(value)}
              variant="minimal"
              active={group === value}
              aria-pressed={group === value}
              onClick={() => {
                if (group !== value) change({ group: value, state: undefined, page: undefined });
              }}
            >
              {reviewText.groups[value]} <span className="review-group-count">{counts[value]}</span>
            </Button>
          ))}
        </div>
        <HTMLSelect
          aria-label={queue === 'changesets' ? copy.c243 : copy.c253}
          value={state}
          onChange={event => change({ group, state: event.target.value, page: undefined })}
          options={[{ value: '', label: copy.c114 }, ...states.map(value => ({ value, label: statuses[value] }))]}
        />
      </div>
      {params.has('changeSet') && (
        <div className="review-queue-context">
          <span>
            {reviewText.linkedChangeSet} <code>{params.get('changeSet')?.slice(0, 8)}</code>
          </span>
          <Button small variant="minimal" onClick={() => change({ changeSet: undefined, page: undefined })}>
            {reviewText.allProposals}
          </Button>
        </div>
      )}
      <Table
        data={filtered}
        label={queue === 'changesets' ? copy.c245 : copy.c254}
        page={page}
        onPage={value => change({ group, state, page: String(value) })}
        columns={columns(entry)}
        empty={
          <State
            icon={state ? 'search' : 'folder-open'}
            title={state ? reviewText.emptyFiltered : reviewText.emptyGroups[group]}
            action={
              state ? (
                <Button small onClick={() => change({ group, state: undefined, page: undefined })}>
                  {reviewText.clearState}
                </Button>
              ) : queue === 'changesets' &&
                group === 'pending' &&
                !params.has('changeSet') &&
                identity.operations.includes('models:propose') ? (
                <a href={route(profile, 'catalog')}>{copy.c252}</a>
              ) : undefined
            }
          />
        }
      />
    </section>
  );
}
