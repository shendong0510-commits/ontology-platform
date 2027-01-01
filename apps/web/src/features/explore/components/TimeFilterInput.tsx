// 主表和关联明细共用时间输入。普通钟点沿用日期控件，只有重复钟点需要另选偏移。
import { useState, type ReactElement } from 'react';
import { Button, Input, Select } from '../../../shared/ui';
import { businessClock, businessTime, parseBusinessTime } from '../model/exploreTime';
import styles from '../ExplorePage.module.css';

/** 保留手填偏移，只有用户重新选择钟点或指定偏移时才变更筛选值。 */
export function TimeFilterInput({
  timeZone, value, error, onChange,
}: {
  timeZone: string | null;
  value: string;
  error: string | null;
  onChange: (value: string) => void;
}): ReactElement {
  const [manual, setManual] = useState(false);
  const native = Boolean(businessClock(timeZone));
  if (!native || manual) {
    return (
      <>
        <Input
          size="sm"
          label="带 UTC 偏移的时间"
          placeholder="YYYY-MM-DDThh:mm:ss±hh:mm"
          value={value}
          error={error ?? undefined}
          onChange={(event) => onChange(event.target.value)}
        />
        {native && (
          <div className={styles.builderActions}>
            <Button type="button" size="sm" kind="ghost" onClick={() => setManual(false)}>
              按业务时区选择
            </Button>
          </div>
        )}
      </>
    );
  }

  // 原值可能是手填的异地时刻或有微秒。只换算选择器的显示副本，未改钟点时保留原值。
  const shown = businessTime(value, timeZone);
  const wall = shown?.wall ?? value.slice(0, 19);
  const local = parseBusinessTime(wall, timeZone);
  const offsets = !local.ok && local.offsets;
  return (
    <>
      <Input
        size="sm"
        label={`时间（${timeZone}）`}
        type="datetime-local"
        step="1"
        value={wall}
        error={error ?? undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {offsets && (
        <Select
          size="sm"
          label="重复钟点的 UTC 偏移"
          options={offsets.map((offset) => ({ value: offset, label: offset }))}
          value={shown?.offset ?? null}
          onValueChange={(offset) => offset && onChange(wall + (shown?.fraction ?? '') + offset)}
        />
      )}
      <div className={styles.builderActions}>
        <Button type="button" size="sm" kind="ghost" onClick={() => {
          const parsed = parseBusinessTime(value, timeZone);
          if (parsed.ok) onChange(parsed.value);
          setManual(true);
        }}>
          填写带偏移的时间
        </Button>
      </div>
    </>
  );
}
