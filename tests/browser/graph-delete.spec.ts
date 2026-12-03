import { expect, test, type Page } from '@playwright/test';
import { committed, libraryNames, publishLibrary } from './model';

const node = (page: Page, rid: string) => page.locator(`.react-flow__node[data-id="${rid}"]`);

async function openOnGraph(page: Page, rid: string) {
  await page.goto('/p/workspace/graph');
  await node(page, rid).click();
  await expect(page.locator('.graph-drawer-content')).toBeVisible();
}

test('类型图删除对象类型：取消不变，确认后进入未保存改动，可撤销，保存后与目录一致', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'G' : 'H';
  const names = libraryNames(suffix);
  const model = await publishLibrary(page, suffix);
  const save = page.locator('.save-button');
  const drawer = page.locator('.graph-drawer-content');
  const confirm = page.getByRole('dialog', { name: '删除定义' });
  const before = await committed(page);

  // 有依赖的类型：窗口列出受影响的分组和链接；取消后节点、详情和未保存改动都不变。
  await openOnGraph(page, model.branch);
  await drawer.getByRole('button', { name: '删除对象类型' }).click();
  await expect(confirm).toContainText('分组 · ' + names.group);
  await expect(confirm).toContainText('链接类型 · ' + names.link);
  await page.screenshot({ path: testInfo.outputPath('graph-delete-dependencies.png') });
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await expect(drawer.getByRole('heading', { name: names.branch })).toBeVisible();
  await expect(node(page, model.branch)).toBeVisible();
  await expect(save).toBeDisabled();
  expect(await committed(page)).toEqual(before);

  // 目录详情页的删除走同一个窗口和同一份依赖。
  await page.goto(`/p/workspace/catalog?kind=objectType&rid=${model.branch}`);
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toContainText('分组 · ' + names.group);
  await expect(confirm).toContainText('链接类型 · ' + names.link);
  await confirm.getByRole('button', { name: '取消' }).click();

  // 确认后只进入未保存的改动：节点从图上消失，本体不变；撤销后回到原状。
  await openOnGraph(page, model.branch);
  await drawer.getByRole('button', { name: '删除对象类型' }).click();
  await confirm.getByRole('checkbox').check({ force: true });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(save).toHaveText(/保存\s*1/);
  await expect(node(page, model.branch)).toHaveCount(0);
  const notice = page.locator('.graph-removal-notice');
  await expect(notice).toContainText(names.branch);
  expect((await committed(page)).names).toContain('Branch' + suffix);
  await page.screenshot({ path: testInfo.outputPath('graph-delete-staged.png') });
  await notice.getByRole('button', { name: '撤销删除' }).click();
  await expect(save).toBeDisabled();
  await expect(node(page, model.branch)).toBeVisible();
  await expect(notice).toHaveCount(0);

  // 没有依赖的类型删除后保存：类型图和对象类型列表都不再有它。
  await openOnGraph(page, model.shelf);
  await drawer.getByRole('button', { name: '删除对象类型' }).click();
  await expect(confirm).toContainText('当前候选中未发现依赖');
  await confirm.getByRole('checkbox').check({ force: true });
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(save).toHaveText(/保存\s*1/);
  await save.click();
  const dialog = page.locator('.save-dialog');
  await expect(dialog.locator('.save-list > li')).toHaveCount(1);
  await dialog.locator('#save-comment').fill('删除' + names.shelf);
  const acknowledge = dialog.getByRole('checkbox');
  if (await acknowledge.count()) await acknowledge.check({ force: true });
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(save).toBeDisabled();
  const after = await committed(page);
  expect(after.version).toBe(before.version + 1);
  expect(after.names).not.toContain('Shelf' + suffix);
  await expect(node(page, model.shelf)).toHaveCount(0);
  await expect(node(page, model.branch)).toBeVisible();
  await page.goto('/p/workspace/catalog?kind=objectType');
  await expect(page.getByRole('link', { name: names.branch, exact: true })).toBeVisible();
  await expect(page.getByText(names.shelf, { exact: true })).toHaveCount(0);
});

test('撤销图上删除会还原删除前的未保存编辑', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'X' : 'Y';
  const model = await publishLibrary(page, suffix);
  const draft = await page.evaluate(async rid => {
    const { token } = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator;
    const prefix = '/api/v1/profiles/workspace';
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const resource = await (await fetch(prefix + '/metadata/resources/' + rid, { headers })).json();
    const operation = {
      opId: crypto.randomUUID(),
      op: 'replaceResource',
      targetRid: rid,
      resourceKind: 'objectType',
      expectedResourceVersion: resource.data.version,
      sourceRefs: [{ sourceId: 'manual', locator: 'UI' }],
      rationale: '记录书架的位置',
      value: { ...resource.data, description: '尚未保存的书架位置' },
    };
    const response = await fetch(prefix + '/changesets', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        base_version: resource.readContext.ontologyVersion,
        summary: '编辑书架',
        operations: [operation],
      }),
    });
    if (response.status !== 201) throw new Error('创建测试改动单失败 ' + response.status);
    return (await response.json()).data;
  }, model.shelf);
  await page.goto(`/p/workspace/graph?cs=${draft.id}&centerRid=${model.shelf}`);
  await expect(page.locator('.graph-drawer-content')).toContainText(libraryNames(suffix).shelf);
  await page.locator('.graph-drawer-content').getByRole('button', { name: '删除对象类型' }).click();
  const dialog = page.getByRole('dialog', { name: '删除定义' });
  await dialog.getByRole('checkbox').check({ force: true });
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await page.locator('.graph-removal-notice').getByRole('button', { name: '撤销删除' }).click();
  await expect(node(page, model.shelf)).toBeVisible();
  await expect(page.locator('.save-button')).toHaveText(/保存\s*1/);
  const restored = await page.evaluate(async id => {
    const { token } = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator;
    const response = await fetch('/api/v1/profiles/workspace/changesets/' + id, {
      headers: { Authorization: 'Bearer ' + token },
    });
    return (await response.json()).data.operations;
  }, draft.id);
  expect(restored).toEqual(draft.operations);
  await page.locator('.header-right').getByRole('button', { name: '放弃', exact: true }).click();
  await page.getByRole('button', { name: '放弃改动' }).click();
  await expect(page.locator('.save-button')).toBeDisabled();
});
