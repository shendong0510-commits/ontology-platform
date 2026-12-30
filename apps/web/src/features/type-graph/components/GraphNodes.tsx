// 类型图自定义卡片组件：区分本组对象、其他分组/公共虚线对象、聚焦中心与折叠标签卡片；按权限裁剪技术名，并就地展示分组色标与授权对象数。
import { Handle, type Node, type NodeProps, Position } from '@xyflow/react';
import { memo, type ReactElement } from 'react';
import {
  formatObjectCountWithUnit,
  normalizeObjectCountValue,
} from '../../../shared/api/objectCounts';
import type { DomainIcon, ObjectIcon } from '../../../shared/api/generated';
import { VisualMark } from '../../../shared/visuals';
import { cx } from '../../../shared/ui';
import type { TypeGraphNodeReferenceKind } from '../model/graphModel';
import styles from '../TypeGraphPage.module.css';

export type ObjectGraphNodeData = {
  readonly nodeId: string;
  readonly domainId: string;
  readonly name: string;
  /** 仅当具备建模查看权限时传入 API 名；业务视图必须为 null。 */
  readonly apiName: string | null;
  /** 是否处于建模视角（对应 DefinitionHit.model）。 */
  readonly isModelingView?: boolean;
  readonly domainName: string | null;
  readonly domainColor: string;
  readonly domainIcon?: DomainIcon;
  readonly icon?: ObjectIcon;
  readonly colorHue?: number;
  readonly isPublicDomain: boolean;
  /** 本组 / 公共分组 / 跨组引用，用于明确呈现节点归属与虚线引用样式。 */
  readonly referenceKind?: TypeGraphNodeReferenceKind;
  /** 全部分组视图或单组视图中的公共/其他分组节点直接显示分组名。 */
  readonly showDomainName: boolean;
  readonly primaryLabel: string | null;
  /** 已发布对象的授权对象数：0 为真实零值，null 为未知；草稿为 undefined 且不展示。 */
  readonly count?: number | null;
  readonly isExternal: boolean;
  readonly isDraft: boolean;
  readonly isFocusCenter: boolean;
  readonly isHighlighted: boolean;
  readonly isDimmed: boolean;
  readonly compactZoom: boolean;
  /** 节点连线交互开关。 */
  readonly connectEnabled: boolean;
};

export type GroupGraphNodeData = {
  readonly domainColor?: string;
  readonly groupId: string;
  readonly groupLabel: string;
  readonly displayName: string;
  readonly memberCount: number;
  readonly isHighlighted: boolean;
  readonly isDimmed: boolean;
  readonly compactZoom: boolean;
  readonly onExpandGroup: (label: string) => void;
};

export type ObjectFlowNode = Node<ObjectGraphNodeData, 'objectNode'>;
export type GroupFlowNode = Node<GroupGraphNodeData, 'groupNode'>;
export type TypeGraphFlowNode = ObjectFlowNode | GroupFlowNode;

const BORDER_SIDES = [Position.Left, Position.Right, Position.Top, Position.Bottom] as const;

/** 固定尺寸的节点保留名称首尾，避免同前缀的对象只显示相同的前半段。 */
function nodeName(name: string, compact: boolean, focus: boolean) {
  const chars = Array.from(name);
  const width = (ch: string) => /[\x20-\x7e]/.test(ch) ? 0.6 : 1;
  const lineWidth = (compact ? 7 : 10) - (focus ? 3 : 0);
  const size = chars.reduce((sum, ch) => sum + width(ch), 0);
  if (size <= lineWidth * 2) return { text: name, multiline: size > lineWidth };
  let start = 0;
  let end = chars.length;
  for (let used = 0; used + width(chars[start]) <= lineWidth - 1; start++) {
    used += width(chars[start]);
  }
  for (let used = 0; used + width(chars[end - 1]) <= lineWidth - 1; end--) {
    used += width(chars[end - 1]);
  }
  return { text: chars.slice(0, start).join('') + '…' + chars.slice(end).join(''), multiline: true };
}

/** 渲染对象类型卡片：四周可拖线，中央保留拖卡和选中，低缩放隐藏次级信息优先保留名称可读性。 */
export const ObjectNodeCard = memo(function ObjectNodeCard({
  data,
  selected,
}: NodeProps<ObjectFlowNode>): ReactElement {
  const showCount = !data.isDraft;
  const normalizedCount = showCount ? normalizeObjectCountValue(data.count) : null;
  const countText = showCount ? formatObjectCountWithUnit(normalizedCount) : null;
  const isCountUnknown = showCount && normalizedCount === null;
  const isModelingView = data.isModelingView ?? Boolean(data.apiName);
  const isBusinessSameDomainPublished =
    !isModelingView && !data.showDomainName && showCount;

  const domainText = data.showDomainName && data.domainName ? data.domainName : null;
  const displayName = nodeName(data.name, data.compactZoom, data.isFocusCenter);
  const secondaryText = isBusinessSameDomainPublished
    ? null
    : data.apiName && !displayName.multiline && !(domainText && countText)
      ? data.apiName
      : !domainText && !displayName.multiline
        ? (data.primaryLabel ?? null)
        : null;
  const showBottomRow = !data.compactZoom && Boolean(domainText || secondaryText || countText);

  return (
    <div
      className={cx(
        styles.objectCard,
        data.compactZoom && styles.cardCompact,
        displayName.multiline && styles.multilineCard,
        data.isExternal && styles.objectCardExternal,
        data.isFocusCenter && styles.objectCardFocus,
        selected && styles.cardSelected,
        !selected && data.isHighlighted && styles.cardHighlighted,
        data.isDimmed && styles.cardDimmed,
      )}
      data-testid={`graph-node-${data.nodeId}`}
      data-full-name={displayName.multiline ? data.name : undefined}
      data-domain-id={data.domainId}
      data-public={data.isPublicDomain ? 'true' : 'false'}
      data-external={data.isExternal ? 'true' : 'false'}
      data-reference-kind={data.referenceKind ?? (data.isPublicDomain ? 'public' : data.isExternal ? 'cross-group' : 'own')}
      data-draft={data.isDraft ? 'true' : 'false'}
      data-focus-center={data.isFocusCenter ? 'true' : 'false'}
    >
      {/* 只在拖线过程中让整张可用卡片接收放下，平时内部区域仍可选中、拖动。 */}
      <Handle
        id="card-target"
        type="target"
        position={Position.Left}
        isConnectable={data.connectEnabled}
        isConnectableStart={false}
        className={styles.dropTarget}
        aria-hidden="true"
        tabIndex={-1}
      />
      {BORDER_SIDES.map((side) => (
        <Handle
          key={side}
          id={`port-${side}`}
          type="source"
          position={side}
          isConnectable={data.connectEnabled}
          isConnectableEnd={false}
          className={data.connectEnabled ? styles.connectHandle : styles.hiddenHandle}
          data-testid={data.connectEnabled ? `graph-node-handle-${side}-${data.nodeId}` : undefined}
          aria-hidden="true"
          tabIndex={-1}
        />
      ))}

      <div className={styles.cardTopRow}>
        <VisualMark icon={data.icon} colorHue={data.colorHue} color={data.domainColor} size={data.compactZoom ? 18 : 22} />
        <span
          className={cx(styles.cardTitle, data.compactZoom && styles.cardTitleCompact)}
        title={displayName.multiline ? undefined : data.name}
        >
        {displayName.text}
        </span>
        {data.isFocusCenter && <span className={styles.focusBadge}>聚焦</span>}
        {data.isDraft && (
          <span
            className={styles.draftDot}
            title="当前改动单草稿"
            aria-label="当前改动单草稿"
          />
        )}
      </div>

      {showBottomRow && (
        <div className={styles.cardBottomRow}>
          {(domainText || secondaryText) && (
            <span className={styles.cardSubtitleGroup}>
              {domainText && (data.domainIcon
                ? <VisualMark icon={data.domainIcon} color={data.domainColor} size={14} />
                : <span aria-hidden="true" className={styles.cardDomainSwatch} style={{backgroundColor: data.domainColor}} />)}
              {domainText && (
                <span
                  className={styles.cardDomainName}
                  data-testid={`graph-node-domain-${data.nodeId}`}
                  title={domainText}
                >
                  {domainText}
                </span>
              )}
              {domainText && secondaryText && (
                <span className={styles.cardDomainSep} aria-hidden="true">
                  ·
                </span>
              )}
              {secondaryText && (
                <span
                  className={cx(styles.cardSubtitle, data.apiName && styles.cardSubtitleMono)}
                  title={secondaryText}
                >
                  {secondaryText}
                </span>
              )}
            </span>
          )}
          {countText && (
            <span
              className={cx(styles.cardCount, isCountUnknown && styles.cardCountUnknown)}
              data-testid={`graph-node-count-${data.nodeId}`}
              title={`对象数：${countText}`}
              aria-label={`对象数 ${countText}`}
            >
              {countText}
            </span>
          )}
        </div>
      )}
    </div>
  );
});

/** 渲染按主标签折叠的虚线分组卡片，仅呈现服务端返回的成员类型数并提供直接展开操作。 */
export const GroupNodeCard = memo(function GroupNodeCard({
  data,
  selected,
}: NodeProps<GroupFlowNode>): ReactElement {
  return (
    <div
      className={cx(
        styles.groupCard,
        data.compactZoom && styles.cardCompact,
        selected && styles.cardSelected,
        !selected && data.isHighlighted && styles.cardHighlighted,
        data.isDimmed && styles.cardDimmed,
      )}
      data-testid={`graph-group-${data.groupId}`}
      onDoubleClick={(event) => {
        event.stopPropagation();
        data.onExpandGroup(data.groupLabel);
      }}
    >
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={false}
        className={styles.hiddenHandle}
        tabIndex={-1}
        aria-hidden="true"
      />
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={false}
        className={styles.hiddenHandle}
        tabIndex={-1}
        aria-hidden="true"
      />

      <div className={styles.cardTopRow}>
        {data.domainColor && (
          <span aria-hidden="true" className={styles.cardDomainSwatch} style={{ background: data.domainColor }} />
        )}
        <span
          className={cx(styles.cardTitle, data.compactZoom && styles.cardTitleCompact)}
          title={data.displayName}
        >
          {data.displayName}
        </span>
        <button
          type="button"
          className={styles.groupExpandBtn}
          data-testid={`graph-group-expand-${data.groupId}`}
          onClick={(event) => {
            event.stopPropagation();
            data.onExpandGroup(data.groupLabel);
          }}
        >
          展开
        </button>
      </div>

      {!data.compactZoom && (
        <div className={styles.cardSubtitle}>{data.memberCount} 个对象类型</div>
      )}
    </div>
  );
});
