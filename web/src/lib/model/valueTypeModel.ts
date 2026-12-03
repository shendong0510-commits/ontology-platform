import type { Resource, ValueConstraints, ValueReference, ValueRelease, ValueScalar, ValueType } from './types';
import { valueTypeText as text } from '@/lib/text/uiText';

export const versionPattern = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
const integerPattern = /^-?(?:0|[1-9]\d*)$/;
const decimalPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
export type LimitField = 'minimum' | 'maximum' | 'maxScale' | 'minLength' | 'maxLength' | 'pattern';
export type ConstraintDraft = { limits: Partial<Record<LimitField, string>>; choices: string[]; pending: string };

export const patternTemplates = [
  { id: 'prefixed', expression: '^[A-Z]{3}-[0-9]{3}$', example: 'ABC-001', ...text.patternTemplates.prefixed },
  { id: 'digits', expression: '^[0-9]{6}$', example: '001234', ...text.patternTemplates.digits },
  { id: 'lettersDigits', expression: '^[A-Z]{2}[0-9]{4}$', example: 'AB0123', ...text.patternTemplates.lettersDigits },
];

export function patternDescription(expression: string) {
  return patternTemplates.find(item => item.expression === expression);
}

export function isValueType(resource?: Resource): resource is ValueType {
  return resource?.kind === 'valueType';
}

export function releasesOf(resource: ValueType): ValueRelease[] {
  return [
    { valueVersion: resource.valueVersion, baseType: resource.baseType, constraints: resource.constraints },
    ...(resource.releases ?? []),
  ];
}

export function preserveReleasedVersions(resource: ValueType, previous: Resource | undefined) {
  if (!isValueType(previous)) return;
  const all = new Map(releasesOf(previous).map(release => [release.valueVersion, release]));
  for (const release of resource.releases ?? []) all.set(release.valueVersion, release);
  all.delete(resource.valueVersion);
  if (all.size) resource.releases = [...all.values()];
}

export function sameValueReference(left?: ValueReference | null, right?: ValueReference | null) {
  return left?.apiName === right?.apiName && left?.version === right?.version;
}

/** 属性引用的值类型里的可选值。 */
export function allowedValuesOf(prop: { valueType: ValueReference | null }, resources: Resource[]): ValueScalar[] {
  const type = prop.valueType && resources.find(doc => isValueType(doc) && doc.apiName === prop.valueType!.apiName);
  return type && isValueType(type)
    ? (releasesOf(type).find(release => release.valueVersion === prop.valueType!.version)?.constraints.allowedValues ??
        [])
    : [];
}

export function formatReference(reference: ValueReference) {
  return reference.apiName + '@' + reference.version;
}

export function referenceProblem(reference: ValueReference | null | undefined, base: string, resources: Resource[]) {
  if (!reference) return undefined;
  const definition = resources.find(item => item.kind === 'valueType' && item.apiName === reference.apiName);
  const release =
    isValueType(definition) && releasesOf(definition).find(item => item.valueVersion === reference.version);
  if (!release) return text.missingVersion;
  if (release.baseType !== base) return text.incompatibleBase;
}

export function newConstraints(values: ValueConstraints = {}): ConstraintDraft {
  const limits: ConstraintDraft['limits'] = {};
  for (const field of ['minimum', 'maximum', 'maxScale', 'minLength', 'maxLength', 'pattern'] as const) {
    if (values[field] !== undefined) limits[field] = String(values[field]);
  }
  return { limits, choices: (values.allowedValues ?? []).map(String), pending: '' };
}

export function limitFields(base: string): LimitField[] {
  if (base === 'string') return ['minLength', 'maxLength', 'pattern'];
  if (base === 'decimal') return ['minimum', 'maximum', 'maxScale'];
  return base === 'boolean' ? [] : ['minimum', 'maximum'];
}

function scalar(raw: string, base: string): ValueScalar | undefined {
  if (base === 'string') return raw;
  const value = raw.trim();
  if (base === 'boolean') return value === 'true' ? true : value === 'false' ? false : undefined;
  if (base === 'date') return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
  if (base === 'timestamp')
    return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) ? value : undefined;
  if (base === 'decimal') return decimalPattern.test(value) ? value : undefined;
  if (base === 'integer') {
    const parsed = Number(value);
    return integerPattern.test(value) && Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  const parsed = Number(value);
  return decimalPattern.test(value) && Number.isFinite(parsed) ? parsed : undefined;
}

export function parseConstraints(draft: ConstraintDraft, base: string) {
  const constraints: ValueConstraints = {};
  const errors: Record<string, string> = {};
  for (const key of limitFields(base)) {
    const input = draft.limits[key] ?? '';
    if (!input.length) continue;
    const path = 'constraints/' + key;
    if (key === 'pattern') {
      constraints.pattern = input;
    } else if (key === 'minLength' || key === 'maxLength' || key === 'maxScale') {
      const value = scalar(input, 'integer');
      if (typeof value === 'number' && value >= 0 && (key !== 'maxScale' || value <= 18)) constraints[key] = value;
      else errors[path] = key === 'maxScale' ? text.scaleRange : text.nonnegativeInteger;
    } else {
      const value = scalar(input, base);
      if (typeof value === 'number' || typeof value === 'string') constraints[key] = value;
      else errors[path] = text.invalidScalar;
    }
  }
  if (
    constraints.minLength !== undefined &&
    constraints.maxLength !== undefined &&
    constraints.minLength > constraints.maxLength
  ) {
    errors['constraints/maxLength'] = text.invertedLength;
  }
  if (
    typeof constraints.minimum === 'number' &&
    typeof constraints.maximum === 'number' &&
    constraints.minimum > constraints.maximum
  ) {
    errors['constraints/maximum'] = text.invertedBounds;
  }
  if (draft.choices.length) {
    const choices = draft.choices.map(raw => scalar(raw, base));
    if (choices.length > 100) errors['constraints/allowedValues'] = text.enumLimit;
    else if (choices.some(item => item === undefined)) errors['constraints/allowedValues'] = text.invalidScalar;
    else constraints.allowedValues = choices as ValueScalar[];
  }
  if (draft.pending.trim()) errors['constraints/allowedValues'] = text.enumEntry;
  return { constraints, errors };
}

export function suggestedVersion(resource: ValueType) {
  const previous = releasesOf(resource).map(release => release.valueVersion.split('.').map(Number));
  previous.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  const [major, minor, patch] = previous[0];
  return [major, minor, patch + 1].join('.');
}
