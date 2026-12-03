import { expect, test, type Page } from '@playwright/test';
import { publishLibrary } from './model';

type Point = { x: number; y: number };
const layoutPath = '/layouts/typeGraph';
const isLayoutPut = (url: string, method: string) => method === 'PUT' && url.endsWith(layoutPath);

/** 直接读服务端保存的布局，和页面上的坐标互相印证。 */
function savedPositions(page: Page) {
  return page.evaluate(async path => {
    const { token } = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator;
    const reply = await fetch('/api/v1/profiles/workspace' + path, { headers: { Authorization: 'Bearer ' + token } });
    return (await reply.json()).data.positions as Record<string, Point>;
  }, layoutPath);
}

function placeCards(page: Page, positions: Record<string, Point>) {
  return page.evaluate(
    async ({ path, positions }) => {
      const { token } = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator;
      const url = '/api/v1/profiles/workspace' + path;
      const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const { data } = await (await fetch(url, { headers })).json();
      const reply = await fetch(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          viewKind: 'typeGraph',
          layoutVersion: data.layoutVersion,
          positions: { ...data.positions, ...positions },
        }),
      });
      if (!reply.ok) throw new Error('保存测试布局失败 ' + reply.status);
    },
    { path: layoutPath, positions },
  );
}

/** 卡片在画布坐标系里的位置（React Flow 用 transform 摆放卡片）。 */
function cardAt(page: Page, rid: string) {
  return page.locator(`.react-flow__node[data-id="${rid}"]`).evaluate(element => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { x: matrix.m41, y: matrix.m42 };
  });
}

const viewport = (page: Page) =>
  page.locator('.react-flow__viewport').evaluate(element => getComputedStyle(element).transform);

test('整理布局：需要整理时取消不变、确认后保存，可撤销，刷新后保留；排好的图原样保留', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'TidyD' : 'TidyC';
  const model = await publishLibrary(page, suffix);
  const puts: string[] = [];
  page.on('request', request => {
    if (isLayoutPut(request.url(), request.method())) puts.push(request.url());
  });
  const dialogs: string[] = [];
  let accept = false;
  page.on('dialog', dialog => {
    dialogs.push(dialog.message());
    // 每一步按需要接受；默认取消，未预期的确认框不会改动布局。
    void (accept ? dialog.accept() : dialog.dismiss());
  });

  await page.goto('/p/workspace/graph');
  const status = page.locator('[data-layout-status]');
  await expect(status).toHaveAttribute('data-layout-status', 'saved');
  // 两张卡片叠在一起，这张图确实需要整理。
  const stacked = { x: 2400, y: 2400 };
  await placeCards(page, { [model.book]: stacked, [model.branch]: stacked });
  await page.reload();
  await expect(status).toHaveAttribute('data-layout-status', 'saved');
  await expect(page.locator(`.react-flow__node[data-id="${model.book}"]`)).toBeVisible();
  expect(await cardAt(page, model.book)).toEqual(await cardAt(page, model.branch));
  const arrange = page.getByRole('button', { name: '整理布局' });
  const undo = page.getByRole('button', { name: '撤销移动' });
  const redo = page.getByRole('button', { name: '重做移动' });
  await expect(undo).toBeDisabled();
  puts.length = 0;

  // 取消：原图不变，不保存，不记撤销。
  await arrange.click();
  await expect.poll(() => dialogs.length).toBe(1);
  await page.waitForTimeout(600);
  expect(puts).toHaveLength(0);
  await expect(undo).toBeDisabled();
  expect(await cardAt(page, model.book)).toEqual(await cardAt(page, model.branch));

  // 确认，但这次保存失败：错误和重试入口都要看得到。
  await page.route('**/api/v1/profiles/workspace' + layoutPath, route =>
    route.request().method() === 'PUT'
      ? route.fulfill({
          status: 500,
          json: { error: { code: 'LAYOUT_WRITE_FAILED', message: '模拟保存失败' }, requestId: 'req-tidy-1' },
        })
      : route.fallback(),
  );
  accept = true;
  await arrange.click();
  await expect(status).toHaveAttribute('data-layout-status', 'failed');
  const retry = page.getByRole('button', { name: '取最新版本并重试' });
  await expect(retry).toBeVisible();
  await expect(undo).toBeEnabled();
  expect(await cardAt(page, model.book)).not.toEqual(await cardAt(page, model.branch));
  expect(dialogs).toHaveLength(2);

  // 失败未恢复时再点整理：本地坐标已是整理结果，只提示保留，错误和重试仍在。
  accept = false;
  const failedPuts = puts.length;
  await arrange.click();
  await expect(status).toContainText('已保留当前布局');
  await expect(status).toContainText('布局保存失败');
  await expect(retry).toBeVisible();
  expect(dialogs).toHaveLength(2);
  expect(puts).toHaveLength(failedPuts);
  await page.screenshot({ path: testInfo.outputPath('tidy-01-kept-while-failed.png') });

  // 恢复后重试，整理结果写入服务端。
  await page.unroute('**/api/v1/profiles/workspace' + layoutPath);
  await retry.click();
  await expect(status).toHaveAttribute('data-layout-status', 'saved');
  const arranged = await savedPositions(page);
  expect(arranged[model.book]).not.toEqual(arranged[model.branch]);
  await page.screenshot({ path: testInfo.outputPath('tidy-02-arranged.png') });

  // 撤销回到原位置，再重做。
  await undo.click();
  await expect(status).toHaveAttribute('data-layout-status', 'saved');
  await expect.poll(async () => (await savedPositions(page))[model.book]).toEqual(stacked);
  expect(await cardAt(page, model.book)).toEqual(await cardAt(page, model.branch));
  await redo.click();
  await expect(status).toHaveAttribute('data-layout-status', 'saved');
  await expect.poll(async () => (await savedPositions(page))[model.book]).toEqual(arranged[model.book]);

  // 刷新后保留整理结果。
  await page.reload();
  await expect(status).toHaveAttribute('data-layout-status', 'saved');
  expect(await savedPositions(page)).toEqual(arranged);
  await expect(page.locator(`.react-flow__node[data-id="${model.book}"]`)).toBeVisible();
  expect(await cardAt(page, model.book)).not.toEqual(await cardAt(page, model.branch));

  // 已经排好的图：只提示保留，不弹确认、不保存、不记撤销，视角不动。
  await page.waitForTimeout(400);
  const view = await viewport(page);
  puts.length = 0;
  await arrange.click();
  await expect(status).toHaveText('已保留当前布局');
  await page.waitForTimeout(600);
  expect(dialogs).toHaveLength(2);
  expect(puts).toHaveLength(0);
  await expect(undo).toBeDisabled();
  expect(await viewport(page)).toBe(view);
  expect(await savedPositions(page)).toEqual(arranged);
  await page.screenshot({ path: testInfo.outputPath('tidy-03-kept.png') });
});
