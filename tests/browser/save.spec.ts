import { expect, test, type Page } from '@playwright/test';

async function createType(page: Page, apiName: string, name: string) {
  await page.goto('/p/workspace/catalog?kind=objectType&new=objectType&step=0');
  const footer = page.locator('.wizard-footer');
  // 第一步是选表。这里没有表，先不选。
  await expect(page.locator('.table-step')).toBeVisible();
  await footer.getByRole('button', { name: '下一步' }).click();
  await page.locator('#resource-displayName').fill(name);
  await page.locator('#resource-apiName').fill(apiName);
  await footer.getByRole('button', { name: '下一步' }).click();
  await footer.getByRole('button', { name: '下一步' }).click();
  await footer.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('.resource-wizard')).toHaveCount(0);
}

/** 读当前版本号和已生效的类型，确认未保存的改动没有进入本体。 */
const current = (page: Page) => page.evaluate(async () => {
  const token = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator.token;
  const reply = await fetch('/api/v1/profiles/workspace/metadata/resources?pageSize=200', { headers: { Authorization: `Bearer ${token}` } });
  const { data, readContext } = await reply.json();
  return { version: readContext.ontologyVersion as number, names: data.items.map((item: { apiName: string }) => item.apiName) as string[] };
});

test('改动点保存才进入本体，可以单项撤销或全部放弃', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'A' : 'B';
  const save = page.locator('.save-button'), dialog = page.locator('.save-dialog');
  await page.goto('/');
  await expect(save).toBeDisabled();
  const before = await current(page);

  await createType(page, 'Depot' + suffix, '仓库' + suffix);
  await createType(page, 'Parcel' + suffix, '包裹' + suffix);
  await expect(save).toHaveText(/保存\s*2/);
  await page.reload();
  await expect(save).toHaveText(/保存\s*2/);
  expect(await current(page)).toEqual(before);

  await save.click();
  await expect(dialog.locator('.save-list > li')).toHaveCount(2);
  await dialog.getByRole('button', { name: '撤销对 包裹' + suffix + ' 的改动' }).click();
  await expect(dialog.locator('.save-list > li')).toHaveCount(1);
  const confirm = dialog.getByRole('button', { name: '保存', exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('checkbox').check({ force: true });
  await dialog.locator('#save-comment').fill('新建仓库');
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(save).toBeDisabled();
  const saved = await current(page);
  expect(saved.version).toBe(before.version + 1);
  expect(saved.names).toContain('Depot' + suffix);
  expect(saved.names).not.toContain('Parcel' + suffix);

  await createType(page, 'Trial' + suffix, '试用' + suffix);
  await page.locator('.header-right').getByRole('button', { name: '放弃', exact: true }).click();
  await page.getByRole('button', { name: '放弃改动' }).click();
  await expect(save).toBeDisabled();
  expect(await current(page)).toEqual(saved);

  await page.goto('/p/workspace/reviews?tab=history');
  await expect(page.getByText('新建仓库').first()).toBeVisible();
});
