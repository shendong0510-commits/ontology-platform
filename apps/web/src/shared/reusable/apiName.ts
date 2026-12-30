// 面向建模表单的自动 API 名生成工具：支持纯英文、驼峰/蛇形、中文及中英混合输入，保证输出合法可编辑的 ASCII 大/小驼峰标识。

export type ApiNameStyle = 'pascal' | 'camel';

export interface SuggestApiNameOptions {
  readonly style: ApiNameStyle;
  /** 仅含数字或无字母可提取时的英文前缀（按 style 自动调整首字母大小写）。 */
  readonly fallbackPrefix?: string;
  /** 同作用域内已有 API 名集合（不区分大小写），命中时自动追加数字后缀避重。 */
  readonly existingNames?: Iterable<string>;
}

const MAX_API_NAME_LENGTH = 64;
const PASCAL_PATTERN = /^[A-Z][A-Za-z0-9]{0,63}$/;
const CAMEL_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;

/** 常用汉字拼音首字母区间锚点（按 zh-Hans-CN 拼音排序）。 */
const PINYIN_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ['阿', 'a'],
  ['芭', 'b'],
  ['擦', 'c'],
  ['搭', 'd'],
  ['蛾', 'e'],
  ['发', 'f'],
  ['噶', 'g'],
  ['哈', 'h'],
  ['讥', 'j'],
  ['喀', 'k'],
  ['垃', 'l'],
  ['妈', 'm'],
  ['拿', 'n'],
  ['哦', 'o'],
  ['啪', 'p'],
  ['期', 'q'],
  ['然', 'r'],
  ['撒', 's'],
  ['塌', 't'],
  ['挖', 'w'],
  ['昔', 'x'],
  ['压', 'y'],
  ['匝', 'z'],
];

let cachedZhCollator: Intl.Collator | null | undefined;

function getZhPinyinCollator(): Intl.Collator | null {
  if (cachedZhCollator !== undefined) {
    return cachedZhCollator;
  }
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Collator === 'function') {
      const collator = new Intl.Collator('zh-Hans-CN', { sensitivity: 'base' });
      // 自检当前运行时的 ICU 是否支持中文拼音排序；不支持时退回稳定哈希
      if (collator.compare('阿', '芭') < 0 && collator.compare('芭', '擦') < 0) {
        cachedZhCollator = collator;
        return cachedZhCollator;
      }
    }
  } catch {
    // 忽略受限环境异常并走确定性兜底
  }
  cachedZhCollator = null;
  return null;
}

/** 计算字符串的稳定 FNV-1a 32 位哈希并输出固定长度小写 base36 片段。 */
function fnv1aBase36(input: string, length: number): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).padStart(length, '0').slice(-length);
}

/** 提取单个汉字的拼音首字母；无中文排序能力或非汉字区间返回 null。 */
function extractHanInitial(ch: string, collator: Intl.Collator | null): string | null {
  if (!collator) {
    return null;
  }
  if (collator.compare(ch, PINYIN_BOUNDARIES[0]![0]) < 0) {
    return null;
  }
  let matched: string | null = null;
  for (const [anchor, initial] of PINYIN_BOUNDARIES) {
    if (collator.compare(ch, anchor) >= 0) {
      matched = initial;
    } else {
      break;
    }
  }
  return matched;
}

function splitAsciiRunIntoTokens(run: string): string[] {
  return run
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(' ')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function normalizeFallbackPrefix(rawPrefix: string | undefined, style: ApiNameStyle): string {
  const letters = (rawPrefix ?? '').replace(/[^A-Za-z]/g, '');
  const base = letters || (style === 'pascal' ? 'Item' : 'field');
  const lower = base.toLowerCase();
  return style === 'pascal' ? `${lower.charAt(0).toUpperCase()}${lower.slice(1)}` : lower;
}

function formatTokens(tokens: readonly string[], style: ApiNameStyle): string {
  return tokens
    .map((token, idx) => {
      const lower = token.toLowerCase();
      if (idx === 0 && style === 'camel') {
        return lower;
      }
      return `${lower.charAt(0).toUpperCase()}${lower.slice(1)}`;
    })
    .join('');
}

function isValidForStyle(candidate: string, style: ApiNameStyle): boolean {
  return (style === 'pascal' ? PASCAL_PATTERN : CAMEL_PATTERN).test(candidate);
}

function deduplicateApiName(
  base: string,
  existingNames: Iterable<string> | undefined,
): string {
  if (!existingNames) {
    return base.slice(0, MAX_API_NAME_LENGTH);
  }
  const taken = new Set<string>();
  for (const name of existingNames) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) {
      taken.add(trimmed);
    }
  }
  const clipped = base.slice(0, MAX_API_NAME_LENGTH);
  if (!taken.has(clipped.toLowerCase())) {
    return clipped;
  }
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = String(suffix);
    const candidate = `${base.slice(0, MAX_API_NAME_LENGTH - suffixText.length)}${suffixText}`;
    if (!taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return clipped;
}

/**
 * 由显示名称自动生成合法、稳定、可手动修改的 ASCII API 名：
 * - 纯英文（含蛇形、全大写、空格与自然驼峰）直接转为规范 PascalCase / camelCase；
 * - 中文及中英混合提取英文词与汉字拼音首字母，短纯中文词自动附 3 位稳定哈希减少重名冲突；
 * - 仅含数字或符号时以安全前缀 + 数字/哈希兜底；
 * - 空输入返回空串；非空输入保证匹配对应 API 名格式正则。
 */
export function suggestApiName(raw: string, options: SuggestApiNameOptions): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }

  const { style, existingNames } = options;
  const prefix = normalizeFallbackPrefix(options.fallbackPrefix, style);
  const collator = getZhPinyinCollator();

  const tokens: string[] = [];
  let hasLatinWord = false;
  let totalHanInitials = 0;

  let index = 0;
  while (index < trimmed.length) {
    const ch = trimmed[index]!;

    if (/[A-Za-z0-9]/.test(ch)) {
      let end = index + 1;
      while (end < trimmed.length && /[A-Za-z0-9]/.test(trimmed[end]!)) {
        end += 1;
      }
      const run = trimmed.slice(index, end);
      if (/[A-Za-z]/.test(run)) {
        hasLatinWord = true;
      }
      tokens.push(...splitAsciiRunIntoTokens(run));
      index = end;
      continue;
    }

    if (/[\u4e00-\u9fff]/.test(ch)) {
      let end = index + 1;
      while (end < trimmed.length && /[\u4e00-\u9fff]/.test(trimmed[end]!)) {
        end += 1;
      }
      const hanRun = trimmed.slice(index, end);
      let initials = '';
      for (const hanChar of hanRun) {
        const initial = extractHanInitial(hanChar, collator);
        if (initial) {
          initials += initial;
        }
      }
      if (initials) {
        totalHanInitials += initials.length;
        tokens.push(initials.slice(0, 12));
      }
      index = end;
      continue;
    }

    index += 1;
  }

  let candidate = formatTokens(tokens, style);

  // 短纯中文词（如 1–3 字）追加 3 位稳定哈希，既保持可读简写又大幅降低全局撞名概率
  if (candidate && !hasLatinWord && totalHanInitials > 0 && totalHanInitials < 4) {
    candidate = `${candidate}${fnv1aBase36(trimmed, 3)}`;
  }

  // 若全为非字母（例如纯数字或标点，或受限环境未提取到拼音），用稳定前缀兜底
  if (!candidate) {
    candidate = `${prefix}${fnv1aBase36(trimmed, 4)}`;
  } else if (/^[0-9]/.test(candidate)) {
    candidate = `${prefix}${candidate}`;
  }

  candidate = candidate.slice(0, MAX_API_NAME_LENGTH);
  if (!isValidForStyle(candidate, style)) {
    candidate = `${prefix}${fnv1aBase36(trimmed, 4)}`.slice(0, MAX_API_NAME_LENGTH);
  }

  return deduplicateApiName(candidate, existingNames);
}
