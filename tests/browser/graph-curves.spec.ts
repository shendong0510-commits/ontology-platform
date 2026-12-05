import { expect, test, type Locator, type Page } from '@playwright/test';
import { suggestGraphLayout } from '../../web/src/areas/graph/graphArrangement';
import { arrange, definitionGraph } from '../../web/src/areas/graph/graphModel';
import { publishLibrary } from './model';

test('按实际走线选择较清晰的排列，平移画布位置不影响选择', () => {
  const node = (name: string) => ({
    kind: 'objectType',
    rid: name,
    apiName: name,
    displayName: name,
    description: '',
    aliases: [],
    status: 'active',
    owner: 'test',
    protected: false,
    version: 1,
  });
  const nodes = ['A', 'B', 'C', 'D'].map(node);
  const links = [
    ['A', 'C'],
    ['B', 'D'],
  ].map(([source, target]) => ({
    ...node(source + target),
    kind: 'linkType',
    source,
    target,
  }));
  const graph = definitionGraph([...nodes, ...links]);
  const clear = {
    A: { x: 0, y: 0 },
    B: { x: 0, y: 192 },
    C: { x: 384, y: 0 },
    D: { x: 384, y: 192 },
  };
  const tangled = { ...clear, C: clear.D, D: clear.C };
  expect(suggestGraphLayout(graph, clear, tangled)).toBe(clear);
  expect(suggestGraphLayout(graph, tangled, clear)).toBe(clear);
  expect(suggestGraphLayout(graph, { ...clear, B: clear.A }, clear)).toBe(clear);
  const translated = Object.fromEntries(Object.entries(clear).map(([id, p]) => [id, { x: p.x - 504, y: p.y + 144 }]));
  expect(suggestGraphLayout(graph, translated, clear)).toBe(translated);
  const shelf = arrange(definitionGraph(Array.from({ length: 18 }, (_, i) => node(String(i)))));
  expect(new Set(Object.values(shelf).map(p => p.x)).size).toBe(5);
});

function renderedPorts(path: Locator, source: string, target: string) {
  return path.evaluate(
    (el, ids) => {
      const curve = el as SVGPathElement;
      return ids.map((rid, index) => {
        const tip = curve.getPointAtLength(index ? curve.getTotalLength() : 0).matrixTransform(curve.getScreenCTM()!);
        const handles = document.querySelectorAll<HTMLElement>(
          `.react-flow__node[data-id="${rid}"] .react-flow__handle`,
        );
        return [...handles]
          .map(handle => {
            const rect = handle.getBoundingClientRect();
            return {
              port: handle.dataset.handleid,
              error: Math.hypot(tip.x - rect.x - rect.width / 2, tip.y - rect.y - rect.height / 2),
            };
          })
          .sort((a, b) => a.error - b.error)[0];
      });
    },
    [source, target],
  );
}

function editLayout(
  page: Page,
  profile: string,
  patch: {
    positions?: Record<string, { x: number; y: number }>;
    edgePorts?: Record<string, { source: string; target: string }>;
    changeSetId?: string | null;
  },
) {
  return page.evaluate(
    async ({ profile, patch }) => {
      const { token } = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!)[profile].grants.operator;
      const url = `/api/v1/profiles/${profile}/layouts/typeGraph`;
      const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const { data } = await (await fetch(url, { headers })).json();
      const reply = await fetch(url, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          viewKind: 'typeGraph',
          layoutVersion: data.layoutVersion,
          ...patch,
          positions: { ...data.positions, ...patch.positions },
        }),
      });
      if (!reply.ok) throw new Error('保存测试布局失败 ' + reply.status);
    },
    { profile, patch },
  );
}

test('关系弧线绕过第三张卡片，点击区域沿用同一条路径', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'CurveD' : 'CurveC';
  const model = await publishLibrary(page, suffix);
  await editLayout(page, 'workspace', {
    positions: {
      [model.branch]: { x: 0, y: 0 },
      [model.book]: { x: 560, y: 208 },
      [model.shelf]: { x: 232, y: 64 },
    },
  });

  await page.goto('/p/workspace/graph');
  const path = page.locator(`path.react-flow__edge-path[id="${model.link}"]`);
  await expect(path).toHaveAttribute('d', /Q/);
  const layer = page.locator(`.react-flow__edge[data-id="${model.link}"]`);
  await expect(layer.locator('.react-flow__edge-interaction')).toHaveAttribute('d', (await path.getAttribute('d'))!);
  for (const end of await renderedPorts(path, model.branch, model.book)) expect(end.error).toBeLessThan(1);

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

  await editLayout(page, 'workspace', { positions: { [model.book]: { x: 296, y: 0 } } });
  await page.goto('/p/workspace/graph?group=Collection' + suffix);
  await expect(path).toHaveAttribute('d', 'M 184,44 L 296,44');
  const label = page.locator(`.relation-label[data-edge="${model.link}"]`);
  const coversBadge = await label.evaluate(el => {
    const box = el.getBoundingClientRect();
    return [...document.querySelectorAll(`.relation-cardinality[data-edge="${el.getAttribute('data-edge')}"]`)].some(
      mark => {
        const badge = mark.getBoundingClientRect();
        return box.left < badge.right && box.right > badge.left && box.top < badge.bottom && box.bottom > badge.top;
      },
    );
  });
  expect(coversBadge).toBe(false);

  await editLayout(page, 'workspace', {
    positions: { [model.book]: { x: 336, y: 176 } },
    edgePorts: { [model.link]: { source: 'r', target: 't' } },
  });
  await page.reload();
  await expect(path).toHaveAttribute('d', /^[^Q]+Q[^Q]+$/);
});

test('图上拖线记住指定端口，同端口的平行关系各有路径', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name === 'desktop' ? 'PortsD' : 'PortsC';
  const profile = 'ports-' + testInfo.project.name;
  const model = await publishLibrary(page, suffix, profile);
  await editLayout(page, profile, {
    positions: {
      [model.branch]: { x: 0, y: 0 },
      [model.book]: { x: 480, y: 64 },
      [model.shelf]: { x: 0, y: 240 },
    },
  });
  await page.goto(`/p/${profile}/graph?group=Collection${suffix}`);
  const handle = (rid: string) => page.locator(`.react-flow__node[data-id="${rid}"] [data-handleid="b"]`);
  const oldEdge = page.locator(`path.react-flow__edge-path[id="${model.link}"]`);
  await expect(oldEdge).toHaveAttribute('d', /^M /);
  await page.getByRole('button', { name: '适配画布' }).click();
  await handle(model.branch).hover();
  await handle(model.branch).dragTo(handle(model.book), { steps: 12 });
  const wizard = page.locator('.resource-wizard');
  await expect(wizard.locator('#source')).toHaveValue('Branch' + suffix);
  await expect(wizard.locator('#target')).toHaveValue('Book' + suffix);
  await wizard.locator('[data-field="displayName"]').fill('分馆借阅');
  await wizard.locator('[data-field="apiName"]').fill('BranchLoans' + suffix);
  const next = wizard.getByRole('button', { name: '下一步', exact: true });
  await next.click();
  await next.click();
  await wizard.locator('#sourceToTargetdisplayName').fill('借出图书');
  await wizard.locator('#sourceToTargetapiName').fill('loanedBooks');
  await wizard.locator('#targetToSourcedisplayName').fill('借出分馆');
  await wizard.locator('#targetToSourceapiName').fill('lenderBranch');
  await next.click();
  const otherMove = { x: 720, y: 320 };
  await editLayout(page, profile, { positions: { [model.shelf]: otherMove } });
  const save = page.waitForResponse(
    reply =>
      reply.ok() &&
      reply.url().endsWith('/layouts/typeGraph') &&
      reply.request().method() === 'PUT' &&
      !!reply.request().postDataJSON()?.edgePorts,
  );
  await wizard.getByRole('button', { name: '完成', exact: true }).click();
  await page.getByRole('button', { name: '取最新版本并重试' }).click();
  const saved = await save;
  expect(saved.ok()).toBe(true);
  await expect(wizard).toBeHidden();
  const rid = new URL(page.url()).searchParams.get('edgeRid')!;
  const { data } = await saved.json();
  expect(data.edgePorts[rid]).toEqual({ source: 'b', target: 'b' });
  expect(data.edgePorts[model.link]).toBeUndefined();
  expect(data.positions[model.shelf]).toEqual(otherMove);
  await page.reload();
  const created = page.locator(`path.react-flow__edge-path[id="${rid}"]`);
  await expect
    .poll(async () => (await renderedPorts(created, model.branch, model.book)).map(end => end.port))
    .toEqual(['b', 'b']);

  await editLayout(page, profile, {
    edgePorts: { [model.link]: { source: 'b', target: 'b' } },
    changeSetId: new URL(page.url()).searchParams.get('cs'),
  });
  await page.reload();
  for (const path of [created, oldEdge]) {
    await expect
      .poll(async () => (await renderedPorts(path, model.branch, model.book)).map(end => end.port))
      .toEqual(['b', 'b']);
    // Lines sharing a port fan out along that side, at most three lanes from its handle.
    for (const end of await renderedPorts(path, model.branch, model.book)) expect(end.error).toBeLessThanOrEqual(37);
  }
  const separated = await created.evaluate((el, otherRid) => {
    const a = el as SVGPathElement;
    const b = document.getElementById(otherRid) as unknown as SVGPathElement;
    const length = a.getTotalLength(),
      otherLength = b.getTotalLength();
    const other = Array.from({ length: Math.ceil(otherLength / 2) + 1 }, (_, i) =>
      b.getPointAtLength(Math.min(i * 2, otherLength)),
    );
    return Array.from({ length: 21 }, (_, i) => a.getPointAtLength((length * i) / 20)).filter(p =>
      other.every(q => Math.hypot(p.x - q.x, p.y - q.y) > 4),
    ).length;
  }, model.link);
  expect(separated).toBeGreaterThan(5);
});
