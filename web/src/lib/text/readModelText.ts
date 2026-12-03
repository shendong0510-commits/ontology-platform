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

export function readModelTypeState(model: ReadModelStatus) {
  if (readModelCanRead(model)) return model.rowCount ? 'healthy' : 'empty';
  if (model.state === 'failed' && model.lastSuccess) return 'readModelRefreshFailed';
  return model.state === 'ready' ? 'unknown' : modelStates[model.state];
}

export function readModelTime(value: string) {
  return showTime(value);
}
