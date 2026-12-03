import { expect, test } from '@playwright/test';
import { publishLibrary } from './model';

test('两个数据源按主键形成对象，并在暂存后预览两边独有的记录', async ({ page }) => {
  const suffix = 'Keys' + Date.now().toString(36);
  const profile = 'asset-binding';
  const model = await publishLibrary(page, suffix, profile);
  const first = 'keys_' + suffix.toLowerCase(),
    second = 'labels_' + suffix.toLowerCase();
  await page.evaluate(
    async ({ first, second, profile }) => {
      const token = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!)[profile].grants.operator.token;
      const root = `/api/v1/profiles/${profile}/asset-imports/`;
      for (const [assetId, csv] of [
        [first, 'id\nA\nB'],
        [second, 'ref,label\nB,shared\nC,second-only'],
      ]) {
        const form = new FormData();
        form.set('assetId', assetId);
        form.set('file', new File([csv], assetId + '.csv', { type: 'text/csv' }));
        const headers = { Authorization: 'Bearer ' + token };
        const preview = await fetch(root + 'preview', {
          method: 'POST',
          headers,
          body: form,
        });
        if (!preview.ok) throw new Error(await preview.text());
        const { data } = await preview.json();
        const saved = await fetch(root + data.previewId + '/confirm', {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
            'Idempotency-Key': crypto.randomUUID(),
          },
          body: '{}',
        });
        if (!saved.ok) throw new Error(await saved.text());
      }
    },
    { first, second, profile },
  );
  await page.goto(`/p/${profile}/bindings?cs=new&target=` + encodeURIComponent(model.branch));
  await page.getByRole('combobox', { name: '源表', exact: true }).selectOption(first);
  await page.getByRole('combobox', { name: 'id 源字段', exact: true }).selectOption('id');
  await page.getByRole('button', { name: '添加数据源', exact: true }).click();
  const source = page.getByRole('article', { name: '数据源 2' });
  await source.getByLabel('资产', { exact: true }).selectOption(second);
  await source.getByLabel('对齐键（对应对象主键）').selectOption('ref');
  await source.getByRole('row').filter({ hasText: 'name' }).getByRole('combobox').selectOption('label');
  await expect(page.getByRole('combobox', { name: 'name 源字段', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: '完成映射', exact: true }).click();
  await expect(page.getByRole('link', { name: /候选试读/ })).toBeVisible();
  await page.getByRole('tab', { name: '对象预览', exact: true }).click();
  const preview = page.getByRole('table', { name: '对象预览', exact: true });
  await expect(preview.getByRole('row')).toHaveCount(4);
  await expect(preview.getByRole('row').filter({ hasText: 'second-only' })).toContainText('C');
  await expect(preview.getByRole('row').filter({ hasText: 'shared' })).toContainText('B');
  await page.locator('.header-right').getByRole('button', { name: '放弃', exact: true }).click();
  await page.getByRole('button', { name: '放弃改动' }).click();
  await expect(page.locator('.save-button')).toBeDisabled();
});
