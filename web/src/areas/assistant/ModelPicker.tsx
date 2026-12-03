import { AnchorButton, Button, Menu, MenuItem, PopoverNext, Spinner } from '@blueprintjs/core';
import type { ApiError } from '@/lib/api/api';
import type { AgentModelList, AgentModelOption, ReasoningEffort, ReasoningOptions } from '@/lib/api/agentModelApi';
import { agentText } from '@/lib/text/agentText';

const text = agentText.model;

export function ReasoningPicker({
  options,
  value,
  disabled,
  onSelect,
}: {
  options: ReasoningOptions;
  value?: ReasoningEffort;
  disabled: boolean;
  onSelect: (level?: ReasoningEffort) => void;
}) {
  const labels = agentText.reasoning;
  const label = value ? labels.levels[value] : labels.auto;
  const choices = options.defaultLevel ? options.levels : [undefined, ...options.levels];
  return (
    <PopoverNext
      placement="top-end"
      disabled={disabled}
      content={
        <Menu role="listbox" aria-label={labels.menu}>
          {choices.map(level => (
            <MenuItem
              key={level ?? 'default'}
              roleStructure="listoption"
              selected={level === value}
              text={level ? labels.levels[level] : labels.auto}
              labelElement={level && level === options.defaultLevel ? <small>{text.default}</small> : undefined}
              onClick={() => onSelect(level)}
            />
          ))}
        </Menu>
      }
    >
      <Button
        small
        variant="minimal"
        className="composer-model"
        endIcon="caret-down"
        disabled={disabled}
        aria-label={labels.current(label)}
        title={labels.menu}
      >
        {labels.current(label)}
      </Button>
    </PopoverNext>
  );
}

/**
 * 模型列表的几种情况。legacy 表示后端明确没有模型接口，页面沿用原来的问答请求。
 * refused 表示当前身份没有问答权限或登录已过期，重试解决不了，页面直接说明原因。
 */
export type ModelsState =
  | { status: 'loading' }
  | { status: 'legacy' }
  | { status: 'refused'; kind: 'permission' | 'expired'; error: ApiError }
  | { status: 'error'; error: ApiError }
  | { status: 'ready'; list: AgentModelList };

export function ModelPicker({
  state,
  current,
  disabled,
  fallbackLabel,
  configureHref,
  onSelect,
  onRetry,
}: {
  state: ModelsState;
  current?: AgentModelOption;
  disabled: boolean;
  fallbackLabel?: string;
  /** 有权配置时给出入口。 */
  configureHref?: string;
  onSelect: (model: AgentModelOption) => void;
  onRetry: () => void;
}) {
  if (state.status === 'legacy' || state.status === 'refused') return null;
  if (state.status === 'loading')
    return (
      <span className="composer-model is-quiet">
        <Spinner size={12} />
        {text.loading}
      </span>
    );
  if (state.status === 'error')
    return (
      <Button
        small
        variant="minimal"
        icon="refresh"
        className="composer-model is-warning"
        title={state.error.code}
        onClick={onRetry}
      >
        {text.retry}
      </Button>
    );
  const { models, defaultModelRef } = state.list;
  if (!models.length)
    return configureHref ? (
      <AnchorButton role="link" small variant="minimal" icon="cog" className="composer-model" href={configureHref}>
        {text.configure}
      </AnchorButton>
    ) : (
      <span className="composer-model is-quiet">{text.empty}</span>
    );
  const label = current?.label ?? fallbackLabel ?? text.menu;
  const title = current?.provider ? `${label} · ${current.provider}` : label;
  if (models.length === 1 && current)
    return (
      <span className="composer-model" title={title}>
        <span className="assistant-sr">{text.current('')}</span>
        <span className="composer-model-name">{current.label}</span>
      </span>
    );
  return (
    <PopoverNext
      placement="top-end"
      disabled={disabled}
      content={
        <Menu role="listbox" className="composer-model-menu" aria-label={text.menu}>
          {models.map(model => (
            <MenuItem
              key={model.ref}
              roleStructure="listoption"
              selected={model.ref === current?.ref}
              text={
                <span className="composer-model-option">
                  <span>{model.label}</span>
                  {model.provider && <small>{model.provider}</small>}
                </span>
              }
              labelElement={
                model.ref === defaultModelRef ? (
                  <span className="composer-model-default">{text.default}</span>
                ) : undefined
              }
              onClick={() => onSelect(model)}
            />
          ))}
        </Menu>
      }
    >
      <Button
        small
        variant="minimal"
        className="composer-model"
        endIcon="caret-down"
        disabled={disabled}
        aria-label={text.current(label)}
        title={title}
      >
        <span className="composer-model-name">{label}</span>
      </Button>
    </PopoverNext>
  );
}
