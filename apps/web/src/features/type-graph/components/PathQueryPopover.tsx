// 类型图两点路径查询浮层：仅提供当前可见已展开对象作为起终点，展示最短真实关系链并可按需展开全图重查。
import { type ReactElement, useMemo } from 'react';
import type { DefinitionHit } from '../../../shared/api/typeGraph';
import { Button, Select, type SelectOption } from '../../../shared/ui';
import type { PathQueryResult } from '../model/graphPathfinding';
import styles from '../TypeGraphPage.module.css';

export interface PathQueryPopoverProps {
  readonly nodes: readonly DefinitionHit[];
  readonly startId: string | null;
  readonly endId: string | null;
  readonly result: PathQueryResult | null;
  readonly onChangeEndpoints: (startId: string | null, endId: string | null) => void;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onSelectEdge: (edgeId: string, linkId?: string | null) => void;
  readonly onExpandAll: () => void;
  readonly onClose: () => void;
}

/** 渲染紧凑的路径查找卡片：无多余说明，直出起终点选择、路径跳步与展开全图入口。 */
export function PathQueryPopover({
  nodes,
  startId,
  endId,
  result,
  onChangeEndpoints,
  onSelectNode,
  onSelectEdge,
  onExpandAll,
  onClose,
}: PathQueryPopoverProps): ReactElement {
  const nodeNameById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node.name])),
    [nodes],
  );

  const options = useMemo<SelectOption<string>[]>(
    () =>
      nodes.map((node) => ({
        value: node.id,
        label: node.name,
        description: node.model && node.apiName ? node.apiName : undefined,
      })),
    [nodes],
  );

  return (
    <div
      className={styles.pathPopover}
      role="region"
      aria-label="查找两点间关系路径"
      data-testid="type-graph-path-panel"
    >
      <div className={styles.pathPopoverHeader}>
        <span className={styles.pathPopoverTitle}>关系路径</span>
        <button
          type="button"
          className={styles.pathCloseBtn}
          aria-label="关闭路径查询"
          data-testid="type-graph-path-close"
          onClick={onClose}
        >
          关闭
        </button>
      </div>

      <div className={styles.pathFields}>
        <Select
          size="sm"
          label="起点"
          placeholder="选择起点对象"
          options={options}
          value={startId}
          onValueChange={(next) => onChangeEndpoints(next, endId)}
        />
        <Select
          size="sm"
          label="终点"
          placeholder="选择终点对象"
          options={options}
          value={endId}
          onValueChange={(next) => onChangeEndpoints(startId, next)}
        />
      </div>

      {result && (
        <div className={styles.pathResultBox} data-testid="type-graph-path-result">
          {result.found ? (
            <>
              <div className={styles.pathSummaryLine}>
                <span>
                  {result.paths.length === 1
                    ? `最短路径 · ${result.paths[0]!.steps.length} 跳`
                    : `${result.paths.length} 条最短路径 · ${result.paths[0]!.steps.length} 跳`}
                </span>
                <button
                  type="button"
                  className={styles.pathClearBtn}
                  onClick={() => onChangeEndpoints(null, null)}
                >
                  清除
                </button>
              </div>
              <ol className={styles.pathChainList}>
                {result.paths.map((chain, chainIndex) => (
                  <li key={`${chain.nodeIds.join('>')}-${chainIndex}`} className={styles.pathChainItem}>
                    {chain.steps.map((step, stepIdx) => {
                      const fromName = nodeNameById.get(step.fromId) ?? step.fromId;
                      const toName = nodeNameById.get(step.toId) ?? step.toId;
                      const linkName =
                        step.edge.links.length === 1
                          ? step.edge.links[0]!.name
                          : `${step.edge.count} 条关系`;
                      const singleLinkId =
                        step.edge.links.length === 1 ? step.edge.links[0]!.id : null;
                      return (
                        <span key={`${step.edgeId}-${stepIdx}`} className={styles.pathStepSpan}>
                          {stepIdx === 0 && (
                            <button
                              type="button"
                              className={styles.pathNodeLink}
                              onClick={() => onSelectNode(step.fromId)}
                            >
                              {fromName}
                            </button>
                          )}
                          <span className={styles.pathArrow} aria-hidden="true">
                            →
                          </span>
                          <button
                            type="button"
                            className={styles.pathEdgeChip}
                            onClick={() => onSelectEdge(step.edgeId, singleLinkId)}
                          >
                            {linkName}
                          </button>
                          <span className={styles.pathArrow} aria-hidden="true">
                            →
                          </span>
                          <button
                            type="button"
                            className={styles.pathNodeLink}
                            onClick={() => onSelectNode(step.toId)}
                          >
                            {toName}
                          </button>
                        </span>
                      );
                    })}
                  </li>
                ))}
              </ol>
            </>
          ) : (
            <div className={styles.pathEmptyBlock}>
              <span className={styles.pathEmptyText}>
                {result.hasCollapsedGroups
                  ? '当前已展开对象间无路径。'
                  : '两点间暂无可见关系路径。'}
              </span>
              {result.hasCollapsedGroups && (
                <Button
                  size="sm"
                  kind="secondary"
                  data-testid="type-graph-path-expand-all"
                  onClick={onExpandAll}
                >
                  展开全部后重查
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
