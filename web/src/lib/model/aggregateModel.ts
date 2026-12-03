import { aggregateText as text } from '@/lib/text/explorerText';
import type { Property } from './types';

export const metricOperators = ['count', 'countValues', 'countDistinct', 'sum', 'avg', 'min', 'max'] as const;
export type MetricOperator = (typeof metricOperators)[number];
export interface MetricSelection {
  op: MetricOperator;
  property?: string;
}
export interface AggregateOptions {
  groupBy: string[];
  metrics: MetricSelection[];
  groupLimit?: number;
}
export const maxGroupFields = 2;
export const maxMetrics = 3;
const maxGroups = 200;
export const defaultAggregate = (): AggregateOptions => ({ groupBy: [], metrics: [{ op: 'count' }] });

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isMetric(value: unknown): value is MetricSelection {
  return (
    isRecord(value) &&
    metricOperators.some(op => op === value.op) &&
    (value.property === undefined || typeof value.property === 'string') &&
    Object.keys(value).every(key => ['op', 'property'].includes(key))
  );
}

export function readAggregateOptions(raw: string | null) {
  if (!raw) return { options: undefined, error: undefined };
  try {
    const value: unknown = JSON.parse(raw);
    if (
      !isRecord(value) ||
      Object.keys(value).some(key => !['groupBy', 'metrics', 'groupLimit'].includes(key)) ||
      !Array.isArray(value.groupBy) ||
      value.groupBy.length > maxGroupFields ||
      !value.groupBy.every(field => typeof field === 'string' && field.length > 0) ||
      !Array.isArray(value.metrics) ||
      value.metrics.length < 1 ||
      value.metrics.length > maxMetrics ||
      !value.metrics.every(isMetric) ||
      (value.groupLimit !== undefined &&
        (typeof value.groupLimit !== 'number' ||
          !Number.isInteger(value.groupLimit) ||
          value.groupLimit < 1 ||
          value.groupLimit > maxGroups))
    ) {
      throw new Error(text.invalidUrl);
    }
    const options: AggregateOptions = { groupBy: value.groupBy, metrics: value.metrics };
    if (typeof value.groupLimit === 'number') options.groupLimit = value.groupLimit;
    return { options, error: undefined };
  } catch {
    return { options: undefined, error: text.invalidUrl };
  }
}

export function canMeasure(property: Property, op: MetricOperator) {
  if (property.dataType.array || op === 'count') return false;
  return (
    op === 'countValues' || op === 'countDistinct' || ['integer', 'double', 'decimal'].includes(property.dataType.base)
  );
}

export function aggregateError(options: AggregateOptions, properties: ReadonlyMap<string, Property>) {
  if (new Set(options.groupBy).size !== options.groupBy.length) return text.duplicateGroup;
  for (const field of options.groupBy) {
    const property = properties.get(field);
    if (!property || property.dataType.array) return field ? text.unavailableField : text.chooseGroup;
  }
  const seen = new Set<string>();
  for (const metric of options.metrics) {
    if (metric.op === 'count' && metric.property !== undefined) return text.invalidMetric;
    if (metric.op !== 'count') {
      if (!metric.property) return text.chooseMetricField;
      const property = properties.get(metric.property);
      if (!property || !canMeasure(property, metric.op)) return text.unavailableField;
    }
    const key = JSON.stringify([metric.op, metric.property]);
    if (seen.has(key)) return text.duplicateMetric;
    seen.add(key);
  }
}
