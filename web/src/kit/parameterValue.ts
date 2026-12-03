import { fromLocalInput } from '@/lib/text/time';
import type { ActionParameter } from '@/lib/api/actionsApi';

/** 输入框里的文字转成平台类型；转不了就原样交给服务端校验。 */
export function convertValue(param: ActionParameter, raw: string): unknown {
  const { base, array } = param.dataType;
  const one = (value: string): unknown => {
    if (base === 'integer') return /^-?\d+$/.test(value) ? Number(value) : value;
    if (base === 'double') return Number.isFinite(Number(value)) ? Number(value) : value;
    if (base === 'boolean') return value === 'true' ? true : value === 'false' ? false : value;
    if (base === 'timestamp' && !/[zZ]|[+-]\d\d:?\d\d$/.test(value)) {
      return fromLocalInput(value) || value;
    }
    return value; // 文本、十进制数（按字符串传）、日期
  };
  return array
    ? raw
        .split(/[,，]/)
        .map(item => item.trim())
        .filter(Boolean)
        .map(one)
    : one(raw);
}
