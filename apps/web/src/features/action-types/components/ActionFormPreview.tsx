import type { ReactElement } from 'react';
import type { ResolvedActionObjectBundle } from '../../../shared/api/actionTypes';
import { GAction } from '../../../shared/ui';
import {
  type ActionEditorState,
  BASE_TYPE_LABELS,
  getObjectPropertyMap,
  resolveEditableParameterBaseType,
} from '../model/actionModel';
import styles from '../ActionTypesPage.module.css';

interface ActionFormPreviewProps {
  action: ActionEditorState;
  objects: ReadonlyMap<string, ResolvedActionObjectBundle>;
}

/** 直接从编辑态渲染，不要求表单先通过保存校验，也不查询或提交业务数据。 */
export function ActionFormPreview({ action, objects }: ActionFormPreviewProps): ReactElement {
  const target = objects.get(action.objectType)?.document;
  const properties = getObjectPropertyMap(target);
  return (
    <aside className={styles.formPreview} aria-label="表单预览" data-testid="action-form-preview">
      <h3 className={styles.sectionTitle}>表单预览</h3>
      <div className={styles.previewSheet}>
        <div className={styles.previewHeading}>
          <GAction size={17} /> {action.name.trim() || '未命名行动'}
        </div>
        {action.parameters.length === 0 && <span className={styles.fieldHint}>无需填写参数</span>}
        {action.parameters.map((param) => {
          const type = resolveEditableParameterBaseType(param, target, objects);
          const property = param.propertyId ? properties.get(param.propertyId) : undefined;
          const name = param.name.trim() || property?.name || param.apiName;
          const object = param.objectTypeId && objects.get(param.objectTypeId)?.document;
          const choices = param.kind === 'value' && (property?.constraints?.oneOf ??
            (type === 'boolean' ? [{ value: 'true', label: '是' }, { value: 'false', label: '否' }] : []));
          const defaultValue = param.defaultMode === 'constant' ? param.defaultConstantText : '';
          const placeholder = object ? object.name : type ? BASE_TYPE_LABELS[type] : '';
          const inputType = type === 'date' ? 'date' : type === 'timestamp' ? 'datetime-local' : 'text';
          return (
            <label key={param.uid} className={styles.previewField}>
              <span>
                {name}
                {param.required && <span className={styles.requiredStar} aria-label="必填">*</span>}
              </span>
              {choices && choices.length > 0 ? (
                <select key={defaultValue} defaultValue={defaultValue} required={param.required}>
                  <option value="">请选择</option>
                  {choices.map(({ value, label }) => <option key={value} value={value}>{label || value}</option>)}
                </select>
              ) : (
                <input key={defaultValue} type={inputType} required={param.required}
                  inputMode={type === 'integer' ? 'numeric' : type === 'decimal' ? 'decimal' : undefined}
                  defaultValue={defaultValue} placeholder={placeholder} />
              )}
              {param.description && <span className={styles.fieldHint}>{param.description}</span>}
            </label>
          );
        })}
      </div>
    </aside>
  );
}
