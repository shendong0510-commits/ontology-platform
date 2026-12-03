import type { ObjectRecord } from '@/lib/api/explorerApi';
import type { PropertyShape, Resource } from '@/lib/model/types';

const displayOrder: Record<string, number> = { prominent: 0, normal: 1, hidden: 2 };

// The input is already scoped by the metadata reader. The visibility hint
// only selects and orders properties within that authorized projection.
export function displayProperties<T extends PropertyShape>(properties: readonly T[] = [], showHidden = false): T[] {
  return properties
    .filter(prop => showHidden || prop.visibility !== 'hidden')
    .sort((a, b) => (displayOrder[a.visibility] ?? 1) - (displayOrder[b.visibility] ?? 1));
}

export function objectTitle(object: ObjectRecord, type?: Resource): string {
  const title = type?.properties?.find(prop => prop.apiName === type.titleProperty);
  return String(type && (!title || title.visibility === 'hidden') ? object.primaryKey : object.title);
}
