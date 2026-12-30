// 链接抽样结果格式化模块：准确区分无样本、目标无样本、待核验、未知值与真实 0 命中，输出有效/命中/未命中/缺失/空白/重复完整计数。
import type { LinkSample, LinkSideSample } from '../api/links';

export interface LinkSideSampleDisplay {
  readonly side: 'from' | 'to';
  readonly state: LinkSideSample['state'];
  readonly tone: 'ok' | 'warn' | 'idle';
  readonly title: string;
  readonly matchText: string;
  readonly averageText: string | null;
  readonly detailParts: readonly string[];
  readonly warningText: string | null;
  readonly snapshotText: string | null;
}

export interface LinkBothSampleDisplay {
  readonly state: 'sample' | 'empty' | 'pending';
  readonly tone: 'ok' | 'warn' | 'idle';
  readonly summary: string;
  readonly detail: string | null;
}

function isKnownNumber(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatKnownCount(value: number | undefined): string {
  return isKnownNumber(value) ? String(value) : '未知';
}

function buildSideCountDetailParts(sample: LinkSideSample): string[] {
  const parts: string[] = [];
  if (isKnownNumber(sample.rows)) {
    parts.push(`抽样 ${sample.rows} 行`);
  }
  parts.push(
    `有效 ${formatKnownCount(sample.valid)}`,
    `命中 ${formatKnownCount(sample.matched)}`,
    `未命中 ${formatKnownCount(sample.unmatched)}`,
    `缺失 ${formatKnownCount(sample.nulls)}`,
    `空白 ${formatKnownCount(sample.blanks)}`,
    `重复 ${formatKnownCount(sample.duplicate)}`,
  );
  return parts;
}

/** 格式化单侧链接抽样统计：严格区分未知与真实 0，避免把未返回字段兜底成 0。 */
export function formatLinkSideSampleDisplay(
  sample: LinkSideSample,
  targetObjectName: string,
  options: { readonly isOneToOneFk?: boolean } = {},
): LinkSideSampleDisplay {
  const targetLabel = targetObjectName.trim() || (sample.side === 'from' ? '起点对象' : '终点对象');
  const title = `匹配「${targetLabel}」主键`;
  const snapshotParts: string[] = [];
  if (sample.sourceSnapshotId) {
    snapshotParts.push(`源快照 ${sample.sourceSnapshotId}`);
  }
  if (sample.targetSnapshotId) {
    snapshotParts.push(`目标快照 ${sample.targetSnapshotId}`);
  }
  const snapshotText = snapshotParts.length > 0 ? snapshotParts.join(' · ') : null;

  if (sample.state === 'pending') {
    return {
      side: sample.side,
      state: 'pending',
      tone: 'idle',
      title,
      matchText: '待核验',
      averageText: null,
      detailParts: [sample.reason?.trim() || '当前来源暂无法抽样'],
      warningText: null,
      snapshotText,
    };
  }

  const valid = isKnownNumber(sample.valid) ? sample.valid : null;
  const rows = isKnownNumber(sample.rows) ? sample.rows : null;
  const targetKeys = isKnownNumber(sample.targetKeys) ? sample.targetKeys : null;

  if (sample.state === 'empty' || valid === 0) {
    const details: string[] = [];
    if (sample.reason?.trim()) {
      details.push(sample.reason.trim());
    }
    if (rows !== null && rows > 0) {
      details.push(buildSideCountDetailParts(sample).join(' · '));
      if (valid !== null && valid > 0 && (targetKeys === 0 || targetKeys === null)) {
        details.push(`目标「${targetLabel}」样本无有效主键`);
      }
    } else if (details.length === 0) {
      details.push(
        targetKeys === 0
          ? `目标「${targetLabel}」暂无样本记录`
          : '样本内无有效键记录',
      );
    }

    const emptyLabel =
      valid !== null && valid > 0 && (targetKeys === 0 || targetKeys === null)
        ? '目标无样本'
        : '无样本';

    return {
      side: sample.side,
      state: 'empty',
      tone: 'idle',
      title,
      matchText: emptyLabel,
      averageText: null,
      detailParts: details,
      warningText: null,
      snapshotText,
    };
  }

  const matched = isKnownNumber(sample.matched) ? sample.matched : null;
  const ratio = valid !== null && valid > 0 && matched !== null ? matched / valid : null;
  const matchText =
    ratio !== null && matched !== null && valid !== null
      ? `命中 ${matched}/${valid}（${(ratio * 100).toFixed(1)}%）`
      : `命中 ${formatKnownCount(sample.matched)} / 有效 ${formatKnownCount(sample.valid)}`;

  let averageText: string | null = null;
  if (isKnownNumber(sample.average)) {
    averageText =
      targetKeys !== null
        ? `平均每条${targetLabel} ${sample.average.toFixed(2)} 条（目标有效键 ${targetKeys} 个）`
        : `平均每条${targetLabel} ${sample.average.toFixed(2)} 条`;
  } else if (targetKeys !== null && targetKeys > 0 && matched !== null) {
    averageText = `平均每条${targetLabel} ${(matched / targetKeys).toFixed(2)} 条（目标有效键 ${targetKeys} 个）`;
  }

  const detailParts = buildSideCountDetailParts(sample);

  const warnings: string[] = [];
  const isLowMatch = Boolean(sample.lowMatch) || (ratio !== null && ratio < 0.95);
  if (isLowMatch) {
    warnings.push('匹配率低于 95%，请核对连接键');
  }
  if (options.isOneToOneFk && isKnownNumber(sample.duplicate) && sample.duplicate > 0) {
    warnings.push(`已填写的一对一外键不能重复，样本发现重复键涉及 ${sample.duplicate} 行`);
  }

  return {
    side: sample.side,
    state: 'sample',
    tone: warnings.length > 0 ? 'warn' : 'ok',
    title,
    matchText,
    averageText,
    detailParts,
    warningText: warnings.length > 0 ? warnings.join('；') : null,
    snapshotText,
  };
}

/** 格式化经中间对象/关联表同一源行两端联合命中统计，未知不按 0 处理。 */
export function formatLinkBothSampleDisplay(
  both: LinkSample['both'] | undefined,
): LinkBothSampleDisplay | null {
  if (!both) {
    return null;
  }
  if (both.state === 'pending') {
    return {
      state: 'pending',
      tone: 'idle',
      summary: '同一源行联合命中：待核验',
      detail: both.reason?.trim() || '两键不在同一批源记录或暂无法联合抽样',
    };
  }
  const rows = isKnownNumber(both.rows) ? both.rows : null;
  if (both.state === 'empty' || rows === 0) {
    return {
      state: 'empty',
      tone: 'idle',
      summary: '同一源行联合命中：无样本',
      detail: both.reason?.trim() || '样本内无可用于联合核对的源行',
    };
  }
  const matched = isKnownNumber(both.matched) ? both.matched : null;
  if (rows === null || matched === null) {
    return {
      state: 'sample',
      tone: 'idle',
      summary: `同一源行同时命中 ${formatKnownCount(both.matched)} / ${formatKnownCount(both.rows)}`,
      detail: null,
    };
  }
  const pct = ((matched / rows) * 100).toFixed(1);
  return {
    state: 'sample',
    tone: matched / rows < 0.95 ? 'warn' : 'ok',
    summary: `同一源行同时命中 ${matched}/${rows}（${pct}%）`,
    detail: null,
  };
}

export interface LinkSampleSummaryBadge {
  readonly tone: 'ok' | 'warn' | 'idle';
  readonly text: string;
}

/** 汇总折叠头单行状态：区分单端与多端，避免把多端中首侧结果误作整条链接结论。 */
export function summarizeLinkSampleDisplays(
  sideDisplays: readonly LinkSideSampleDisplay[],
  bothDisplay: LinkBothSampleDisplay | null,
): LinkSampleSummaryBadge {
  const hasWarn =
    sideDisplays.some((d) => d.tone === 'warn') || bothDisplay?.tone === 'warn';
  if (hasWarn) {
    return { tone: 'warn', text: '请核对连接键' };
  }
  if (sideDisplays.length === 0) {
    return bothDisplay
      ? { tone: bothDisplay.tone, text: bothDisplay.summary }
      : { tone: 'idle', text: '待核验' };
  }
  if (sideDisplays.length === 1 && !bothDisplay) {
    const single = sideDisplays[0];
    if (!single || single.state === 'pending') {
      return { tone: 'idle', text: '待核验' };
    }
    if (single.state === 'empty') {
      return { tone: 'idle', text: single.matchText };
    }
    return { tone: 'ok', text: single.matchText };
  }

  const allPending =
    sideDisplays.every((d) => d.state === 'pending') &&
    (!bothDisplay || bothDisplay.state === 'pending');
  if (allPending) {
    return { tone: 'idle', text: '待核验' };
  }

  const allEmpty =
    sideDisplays.every((d) => d.state === 'empty') &&
    (!bothDisplay || bothDisplay.state === 'empty');
  if (allEmpty) {
    const firstLabel = sideDisplays[0]?.matchText ?? '无样本';
    const sameLabel = sideDisplays.every((d) => d.matchText === firstLabel);
    return { tone: 'idle', text: sameLabel ? firstLabel : '无样本' };
  }

  const allSampled = sideDisplays.every((d) => d.state === 'sample');
  if (allSampled) {
    if (bothDisplay?.state === 'sample') {
      return { tone: bothDisplay.tone, text: bothDisplay.summary };
    }
    if (bothDisplay?.state === 'pending') {
      return { tone: 'idle', text: '两端已抽样 · 联合待核验' };
    }
    if (bothDisplay?.state === 'empty') {
      return { tone: 'idle', text: '两端已抽样 · 联合无样本' };
    }
    return { tone: 'ok', text: '两端已抽样' };
  }

  if (sideDisplays.some((d) => d.state === 'pending') || bothDisplay?.state === 'pending') {
    return { tone: 'idle', text: '部分待核验' };
  }
  return { tone: 'idle', text: '部分无样本' };
}
