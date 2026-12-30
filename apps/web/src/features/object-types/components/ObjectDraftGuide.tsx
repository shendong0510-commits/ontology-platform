// 手动创建和编辑使用同一组步骤，属性与权限未配置时仍可保存草稿。
import { type ReactElement, type ReactNode, useRef } from 'react';
import { Button, GLink, StatusDot } from '../../../shared/ui';
import { VisualMark } from '../../../shared/visuals';
import { useAuthenticatedSession } from '../../../app/session/SessionContext';
import { DATA_SCOPE_LABELS, type EditableObjectDraft } from '../model/draftModel';
import type { ObjectSaveStatus } from '../model/saveEngine';
import { ObjectStepRail } from './ObjectStepRail';
import styles from './ObjectDraftGuide.module.css';

const STEPS = [
  { id: 'naming', label: '基本信息', heading: '设置对象名称和图标' },
  { id: 'properties', label: '属性', heading: '设置属性、主键与标题' },
  { id: 'source', label: '来源与范围', heading: '选择数据来源与范围' },
  { id: 'review', label: '确认', heading: '确认对象类型' },
] as const;

export type DraftStep = typeof STEPS[number]['id'];

interface GuideProps {
  step: DraftStep;
  onStepChange: (step: DraftStep) => void;
  domainName: string;
  newObject: boolean;
  hasWritableChange: boolean;
  draft: EditableObjectDraft;
  showRelations: boolean;
  onShowRelations?: () => void;
  saveStatus: ObjectSaveStatus;
  dirty: boolean;
  canSave: boolean;
  retry: boolean;
  pendingExit: boolean;
  onSave: () => void;
  onFinish: () => void;
  onExit: () => void;
  tools: ReactNode;
  children: ReactNode;
}

export function ObjectDraftGuide({
  step, onStepChange, domainName, newObject, hasWritableChange, draft, showRelations, onShowRelations,
  saveStatus, dirty, canSave, retry, pendingExit, onSave, onFinish, onExit, tools, children,
}: GuideProps): ReactElement {
  const body = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const index = STEPS.findIndex((entry) => entry.id === step);
  const next = STEPS[index + 1];
  const previous = STEPS[index - 1];
  const hasName = Boolean(draft.name.trim());
  const saving = saveStatus === 'saving';
  const settled = Boolean(
    draft.stableId &&
      !dirty &&
      saveStatus !== 'error' &&
      saveStatus !== 'conflict' &&
      !retry &&
      !saving,
  );
  const isNewUnsaved = newObject && !draft.stableId;
  const showPrimaryFinish = newObject && settled;
  const showExistingCleanExit = !newObject && settled;
  const statusLabel = pendingExit && saving ? '正在保存，完成后退出…'
    : saving ? '正在保存…'
    : saveStatus === 'error' ? '保存失败'
    : saveStatus === 'conflict' ? '有更新冲突'
    : saveStatus === 'saved' ? (draft.itemRevision === null ? '与发布版一致' : '草稿已保存')
    : dirty && !hasWritableChange ? '未保存'
    : dirty && canSave ? '待自动保存'
    : dirty ? '未保存'
    : !hasWritableChange && !newObject ? '尚未修改'
    : '自动保存草稿';

  function select(target: DraftStep): void {
    onStepChange(target);
    body.current?.scrollTo(0, 0);
    window.requestAnimationFrame(() => {
      if (target === 'naming') {
        body.current?.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
      } else {
        heading.current?.focus();
      }
    });
  }

  function isComplete(id: DraftStep): boolean {
    if (id === 'naming') return hasName;
    if (id === 'properties') return Boolean(draft.properties.length && draft.primaryKey && draft.title);
    if (id === 'source') return Boolean(draft.sourceKind && draft.dataScope && (draft.dataScope !== 'plant' || draft.plantProperty));
    return false;
  }

  const finalStep = !next || showRelations;
  return (
    <div className={styles.frame}>
      <aside className={styles.sidebar}>
        <div className={styles.identity}>
          <strong>{newObject ? draft.name.trim() || '新对象' : draft.name.trim() || '编辑对象类型'}</strong>
          <span>{domainName}</span>
        </div>
        <ObjectStepRail
          label="对象建模步骤"
          steps={STEPS}
          current={showRelations ? null : step}
          onSelect={select}
          isDisabled={(id) => !hasName && step === 'naming' && id !== 'naming'}
          isComplete={isComplete}
        >
          {onShowRelations && draft.stableId && (
            <button
              type="button"
              className={styles.relations}
              aria-pressed={showRelations}
              onClick={() => {
                onShowRelations();
                body.current?.scrollTo(0, 0);
                window.requestAnimationFrame(() => heading.current?.focus());
              }}
            >
              <GLink size={16} />
              关系
            </button>
          )}
        </ObjectStepRail>
      </aside>
      <div className={styles.main}>
        <div className={styles.top}>
          <h2 ref={heading} className={styles.heading} tabIndex={-1}>
            {showRelations ? '对象关系' : STEPS[index].heading}
          </h2>
          {tools}
        </div>
        <div ref={body} className={styles.body}>
          {children}
        </div>
        <footer className={styles.footer}>
          <span role="status" data-testid="object-save-status" data-save-status={saveStatus}>
            <StatusDot
              tone={saveStatus === 'error' || saveStatus === 'conflict' ? 'bad'
                : saveStatus === 'saved' ? 'ok' : saving ? 'info' : 'idle'}
              label={statusLabel}
            />
          </span>
          <div className={styles.actions}>
            {!showPrimaryFinish && !showExistingCleanExit && (
              <Button
                kind="ghost"
                data-testid="object-edit-exit"
                disabled={pendingExit}
                onClick={onExit}
              >
                {pendingExit ? '保存后退出…' : isNewUnsaved ? '取消' : '退出编辑'}
              </Button>
            )}
            {!showRelations && previous && (
              <Button kind="ghost" disabled={pendingExit} onClick={() => select(previous.id)}>
                上一步
              </Button>
            )}
            {showExistingCleanExit ? (
              <Button
                kind={finalStep ? 'primary' : 'secondary'}
                data-testid="object-edit-exit"
                disabled={pendingExit}
                onClick={onExit}
              >
                退出编辑
              </Button>
            ) : showPrimaryFinish ? (
              <Button
                kind={finalStep ? 'primary' : 'secondary'}
                data-testid="object-edit-finish"
                disabled={pendingExit}
                onClick={onFinish}
              >
                完成编辑
              </Button>
            ) : (
              <Button
                kind={finalStep ? 'primary' : 'secondary'}
                data-testid="object-save-now"
                disabled={!canSave || !hasName || saving || pendingExit}
                onClick={onSave}
              >
                {retry ? '重试上次保存' : '保存草稿'}
              </Button>
            )}
            {!showRelations && next && (
              <Button
                kind="primary"
                data-testid="object-draft-next"
                disabled={(step === 'naming' && !hasName) || pendingExit}
                onClick={() => select(next.id)}
              >
                下一步
              </Button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}

export function ObjectDraftReview({
  draft, domainName, primaryKey, title, scopeProperty, onStepChange,
}: {
  draft: EditableObjectDraft;
  domainName: string;
  primaryKey: string | null;
  title: string | null;
  scopeProperty: string | null;
  onStepChange: (step: DraftStep) => void;
}): ReactElement {
  const session = useAuthenticatedSession();
  const domain = session.domains.find((item) => item.id === draft.domainId);
  const table = draft.tableSource?.main;
  function propLabel(key: string | null): string {
    const property = draft.properties.find((prop) => prop.rowKey === key);
    return property?.name.trim() || property?.apiName || '未指定';
  }
  return (
    <div className={styles.review} data-testid="object-draft-review">
      <div className={styles.summary}>
        <VisualMark domain={domain} icon={draft.icon} colorHue={draft.colorHue} size={36} />
        <div>
          <strong>{draft.name.trim() || '未命名对象类型'}</strong>
          <span>{domainName}</span>
        </div>
        <Button size="sm" kind="ghost" onClick={() => onStepChange('naming')}>修改基本信息</Button>
      </div>
      {draft.description.trim() && <p>{draft.description.trim()}</p>}
      <dl className={styles.facts}>
        <dt>属性</dt>
        <dd>
          {draft.properties.length} 项
          <Button size="sm" kind="ghost" onClick={() => onStepChange('properties')}>修改属性</Button>
        </dd>
        <dt>主键</dt><dd>{propLabel(primaryKey)}</dd>
        <dt>标题</dt><dd>{propLabel(title)}</dd>
        <dt>数据来源</dt>
        <dd>
          <span>{draft.sourceKind === 'table' && table
            ? [table.namespace, table.name].filter(Boolean).join('.')
            : draft.sourceKind === 'action' ? '行动供数' : '暂未接入'}</span>
          <Button size="sm" kind="ghost" onClick={() => onStepChange('source')}>修改来源与范围</Button>
        </dd>
        <dt>数据范围</dt><dd>{draft.dataScope === 'plant' && scopeProperty
          ? `按「${propLabel(scopeProperty)}」限制`
          : draft.dataScope ? DATA_SCOPE_LABELS[draft.dataScope] : '未指定'}</dd>
        {draft.grain.trim() && <><dt>记录粒度</dt><dd>{draft.grain.trim()}</dd></>}
      </dl>
    </div>
  );
}
