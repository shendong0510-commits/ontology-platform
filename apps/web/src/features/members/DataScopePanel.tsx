// 数据范围管理面板（管理员）：由 URL 维持当前子视图，单屏仅展示一个聚焦子面板。
import type { ReactElement } from 'react';
import type { DefinitionCatalogItem } from '../../shared/api/accessSources';
import { cx } from '../../shared/ui/cx';
import { GroupsPanel } from './GroupsPanel';
import { MemberPlantsPanel } from './MemberPlantsPanel';
import styles from './MembersCommon.module.css';
import { PlantsPanel } from './PlantsPanel';
import { SensitiveReleasesPanel } from './SensitiveReleasesPanel';

export type DataScopeSection = 'plants' | 'member-plants' | 'groups' | 'sensitive-releases';

export interface DataScopePanelProps {
  section: DataScopeSection;
  onSectionChange: (nextSection: DataScopeSection) => void;
  sensitiveProperties: readonly DefinitionCatalogItem[];
  onReloadCatalog?: () => Promise<unknown>;
}

const SECTION_OPTIONS: ReadonlyArray<{ id: DataScopeSection; label: string }> = [
  { id: 'plants', label: '范围值清单' },
  { id: 'member-plants', label: '成员范围授权' },
  { id: 'groups', label: '成员组' },
  { id: 'sensitive-releases', label: '敏感属性放行' },
];

/** 渲染受 URL 驱动的数据范围子视图切换器及当前选中面板。 */
export function DataScopePanel({
  section,
  onSectionChange,
  sensitiveProperties,
  onReloadCatalog,
}: DataScopePanelProps): ReactElement {
  return (
    <div className={styles.section}>
      <div className={styles.toolbar}>
        <div className={styles.segmented} role="group" aria-label="数据范围功能切换">
          {SECTION_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={section === option.id}
              className={cx(
                styles.segmentButton,
                section === option.id && styles.segmentActive,
              )}
              onClick={() => onSectionChange(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {section === 'plants' && <PlantsPanel />}
      {section === 'member-plants' && (
        <MemberPlantsPanel onGoToPlants={() => onSectionChange('plants')} />
      )}
      {section === 'groups' && <GroupsPanel />}
      {section === 'sensitive-releases' && (
        <SensitiveReleasesPanel
          sensitiveProperties={sensitiveProperties}
          onReloadCatalog={onReloadCatalog}
        />
      )}
    </div>
  );
}
