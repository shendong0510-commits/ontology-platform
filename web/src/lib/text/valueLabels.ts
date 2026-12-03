import type { Resource, ValueReference, ValueScalar } from '@/lib/model/types';

export type ValueLabels = Record<string, string>;

/**
 * 代码的显示名存在值类型上，属性只引用值类型。
 * 工作区读到定义后登记一次，显示处按属性查，不用把定义层层传下去。
 */
let registry = new Map<string, ValueLabels>();

export function registerValueLabels(resources: Resource[] | undefined) {
  registry = new Map(
    (resources ?? []).flatMap(doc =>
      doc.kind === 'valueType' && doc.valueLabels ? [[doc.apiName, doc.valueLabels] as const] : [],
    ),
  );
}

type Labelled = { valueType?: ValueReference | null; valueLabels?: ValueLabels | null };

export function labelsOf(prop: Labelled | undefined): ValueLabels | undefined {
  return prop?.valueLabels ?? (prop?.valueType ? registry.get(prop.valueType.apiName) : undefined);
}

/** 代码的显示名，没有起名时是代码本身。 */
export function codeLabel(code: unknown, labels: ValueLabels | null | undefined) {
  return labels?.[String(code)] ?? String(code);
}

/** 下拉里同时写显示名和代码，代码是真正存的值。 */
export function codeOption(code: ValueScalar | unknown, labels: ValueLabels | null | undefined) {
  const label = labels?.[String(code)];
  return { value: String(code), label: label ? `${label}（${String(code)}）` : String(code) };
}

/** 编辑时写成“代码=显示名，代码=显示名”。 */
export function writeCodes(codes: unknown[], labels: ValueLabels | null | undefined) {
  return codes.map(code => (labels?.[String(code)] ? `${code}=${labels[String(code)]}` : String(code))).join('，');
}
export function readCodes(text: string): { codes: string[]; labels: ValueLabels | undefined } {
  const pairs = text
    .split(/[,，]/)
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => item.split('=').map(part => part.trim()));
  const labels = Object.fromEntries(pairs.filter(pair => pair[0] && pair[1]).map(pair => [pair[0], pair[1]]));
  return {
    codes: [...new Set(pairs.map(pair => pair[0]).filter(Boolean))],
    labels: Object.keys(labels).length ? labels : undefined,
  };
}
