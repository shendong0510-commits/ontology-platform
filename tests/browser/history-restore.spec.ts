import { expect, test } from '@playwright/test';
import { committed, libraryNames, publishLibrary } from './model';

const opacity = (element: Element) => Number(getComputedStyle(element).opacity);

test('历史提交行尾滑出查看差异，从提交进入可勾选的资源版本并预览字段差异', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'R' : 'S';
  const names = libraryNames(suffix);
  const model = await publishLibrary(page, suffix);
  const [, latest] = model.versions;
  await page.goto('/p/workspace/reviews?tab=history');
  const commits = page.getByRole('table', { name: '历史提交' });
  await expect(commits).toBeVisible();
  // 提交视图没有复选框，也不再显示勾选说明；改为明确的入口。
  await expect(commits.getByRole('checkbox')).toHaveCount(0);
  await expect(page.getByText('勾选要恢复的资源版本')).toHaveCount(0);
  const choose = page.getByRole('button', { name: '选择资源版本恢复' });
  await expect(choose).toBeVisible();

  // 行尾操作：平时收起，鼠标移入时从右侧滑出，整行文字不移动。
  const row = commits.locator('tbody tr').filter({ has: page.getByText(`本体 v${latest}`, { exact: true }) });
  const action = row.getByRole('link', { name: `查看差异：本体 v${latest}`, exact: true });
  const summary = row.locator('td').nth(1);
  const resting = await summary.boundingBox();
  await page.mouse.move(0, 0);
  await expect.poll(() => action.evaluate(opacity)).toBe(0);
  await row.hover();
  await expect.poll(() => action.evaluate(opacity)).toBe(1);
  expect(await summary.boundingBox()).toEqual(resting);
  await page.screenshot({ path: testInfo.outputPath('history-row-hover.png') });

  // 键盘：从入口按钮 Tab 到第一行（最新提交）的操作，聚焦即显示，Enter 打开差异。
  await page.mouse.move(0, 0);
  await choose.focus();
  await page.keyboard.press('Tab');
  await expect(action).toBeFocused();
  await expect.poll(() => action.evaluate(opacity)).toBe(1);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/[?&]id=/);
  await page.goBack();

  // 从提交进入资源版本：说明放在能勾选的表上方，编号分清“修订”和“本体 v”。
  await choose.click();
  await expect(page).toHaveURL(/mode=resources/);
  const hint = page.locator('#history-pick-hint');
  await expect(hint).toBeFocused();
  await expect(hint).toContainText('勾选要恢复的资源版本');
  const revisions = page.getByRole('table', { name: '资源版本' });
  await page.getByRole('searchbox', { name: '筛选资源名称或 API 名' }).fill(names.book);
  const resourceRows = (name: string) =>
    revisions.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });
  const bookRows = resourceRows(names.book);
  await expect(bookRows).toHaveCount(2);
  const second = bookRows.filter({ hasText: '修订 2' }),
    first = bookRows.filter({ hasText: '修订 1' });
  await expect(second).toContainText(`本体 v${latest}`);
  // 同一资源只保留一个修订。
  await second.getByRole('checkbox').check({ force: true });
  await first.getByRole('checkbox').check({ force: true });
  await expect(second.getByRole('checkbox')).not.toBeChecked();
  await expect(hint).toContainText('已选 1 个资源');
  await page.getByRole('searchbox', { name: '筛选资源名称或 API 名' }).fill(names.branch);
  await resourceRows(names.branch).getByRole('checkbox').check({ force: true });
  await expect(hint).toContainText('已选 2 个资源');

  // 预览只读：显示真实字段差异，不新建改动单。
  const before = await committed(page);
  await page.getByRole('button', { name: '预览恢复（2）' }).click();
  const preview = page.locator('.restore-preview');
  await expect(preview.locator('.restore-picks li')).toHaveCount(2);
  await expect(preview.locator('.restore-picks')).toContainText('修订 1');
  await expect(preview.locator('.restore-picks')).toContainText(`保存于本体 v${model.versions[0]}`);
  const bookDiff = preview.locator('.restore-resource', { hasText: names.book });
  await expect(bookDiff).toContainText('当前定义 → 修订 1');
  await expect(bookDiff.getByRole('table')).toContainText('ISBN');
  await page.screenshot({ path: testInfo.outputPath('history-restore-preview.png'), fullPage: true });
  expect(await committed(page)).toEqual(before);
  await expect(page.locator('.save-button')).toBeDisabled();

  // 确认后才生成未保存的改动；用例结束前放弃，保持档案干净。
  await preview.getByRole('button', { name: '恢复为未保存的改动' }).click();
  await expect(page.locator('.save-button')).toHaveText(/保存\s*1/);
  expect((await committed(page)).openChangesets).toBe(before.openChangesets + 1);
  await page.keyboard.press('Escape');
  await page.locator('.header-right').getByRole('button', { name: '放弃', exact: true }).click();
  await page.getByRole('button', { name: '放弃改动' }).click();
  await expect(page.locator('.save-button')).toBeDisabled();
});

test('触屏上提交行尾操作一直显示', async ({ browser, baseURL }, testInfo) => {
  const context = await browser.newContext({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 1024, height: 768 },
  });
  const page = await context.newPage();
  await publishLibrary(page, testInfo.project.name === 'desktop' ? 'T' : 'U');
  await page.goto('/p/workspace/reviews?tab=history');
  const action = page
    .getByRole('table', { name: '历史提交' })
    .getByRole('link', { name: /^查看差异：本体 v/ })
    .first();
  await expect(action).toBeVisible();
  await expect.poll(() => action.evaluate(opacity)).toBe(1);
  await context.close();
});

test('撤销整次提交先预览，再生成改动单并保存为新版本', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'V' : 'W';
  const model = await publishLibrary(page, suffix);
  const version = model.versions[1];
  await page.goto('/p/workspace/reviews?tab=history');
  const table = page.getByRole('table', { name: '历史提交' });
  const row = table.getByRole('row').filter({ has: page.getByText(`本体 v${version}`, { exact: true }) });
  const before = await committed(page);
  await row.hover();
  await row.getByRole('button', { name: `撤销这次提交：本体 v${version}` }).click();
  const preview = page.locator('.restore-preview');
  await expect(preview.getByRole('heading', { name: `预览撤销本体 v${version} 的提交` })).toBeVisible();
  await expect(preview).toContainText('ISBN');
  expect(await committed(page)).toEqual(before);
  await preview.getByRole('button', { name: '生成为未保存的改动' }).click();
  const dialog = page.locator('.save-dialog');
  await expect(dialog).toBeVisible();
  expect((await committed(page)).version).toBe(version);
  const acknowledge = dialog.getByRole('checkbox');
  if (await acknowledge.count()) await acknowledge.check({ force: true });
  await dialog.locator('#save-comment').fill('撤销图书的这次修改' + suffix);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect((await committed(page)).version).toBe(version + 1);
  await page.goto('/p/workspace/reviews?tab=history');
  await expect(table.getByText(`本体 v${version + 1}`, { exact: true })).toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: `撤销这次提交：本体 v${version}` }).click();
  await expect(preview).toContainText('这次提交的改动已经撤销');
  await expect(preview.getByRole('button', { name: '生成为未保存的改动' })).toBeDisabled();
});
