import { expect, test } from '@playwright/test';
import { publishLibrary } from './model';

test('关系弧线绕过第三张卡片，点击区域沿用同一条路径', async ({ page }, testInfo) => {
  const model = await publishLibrary(page, testInfo.project.name === 'desktop' ? 'CurveD' : 'CurveC');
  await page.evaluate(async ({ branch, book, shelf }) => {
    const { token } = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator;
    const url = '/api/v1/profiles/workspace/layouts/typeGraph';
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const { data } = await (await fetch(url, { headers })).json();
    const positions = {
      ...data.positions,
      [branch]: { x: 0, y: 0 },
      [book]: { x: 560, y: 208 },
      [shelf]: { x: 232, y: 64 },
    };
    const saved = await fetch(url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ viewKind: 'typeGraph', layoutVersion: data.layoutVersion, positions }),
    });
    if (!saved.ok) throw new Error('保存测试布局失败 ' + saved.status);
  }, model);

  await page.goto('/p/workspace/graph');
  const path = page.locator(`path.react-flow__edge-path[id="${model.link}"]`);
  await expect(path).toHaveAttribute('d', /Q/);
  const layer = page.locator(`.react-flow__edge[data-id="${model.link}"]`);
  await expect(layer.locator('.react-flow__edge-interaction')).toHaveAttribute('d', (await path.getAttribute('d'))!);

  const crossesShelf = await path.evaluate(el => {
    const curve = el as SVGPathElement;
    const length = curve.getTotalLength();
    for (let step = 0; step <= length; step++) {
      const { x, y } = curve.getPointAtLength(step);
      if (x > 232 && x < 416 && y > 64 && y < 152) return true;
    }
    return false;
  });
  expect(crossesShelf).toBe(false);
});
