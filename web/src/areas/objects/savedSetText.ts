import type { SavedSetChange } from './savedObjectSetsApi';

export const savedSetText = {
  menu: '已保存集合',
  listTitle: '我的对象集合',
  saveApplied: '保存已应用查询',
  name: '集合名称',
  save: '保存集合',
  empty: '还没有保存的集合。',
  typeUnavailable: '对象类型不可用',
  back: '返回原查询',
  open: (name: string) => `打开 ${name}`,
  remove: (name: string) => `删除 ${name}`,
  confirmRemove: (name: string) => `从已保存集合移除「${name}」？`,
  removeKeeps: '只移除这个集合的查询定义；对象、来源数据和他人的集合都不受影响。',
  delete: '删除集合',
  cancel: '取消',
  saved: (name: string) => `已保存「${name}」`,
  deleted: (name: string) => `已删除「${name}」`,
  previous: '上一页',
  next: '下一页',
  count: (n: number) => `${n} 个集合`,
  needName: '请输入集合名称。',
  reload: '重读集合',
  unusable: '已保存的查询暂不可用',
  toObjects: '回到实例浏览',
  repairBinding: '查看该类型的挂接',
  repairType: '查看该类型定义',
  repairScope: '查看消费范围',
  repairHint: '依赖修好并保存后，点“重读集合”即可继续使用。',
  current: (oldVersion: number, version: number) => `保存于 v${oldVersion} · 当前 v${version}`,
  changed: (changes: SavedSetChange[]) =>
    `${changes.map(key => dependencyLabels[key]).join('、')}已更新，按当前条件查询。`,
  readOnlyFilter: '正在按保存的条件查询。当前条件无法在筛选表单中编辑。',
};

const dependencyLabels: Record<SavedSetChange, string> = {
  objects: '对象类型',
  links: '关联',
  bindings: '挂接',
  scope: '权限范围',
};
