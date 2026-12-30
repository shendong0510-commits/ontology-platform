import type { ReactElement } from 'react';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { Popover } from '../../../shared/ui/Popover';
import { VisualMark, VisualPicker, type VisualStyle } from '../../../shared/visuals';
import styles from './ObjectVisualField.module.css';

interface ObjectVisualFieldProps {
  value: VisualStyle;
  domainId: string;
  disabled?: boolean;
  onChange: (value: VisualStyle) => void;
}

/** 名称前显示实际图标。只在用户点开时展开图标和颜色选项。 */
export function ObjectVisualField({
  value,
  domainId,
  disabled,
  onChange,
}: ObjectVisualFieldProps): ReactElement {
  const session = useAuthenticatedSession();
  const domain = session.domains.find((item) => item.id === domainId);
  return (
    <div className={styles.field}>
      <span>图标</span>
      <Popover
        title="图标和颜色"
        showClose
        className={styles.chooser}
        trigger={
          <button
            type="button"
            aria-label="选择对象图标和颜色"
            data-testid="object-visual-trigger"
            className={styles.trigger}
            disabled={disabled}
          >
            <VisualMark {...value} domain={domain} size={30} />
          </button>
        }
      >
        <VisualPicker
          value={value}
          domain={domain}
          disabled={disabled}
          onChange={onChange}
        />
      </Popover>
    </div>
  );
}
