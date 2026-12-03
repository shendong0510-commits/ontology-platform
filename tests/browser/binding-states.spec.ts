import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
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
  await page.screenshot({
    path: testInfo.outputPath('states-01-first-build.png'),
  });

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

const python = resolve(
  __dirname,
  '../..',
  process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python',
);

/** 用仓库的 Python 写本机 DuckDB 来源。只有登记的数仓来源在刷新失败后保留上一版可读。 */
function duckdb(file: string, ...statements: string[]) {
  const script =
    'import duckdb, sys\nwith duckdb.connect(sys.argv[1]) as db:\n    for sql in sys.argv[2:]: db.execute(sql)';
  execFileSync(python, ['-c', script, file, ...statements]);
}

/** 以档案操作员身份直接调接口，准备真实的索引状态。 */
async function operator(page: Page, profile: string) {
  await page.goto(`/p/${profile}/home`);
  await page.waitForFunction(
    name => JSON.parse(sessionStorage.getItem('ontology.sessions.v1') ?? '{}')[name]?.grants.operator,
    profile,
  );
  const token: string = await page.evaluate(
    name => JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!)[name].grants.operator.token,
    profile,
  );
  type Options = {
    data?: unknown;
    multipart?: Record<string, string | { name: string; mimeType: string; buffer: Buffer }>;
    key?: boolean;
  };
  const send = (path: string, method = 'GET', { data, multipart, key }: Options = {}) =>
    page.request.fetch(`/api/v1/profiles/${profile}${path}`, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(key ? { 'Idempotency-Key': randomUUID() } : {}) },
      data,
      multipart,
    });
  const call = async (path: string, method = 'GET', options: Options = {}) => {
    const reply = await send(path, method, options);
    const json = await reply.json();
    if (!reply.ok()) throw new Error(path + ' ' + JSON.stringify(json.error ?? json));
    return json.data;
  };
  const upload = async (assetId: string, csv: string) => {
    const file = { name: assetId + '.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) };
    const preview = await call('/asset-imports/preview', 'POST', { multipart: { assetId, file } });
    return call(`/asset-imports/${preview.previewId}/confirm`, 'POST', { data: {}, key: true });
  };
  return { send, call, upload };
}

const common = (kind: string, apiName: string, displayName: string) => ({
  kind,
  rid: `ri.ontology.${kind}.` + randomUUID(),
  apiName,
  displayName,
  description: '',
  aliases: [],
  status: 'experimental',
  owner: 'local-owner',
  protected: false,
  version: 1,
});
const prop = (apiName: string, displayName: string) => ({
  ...common('property', apiName, displayName),
  dataType: { base: 'string', array: false },
  required: true,
  visibility: 'normal',
  sharedPropertyType: null,
  valueType: null,
});
/** 一个对象类型加一条索引到对象库的挂接，列名都是 id、name。 */
const indexedType = (apiName: string, displayName: string, assetId: string, schemaVersion: number) => [
  {
    ...common('objectType', apiName, displayName),
    properties: [prop('id', '编号'), prop('name', '名称')],
    primaryKey: 'id',
    titleProperty: 'name',
    implements: [],
    capabilities: {},
  },
  {
    ...common('binding', 'Bind' + apiName, displayName),
    bindingKind: 'object',
    target: apiName,
    assetId,
    propertyMappings: { id: 'id', name: 'name' },
    primaryKey: { property: 'id', column: 'id' },
    title: { property: 'name', column: 'name' },
    readMode: 'materialized',
    enabled: true,
    expectedSchemaVersion: schemaVersion,
  },
];

test('真实索引失败：挂接详情和对象浏览的说法一致，失败原因刷新后仍在，旧索引可读时照常能看、能筛出', async ({
  page,
}, testInfo) => {
  const profile = 'asset-binding';
  const suffix = (testInfo.project.name === 'desktop' ? 'D' : 'C') + Date.now().toString(36);
  const api = await operator(page, profile);
  const names = {
    first: '首次失败' + suffix,
    upload: '文件刷新失败' + suffix,
    refresh: '数仓刷新失败' + suffix,
    healthy: '正常索引' + suffix,
  };
  const types = {
    first: 'FirstIndex' + suffix,
    upload: 'UploadIndex' + suffix,
    refresh: 'RefreshIndex' + suffix,
    healthy: 'HealthyIndex' + suffix,
  };
  const assets = {
    first: 'first_' + suffix.toLowerCase(),
    upload: 'upload_' + suffix.toLowerCase(),
    healthy: 'healthy_' + suffix.toLowerCase(),
  };
  const directory = mkdtempSync(join(tmpdir(), 'ontology-read-model-'));
  const warehouse = join(directory, 'records.duckdb');

  // 四条挂接都先用不重复的数据发布：三份上传文件，一个登记的 DuckDB 数仓。最后一条始终正常，让“只看可读”真正生效。
  const documents = [];
  for (const kind of ['first', 'upload', 'healthy'] as const) {
    const table = await api.upload(
      assets[kind],
      'id,name\none,' + (kind === 'healthy' ? '正常的记录' : '上次成功的记录'),
    );
    documents.push(...indexedType(types[kind], names[kind], assets[kind], table.schemaVersion));
  }
  duckdb(warehouse, "CREATE TABLE records AS SELECT 'one' AS id, '上次成功的记录' AS name");
  const source = await api.call('/sources', 'POST', { data: { displayName: names.refresh, path: warehouse } });
  const registered = (await api.call('/assets')).items.find(
    (asset: { sourceId?: string }) => asset.sourceId === source.sourceId,
  );
  documents.push(...indexedType(types.refresh, names.refresh, registered.assetId, registered.schemaVersion));
  const base = (await (await api.send('/metadata/resources?pageSize=1')).json()).readContext.ontologyVersion;
  const operations = documents.map(value => ({
    opId: randomUUID(),
    op: 'createResource',
    resourceKind: value.kind,
    rationale: '浏览器用例',
    sourceRefs: [{ sourceId: 'manual', locator: 'UI' }],
    value,
  }));
  const summary = '索引失败' + suffix;
  const cs = await api.call('/changesets', 'POST', {
    data: { summary, base_version: base, operations, observations: [] },
    key: true,
  });
  const check = await api.call(`/changesets/${cs.id}/check`, 'POST', { data: { revision: cs.revision } });
  expect(check.errors).toEqual([]);
  await api.call(`/changesets/${cs.id}/publish`, 'POST', {
    data: {
      revision: check.revision,
      digest: check.digest,
      acknowledgedWarnings: check.warnings.map((rule: { ruleId: string }) => rule.ruleId),
      comment: summary,
    },
    key: true,
  });

  // 除首次失败外先建成索引，再把三处来源改成重复主键，然后各自索引一次。
  await api.call(`/read-models/${types.healthy}/build`, 'POST', { data: {} });
  await api.call(`/read-models/${types.upload}/build`, 'POST', { data: {} });
  const good = await api.call(`/read-models/${types.refresh}/build`, 'POST', { data: {} });
  await page.goto(`/p/${profile}/objects?type=${types.upload}`);
  const discovery = page.getByRole('complementary', { name: '类型发现' });
  const item = (type: string) => discovery.getByRole('listitem').filter({ hasText: type });
  const previousRecord = page.getByText('上次成功的记录', { exact: true }).first();
  await expect(previousRecord).toBeVisible();

  for (const kind of ['first', 'upload'] as const)
    await api.upload(assets[kind], 'id,name\none,尚未发布的更新\none,尚未发布的更新');
  duckdb(warehouse, "UPDATE records SET name='尚未发布的更新'", 'INSERT INTO records SELECT * FROM records');
  const attempts = [
    await api.send(`/read-models/${types.first}/build`, 'POST', { data: {} }),
    await api.send(`/read-models/${types.upload}/refresh`, 'POST', { data: {} }),
    await api.send(`/read-models/${types.refresh}/refresh`, 'POST', { data: {} }),
  ];
  expect(attempts.map(reply => reply.status())).toEqual([409, 409, 409]);
  const models = await Promise.all(
    [types.first, types.upload, types.refresh, types.healthy].map(type => api.call('/read-models/' + type)),
  );
  expect(models.map(model => [model.state, model.readable])).toEqual([
    ['failed', false],
    ['failed', false],
    ['failed', true],
    ['ready', true],
  ]);

  // 文件在对象页打开期间失效。页内刷新必须同时更新结果行和左栏的可读提示。
  const query = page.waitForResponse(reply => reply.url().endsWith(`/objects/${types.upload}/search`));
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  expect((await query).status()).toBe(409);
  await expect(previousRecord).toHaveCount(0);
  await expect(item(types.upload)).toContainText('刷新索引失败');
  await expect(item(types.upload)).toContainText('保留当前选择 · 暂不可读');
  await item(types.healthy).getByRole('link').click();
  await expect(page.getByText('正常的记录', { exact: true }).first()).toBeVisible();
  await expect(item(types.upload)).toHaveCount(0);

  const filter = page.getByRole('combobox', { name: '挂接状态筛选' });
  const rows = page.locator('table tbody tr');
  const header = page.locator('.binding-editor-context');
  const panel = page.getByRole('region', { name: '对象索引' });
  const viewObjects = page.getByRole('link', { name: '查看对象 →' });
  const open = async (state: string, label: string, name: string, next: string) => {
    await page.goto(`/p/${profile}/bindings`);
    await filter.selectOption({ label });
    await expect(page).toHaveURL(new RegExp('state=' + state));
    const row = rows.filter({ hasText: name });
    await expect(row).toContainText(label);
    await row.getByRole('link', { name: next }).click();
    await expect(page).toHaveURL(/panel=checks/);
  };

  // 首次索引失败：没有发布过的版本，不给看对象的入口。
  await open('readModelFailed', '首次索引失败', names.first, '查看首次索引失败原因');
  await expect(header).toContainText('首次索引失败');
  await expect(panel.locator('.bp6-tag')).toHaveText('首次索引失败');
  await expect(panel).toContainText('本次索引失败');
  await expect(panel).toContainText('PRIMARY_KEY_UNIQUE');
  await expect(panel).toContainText('当前没有已发布的对象版本');
  await expect(viewObjects).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('real-01-first-build.png') });

  // 上传文件刷新失败：文件已被替换，上一版不再可读，同样不给看对象的入口。
  await open('readModelRefreshFailed', '刷新索引失败', names.upload, '查看刷新索引失败原因');
  await expect(header).toContainText('刷新索引失败');
  await expect(panel).toContainText('本次刷新失败');
  await expect(panel).toContainText('上次成功版本');
  await expect(panel).not.toContainText('对象页仍可查询');
  await expect(panel.getByRole('button', { name: '再试一次' })).toBeVisible();
  await expect(viewObjects).toHaveCount(0);

  // 数仓刷新失败但旧索引可读：页首不写“有效”，失败原因来自服务端状态，刷新页面后仍在。
  await open('readModelRefreshFailed', '刷新索引失败', names.refresh, '查看刷新索引失败原因');
  for (const reload of [false, true]) {
    if (reload) await page.reload();
    await expect(header).toContainText('刷新索引失败');
    await expect(header).not.toContainText('有效');
    await expect(panel.locator('.bp6-tag')).toHaveText('刷新索引失败');
    await expect(panel).toContainText('本次刷新失败');
    await expect(panel).toContainText('PRIMARY_KEY_UNIQUE');
    await expect(panel).toContainText('对象页仍可查询上次成功发布的数据');
    await expect(panel).toContainText('上次成功版本 ' + good.version.slice(0, 12));
    await expect(panel.getByRole('button', { name: '重新索引' })).toBeVisible();
    await expect(viewObjects).toBeVisible();
  }
  await page.screenshot({ path: testInfo.outputPath('real-02-refresh-readable.png') });

  // 再索引一次仍失败，回到清单后照样能筛出来。
  await panel.getByRole('button', { name: '重新索引' }).click();
  await expect(panel.getByRole('button', { name: '重新索引' })).toBeEnabled();
  await expect(panel).toContainText('PRIMARY_KEY_UNIQUE');
  await expect(header).toContainText('刷新索引失败');
  await page.goto(`/p/${profile}/bindings?state=readModelRefreshFailed`);
  await expect(rows.filter({ hasText: names.refresh })).toContainText('刷新索引失败');

  // 旧索引照常可读：对象页里是上次成功的记录，不是来源里尚未发布的更新。
  await rows.filter({ hasText: names.refresh }).getByRole('link', { name: '查看刷新索引失败原因' }).click();
  await viewObjects.click();
  await expect(page).toHaveURL(new RegExp('/objects\\?.*type=' + types.refresh));
  await expect(page.getByText('上次成功的记录').first()).toBeVisible();
  await expect(page.getByText('尚未发布的更新')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('real-03-previous-objects.png') });

  // 对象浏览左栏：标签沿用索引诊断，“只看可读”看服务端的 readable。等记录读出来再看，切到别的类型后仍筛得出。
  const expectReadableFailure = async () => {
    await expect(item(types.refresh)).toContainText('刷新索引失败');
    await expect(item(types.refresh)).toContainText('上次发布版本可读');
    await expect(item(types.refresh)).not.toContainText('有效');
  };
  const expectFiltered = async () => {
    await expect(item(types.healthy)).toContainText('有效');
    await expect(item(types.healthy).locator('.discovery-type-note')).toHaveCount(0);
    await expect(item(types.first)).toHaveCount(0);
    await expect(item(types.upload)).toHaveCount(0);
  };
  await expect(discovery.getByRole('checkbox', { name: '只看可读' })).toBeChecked();
  await expectReadableFailure();
  await expectFiltered();
  await item(types.healthy).getByRole('link').click();
  await expect(page).toHaveURL(new RegExp('type=' + types.healthy));
  await expect(page.getByText('正常的记录').first()).toBeVisible();
  await expectReadableFailure();
  await expectFiltered();
  await page.screenshot({ path: testInfo.outputPath('real-04-discovery-readable.png') });

  // 关掉筛选能看到两种不可读的失败；再打开，它们从非选中项中隐藏。
  await discovery.getByText('只看可读', { exact: true }).click();
  await expect(item(types.first)).toContainText('首次索引失败');
  await expect(item(types.first)).toContainText('暂不可读');
  await expect(item(types.upload)).toContainText('刷新索引失败');
  await expect(item(types.upload)).toContainText('暂不可读');
  await expectReadableFailure();
  await page.screenshot({ path: testInfo.outputPath('real-05-discovery-all.png') });
  await discovery.getByText('只看可读', { exact: true }).click();
  await expectReadableFailure();
  await expectFiltered();
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 服务仍占用数仓文件时留在系统临时目录，不影响结果。
  }
});
