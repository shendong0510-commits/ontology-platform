import { showTime } from './time';
import type { Binding } from '@/lib/model/types';
import type { ReadModelStatus } from '@/lib/model/bindingTypes';

export const readModeLabels: Record<Binding['readMode'], string> = {
  virtual: '直接读（开发核对）',
  materialized: '索引到对象库',
};

const modelStates = {
  unbuilt: 'readModelUnbuilt',
  failed: 'readModelFailed',
  stale: 'readModelStale',
  refreshing: 'readModelRefreshing',
  unavailable: 'readModelSource',
  interrupted: 'readModelInterrupted',
};

export function readModelCanRead(model?: ReadModelStatus) {
  return model?.readable ?? model?.state === 'ready';
}

/** 与服务端诊断一致：先看这次是否失败，再看可读和行数。刷新失败时旧索引可能仍可读，但状态仍是失败。 */
export function readModelTypeState(model: ReadModelStatus) {
  if (model.state === 'failed') return model.lastSuccess ? 'readModelRefreshFailed' : 'readModelFailed';
  if (readModelCanRead(model)) return model.rowCount ? 'healthy' : 'empty';
  return model.state === 'ready' ? 'unknown' : modelStates[model.state];
}

export function readModelTime(value: string) {
  return showTime(value);
}
