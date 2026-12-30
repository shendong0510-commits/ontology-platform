import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import type { ReadonlyDetailTab } from '../components/ObjectDetailReadonly';

interface ObjectVisit {
  locationKey: string;
  scopeKey: string;
  objectId: string;
  tab: ReadonlyDetailTab;
  scrollTop: number;
}

// 仅记住当前标签页上一条详情的工作位置，任何正文与权限都要重新读取。
let lastVisit: ObjectVisit | undefined;

export function useObjectDetailReturn(scopeKey: string, objectId: string | null, visible: boolean) {
  const { key } = useLocation();
  const [arrival, setArrival] = useState(() =>
    lastVisit?.locationKey === key && lastVisit.scopeKey === scopeKey && lastVisit.objectId === objectId
      ? lastVisit : undefined,
  );
  const pane = useRef<HTMLElement | null>(null);
  const tab = useRef<ReadonlyDetailTab>(arrival?.tab ?? 'definition');
  const restoring = arrival && arrival.locationKey === key && arrival.scopeKey === scopeKey
    && arrival.objectId === objectId ? arrival : null;

  useLayoutEffect(() => {
    if (!visible || !objectId) {
      setArrival(undefined);
      tab.current = 'definition';
      return;
    }
    const element = pane.current?.closest<HTMLElement>('[data-inspector-content="true"]') ?? pane.current;
    return () => {
      if (element) {
        lastVisit = { locationKey: key, scopeKey, objectId, tab: tab.current, scrollTop: element.scrollTop };
      }
    };
  }, [visible, objectId, scopeKey, key]);

  return {
    pane,
    initialTab: restoring?.tab,
    initialScrollTop: restoring?.scrollTop,
    recordTab: (value: ReadonlyDetailTab) => {
      tab.current = value;
      setArrival(undefined);
    },
  };
}
