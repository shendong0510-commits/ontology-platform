// 类型图连线。数量标记始终与实际关系数一致，点击直线或标记可查看明细。
import { type Edge, EdgeLabelRenderer, type EdgeProps } from '@xyflow/react';
import { memo, type ReactElement } from 'react';
import { cx } from '../../../shared/ui';
import type { RoutedEdgePath } from '../geometry/edgeRouting';
import styles from '../TypeGraphPage.module.css';

export type TypeGraphEdgeData = {
  readonly edgeId: string;
  readonly description: string;
  readonly count: number;
  readonly isSelfLoop: boolean;
  readonly isDashed: boolean;
  readonly isHighlighted: boolean;
  readonly isDimmed: boolean;
  readonly summaryBadge: string;
  readonly sourceMarker: string | null;
  readonly targetMarker: string | null;
  /** 由画布结合本线/邻线标签与卡片做保守空间检查后决定，避免基数徽章压住文字。 */
  readonly showEndpointMarkers: boolean;
  readonly routed: RoutedEdgePath;
  readonly onSelectEdge: (edgeId: string) => void;
};

export type TypeGraphFlowEdge = Edge<TypeGraphEdgeData, 'graphLink'>;

/** 同一对对象只绘一条线，按选中状态显示条数、标签和基数。 */
export const GraphLinkEdge = memo(function GraphLinkEdge({
  id,
  data,
  selected,
}: EdgeProps<TypeGraphFlowEdge>): ReactElement | null {
  if (!data) {
    return null;
  }

  const {
    edgeId,
    description,
    count,
    isSelfLoop,
    isDashed,
    isHighlighted,
    isDimmed,
    summaryBadge,
    sourceMarker,
    targetMarker,
    showEndpointMarkers: allowEndpointMarkers,
    routed,
    onSelectEdge,
  } = data;

  const active = Boolean(selected || isHighlighted);
  const showName = active && count === 1 && routed.labelMaxWidth >= 108;
  const showEndpointMarkers =
    active && !isSelfLoop && allowEndpointMarkers && Boolean(sourceMarker && targetMarker);

  return (
    <>
      <g className={cx(styles.edgeGroup, isDimmed && styles.edgeDimmed)}>
        {/* 宽触控透明命中区，便于点击单条细线 */}
        <path
          d={routed.svgPath}
          fill="none"
          stroke="transparent"
          strokeWidth={18}
          className={styles.edgeHitPath}
          data-testid={`graph-edge-hit-${edgeId}`}
        />
        <path
          id={id}
          d={routed.svgPath}
          fill="none"
          className={cx(
            styles.edgeStroke,
            isDashed && styles.edgeStrokeDashed,
            active && styles.edgeStrokeActive,
          )}
          data-testid={`graph-edge-${edgeId}`}
          data-self-loop={isSelfLoop ? 'true' : 'false'}
          data-straight={routed.isStraight ? 'true' : 'false'}
          data-count={String(count)}
        />
      </g>

      <EdgeLabelRenderer>
        <button
          type="button"
          className={cx(
            styles.edgeCountPill, active && styles.edgeCountActive,
            selected && styles.edgeActiveLabelSelected, isDimmed && styles.edgeDimmed, 'nodrag nopan',
          )}
          title={summaryBadge}
          aria-label={`查看${description}`}
          style={{
            maxWidth: routed.labelMaxWidth,
            transform: `translate(-50%, -50%) translate(${routed.labelPoint.x}px, ${routed.labelPoint.y}px)`,
          }}
          data-testid={`graph-edge-badge-${edgeId}`}
          onClick={(event) => {
            event.stopPropagation();
            onSelectEdge(edgeId);
          }}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor"
            strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={isSelfLoop ? 'M5 12H3V4h10v8H9m2.5-2.5L9 12l2.5 2.5' : 'M2 8h12M5 5 2 8l3 3m6-6 3 3-3 3'} />
          </svg>
          {count}
          {showName && (
            <span data-testid={`graph-edge-label-${edgeId}`} className={styles.edgeActiveLabel}>
              {summaryBadge}
            </span>
          )}
        </button>
        {showEndpointMarkers && sourceMarker && targetMarker && (
          <>
            <span
              className={cx(styles.edgeCardinalityBadge, 'nodrag nopan')}
              style={{
                transform: `translate(-50%, -50%) translate(${routed.sourceMarkerPoint.x}px, ${routed.sourceMarkerPoint.y}px)`,
              }}
              aria-hidden="true"
            >
              {sourceMarker}
            </span>
            <span
              className={cx(styles.edgeCardinalityBadge, 'nodrag nopan')}
              style={{
                transform: `translate(-50%, -50%) translate(${routed.targetMarkerPoint.x}px, ${routed.targetMarkerPoint.y}px)`,
              }}
              aria-hidden="true"
            >
              {targetMarker}
            </span>
          </>
        )}
      </EdgeLabelRenderer>
    </>
  );
});
