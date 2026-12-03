import { expect, test } from '@playwright/test';
import { libraryNames, publishLibrary } from './model';

test('挂接页区分首次索引失败和刷新索引失败，筛选、状态和下一步说法一致', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'StateD' : 'StateC';
  const model = await publishLibrary(page, suffix);
  const names = libraryNames(suffix);
  // 临时档案里造不出真实的索引失败，这里只改诊断结果中这两个类型的状态，其余字段沿用真实后端。
  await page.route('**/api/v1/profiles/workspace/diagnostics', async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const row of json.data.types) {
      if (row.rid === model.book) row.state = 'readModelFailed';
      if (row.rid === model.branch) row.state = 'readModelRefreshFailed';
    }
    await route.fulfill({ response, json });
  });
  await page.goto('/p/workspace/bindings');
  const filter = page.getByRole('combobox', { name: '挂接状态筛选' });
  await expect(filter.locator('option', { hasText: '首次索引失败' })).toHaveCount(1);
  const options = await filter.locator('option').allTextContents();
  expect(options).toContain('首次索引失败');
  expect(options).toContain('刷新索引失败');
  expect(options).not.toContain('索引失败');

  const rows = page.locator('table tbody tr');
  await filter.selectOption({ label: '首次索引失败' });
  await expect(page).toHaveURL(/state=readModelFailed/);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(names.book);
  await expect(rows.first()).toContainText('首次索引失败');
  const firstNext = rows.first().getByRole('link', { name: '查看首次索引失败原因' });
  await expect(firstNext).toHaveAttribute('href', /panel=checks/);
  await page.screenshot({ path: testInfo.outputPath('states-01-first-build.png') });

  await filter.selectOption({ label: '刷新索引失败' });
  await expect(page).toHaveURL(/state=readModelRefreshFailed/);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(names.branch);
  await expect(rows.first()).toContainText('刷新索引失败');
  await expect(rows.first().getByRole('link', { name: '查看刷新索引失败原因' })).toHaveAttribute(
    'href',
    /panel=checks/,
  );
  await page.screenshot({ path: testInfo.outputPath('states-02-refresh.png') });
});
