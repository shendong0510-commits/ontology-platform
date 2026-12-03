import { Button, HTMLSelect, Icon } from '@blueprintjs/core';
import { useLayoutEffect, type ReactNode, type RefObject } from 'react';
import { agentText as text } from '@/lib/text/agentText';
import { nowInput } from './answerText';

/**
 * 底部输入框：问题在上；底栏左边是查询时点，右边依次是模型选择和发送或停止。
 * 中文输入法选词时按 Enter 只上屏，不发送。
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  pending,
  timeMode,
  timeInput,
  onTime,
  timeInvalid,
  notice,
  blockReason,
  model,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  pending: boolean;
  timeMode: 'now' | 'history';
  timeInput: string;
  onTime: (mode: 'now' | 'history', input: string) => void;
  timeInvalid: boolean;
  notice?: string;
  /** 不能开始新对话的原因，例如模型列表还没读到。 */
  blockReason?: string;
  model?: ReactNode;
  inputRef: RefObject<HTMLTextAreaElement>;
}) {
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = input.scrollHeight + 'px';
  }, [value, inputRef]);
  const blocked = pending && value.trim() !== '';
  return (
    <form
      className={`assistant-composer${pending ? ' is-pending' : ''}`}
      onSubmit={event => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <textarea
        ref={inputRef}
        className="composer-input"
        aria-label={text.questionLabel}
        placeholder={text.placeholder}
        rows={1}
        value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey) return;
          // 输入法组字时的 Enter 交给输入法上屏。
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          onSubmit();
        }}
      />
      <div className="composer-bar">
        <div className="composer-time">
          <Icon icon="time" size={14} />
          <HTMLSelect
            minimal
            aria-label={text.timeLabel}
            value={timeMode}
            options={[
              { value: 'now', label: text.timeNow },
              { value: 'history', label: text.timeHistory },
            ]}
            onChange={event => {
              const mode = event.target.value === 'history' ? 'history' : 'now';
              onTime(mode, mode === 'history' && !timeInput ? nowInput() : timeInput);
            }}
          />
          {timeMode === 'history' && (
            <>
              <input
                type="datetime-local"
                className={`bp6-input composer-time-input${timeInvalid ? ' bp6-intent-danger' : ''}`}
                aria-label={text.timeInput}
                aria-invalid={timeInvalid || undefined}
                step={60}
                value={timeInput}
                onChange={event => onTime('history', event.target.value)}
              />
              <span className="composer-zone">{text.beijing}</span>
            </>
          )}
        </div>
        <span className="composer-notice" role="status">
          {timeInvalid
            ? text.timeInvalid
            : blocked
              ? text.waitingSend
              : !pending && blockReason
                ? blockReason
                : (notice ?? '')}
        </span>
        <div className="composer-actions">
          {model}
          {/* 两个按钮用不同的 key：点停止时同一个元素若被改成提交按钮，这次点击会接着提交表单。 */}
          {pending ? (
            <Button key="stop" className="composer-stop" icon="stop" onClick={onStop} aria-label={text.stop}>
              {text.stop}
            </Button>
          ) : (
            <Button
              key="send"
              type="submit"
              intent="primary"
              className="composer-send"
              icon="arrow-up"
              aria-label={text.send}
              disabled={!value.trim() || timeInvalid || !!blockReason}
            />
          )}
        </div>
      </div>
    </form>
  );
}
