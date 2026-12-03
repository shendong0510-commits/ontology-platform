import { expect, test } from '@playwright/test';

test('空工作区免码进入，可以切换角色和导入自己的 YAML', async ({ page }, testInfo) => {
  let sessionsOpened = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/local/session') sessionsOpened++;
  });
  await page.goto('/');
  await expect(page).toHaveURL(/\/p\/workspace\/home$/);
  const nav = page.getByRole('navigation', { name: '平台导航' });
  await expect(nav.getByRole('link')).toHaveCount(18);
  expect(sessionsOpened).toBe(1);
  await page.screenshot({ path: testInfo.outputPath('workspace.png') });
  const identity = page.locator('.identity-button');
  const choose = async (name: string) => { await identity.click(); await page.getByRole('option', { name }).click(); };
  await expect(identity).toContainText('操作者');
  await choose('审阅者');
  await page.reload();
  await expect(identity).toContainText('审阅者');
  await choose('操作者');
  for (const label of ['类型图', '链接类型', '资产与来源', '挂接', '索引与导出', '对象浏览', '行动请求', '改动与历史', 'Ontology Agent', '接入 Agent']) {
    await nav.getByRole('link', { name: new RegExp('^' + label) }).first().click();
    await expect(page.locator('main h1').first()).toBeVisible();
  }
  await nav.getByRole('link', { name: /^对象类型/ }).click();
  const exported = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/exports'));
  await page.getByRole('button', { name: '导出 YAML', exact: true }).click();
  const { data } = await (await exported).json();
  await page.getByRole('button', { name: /^返回/ }).click();
  await page.getByRole('button', { name: '导入 YAML', exact: true }).click();
  await expect(page.getByRole('tab', { name: '选择文件' })).toBeVisible();
  await expect(page.getByRole('tab', { name: '内置本体包' })).toHaveCount(0);
  await page.locator('#yaml-file').setInputFiles({ name: 'workspace.yaml', mimeType: 'text/yaml', buffer: Buffer.from(data.yaml) });
  await page.getByRole('button', { name: '预览差异' }).click();
  await expect(page.getByText('没有变化', { exact: true }).first()).toBeVisible();
  page.on('dialog', dialog => dialog.accept());
  await nav.getByRole('link', { name: '概览' }).click();
  await identity.click();
  await page.getByRole('menuitem', { name: '退出' }).click();
  await page.getByRole('button', { name: '进入工作区' }).click();
  await expect(identity).toContainText('操作者');
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
});
