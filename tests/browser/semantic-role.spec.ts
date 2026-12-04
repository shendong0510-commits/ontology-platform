import { expect, test, type Page, type TestInfo } from '@playwright/test';

/** 属性语义角色：选择、回显、清除，以及发布校验报的问题定位回属性行。名字用签收单，与业务仓库无关。 */

interface Prop {
  rid: string;
  apiName: string;
  displayName: string;
  dataType: { base: string; array: boolean };
  semanticRole?: string;
  derived?: unknown;
  [key: string]: unknown;
}
interface ObjectType {
  rid: string;
  apiName: string;
  displayName: string;
  properties: Prop[];
  [key: string]: unknown;
}

const rid = (kind: string) => `ri.ontology.${kind}.${crypto.randomUUID()}`;
const common = (kind: string, apiName: string, displayName: string) => ({
  kind,
  rid: rid(kind),
  apiName,
  displayName,
  description: '',
  aliases: [],
  status: 'experimental',
  owner: 'local-owner',
  protected: false,
  version: 1,
});
const prop = (apiName: string, displayName: string, base: string, required = false): Prop => ({
  ...common('property', apiName, displayName),
  dataType: { base, array: false },
  required,
  visibility: 'normal',
  sharedPropertyType: null,
  valueType: null,
});
/** 默认四个属性：编号、名称、签收时间、收到时间，都没有语义角色。 */
const receipt = (apiName: string, displayName: string): ObjectType => ({
  ...common('objectType', apiName, displayName),
  properties: [
    prop('id', '编号', 'string', true),
    prop('name', '名称', 'string', true),
    prop('signedAt', '签收时间', 'timestamp'),
    prop('receivedAt', '收到时间', 'timestamp'),
  ],
  primaryKey: 'id',
  titleProperty: 'name',
  implements: [],
  capabilities: {},
});
const suffixOf = (testInfo: TestInfo) => (testInfo.project.name === 'desktop' ? 'D' : 'C');
const byApi = (type: ObjectType, apiName: string) => type.properties.find(item => item.apiName === apiName)!;

/** 以操作者身份调用本档案的 REST 接口。 */
async function call<T>(page: Page, path: string, method = 'GET', body?: unknown, key = false): Promise<T> {
  return page.evaluate(
    async ({ path, method, body, key }) => {
      const token = JSON.parse(sessionStorage.getItem('ontology.sessions.v1')!).workspace.grants.operator.token;
      const reply = await fetch('/api/v1/profiles/workspace' + path, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(key ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await reply.json();
      if (!reply.ok) throw new Error(path + ' ' + JSON.stringify(json.error ?? json));
      return json;
    },
    { path, method, body, key },
  );
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.waitForURL('**/p/workspace/home');
  await page.waitForFunction(() => JSON.parse(sessionStorage.getItem('ontology.sessions.v1') ?? '{}').workspace?.grants.operator);
}

const operation = (value: ObjectType, current?: number) => ({
  opId: crypto.randomUUID(),
  op: current ? 'replaceResource' : 'createResource',
  resourceKind: 'objectType',
  rationale: '浏览器用例',
  sourceRefs: [{ sourceId: 'manual', locator: 'UI' }],
  ...(current ? { targetRid: value.rid, expectedResourceVersion: current } : {}),
  value,
});

/** 经 REST 建一份改动单；`publish` 为真时校验通过后直接发布。 */
async function changeSet(page: Page, summary: string, operations: unknown[], publish: boolean) {
  const version = (await call<{ readContext: { ontologyVersion: number } }>(page, '/metadata/resources?pageSize=1'))
    .readContext.ontologyVersion;
  const body = { summary, base_version: version, operations, observations: [] };
  const cs = (await call<{ data: { id: string; revision: number } }>(page, '/changesets', 'POST', body, true)).data;
  if (!publish) return cs.id;
  type Check = { revision: number; digest: string; valid: boolean; errors: unknown; warnings: { ruleId: string }[] };
  const check = (await call<{ data: Check }>(page, `/changesets/${cs.id}/check`, 'POST', { revision: cs.revision }))
    .data;
  if (!check.valid) throw new Error('check ' + JSON.stringify(check.errors));
  const confirm = {
    revision: check.revision,
    digest: check.digest,
    acknowledgedWarnings: check.warnings.map(rule => rule.ruleId),
    comment: summary,
  };
  await call(page, `/changesets/${cs.id}/publish`, 'POST', confirm, true);
  return cs.id;
}

/** 已生效的定义，直接读接口，不经过页面。 */
const published = async (page: Page, type: ObjectType) =>
  (await call<{ data: ObjectType }>(page, '/metadata/resources/' + encodeURIComponent(type.rid))).data;

const row = (page: Page, n: number) => page.locator('.property-line').nth(n - 1);
const roleOf = (page: Page, n: number) => row(page, n).getByLabel('语义角色');
const openMore = async (page: Page, n: number) => {
  const toggle = page.getByRole('button', { name: `第 ${n} 行的更多设置` });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(roleOf(page, n)).toBeVisible();
};
const editProperties = async (page: Page, type: ObjectType, cs?: string) => {
  await page.goto(`/p/workspace/catalog?rid=${type.rid}&edit=1&step=1${cs ? '&cs=' + cs : ''}`);
  await expect(page.locator('.property-rows')).toBeVisible();
};
/** 编辑器从“属性”一步走到最后，放进未保存的改动。 */
const stage = async (page: Page) => {
  const footer = page.locator('.wizard-footer');
  await footer.getByRole('button', { name: '下一步' }).click();
  await footer.getByRole('button', { name: '完成' }).click();
  await expect(page.locator('.resource-wizard')).toHaveCount(0);
};
const openSave = async (page: Page) => {
  const dialog = page.locator('.save-dialog');
  await page.locator('.save-button').click();
  await expect(dialog.locator('.save-panel')).toHaveAttribute('aria-busy', 'false');
  return dialog;
};
/** 截图前等弹窗动画结束，并把要看的控件放到视野中间。截图只作留档，不参与断言。 */
const shoot = async (page: Page, testInfo: TestInfo, name: string, focus?: ReturnType<Page['locator']>) => {
  await expect(page.locator('[class*="overlay-appear-active"], [class*="overlay-enter-active"]')).toHaveCount(0);
  await focus?.evaluate(element => element.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: testInfo.outputPath(name) });
};
const save = async (page: Page, comment: string) => {
  const dialog = await openSave(page);
  const accept = dialog.getByRole('checkbox');
  if (await accept.count()) await accept.check({ force: true });
  await dialog.locator('#save-comment').fill(comment);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);
};

test('旧类型选“同步时间”后发布，刷新和改其他字段都保留，清除后发布时省略该字段', async ({ page }, testInfo) => {
  const suffix = suffixOf(testInfo);
  await signIn(page);
  const type = receipt('RoleReceipt' + suffix, '签收单' + suffix);
  await changeSet(page, '建立签收单' + suffix, [operation(type)], true);
  const received = byApi(type, 'receivedAt');

  await editProperties(page, type);
  await openMore(page, 4);
  const role = roleOf(page, 4);
  await expect(role).toHaveValue('');
  await role.selectOption('knowledgeTime');
  await expect(row(page, 4)).toContainText('记录 11:28 才同步过来，按历史时点查询时以 11:28 判断能否看到');
  // 已被占用、类型不符的角色不能选，括注说明原因。
  await openMore(page, 3);
  await expect(roleOf(page, 3).locator('option[value="knowledgeTime"]')).toBeDisabled();
  await expect(roleOf(page, 3).locator('option[value="knowledgeTime"]')).toHaveText('同步时间（已由 收到时间 使用）');
  await expect(roleOf(page, 3).locator('option[value="occurredAt"]')).toBeEnabled();
  await openMore(page, 2);
  await expect(roleOf(page, 2).locator('option[value="occurredAt"]')).toHaveText('发生时间（需要 timestamp）');
  await expect(roleOf(page, 2).locator('option[value="occurredAt"]')).toBeDisabled();
  await expect(roleOf(page, 2).locator('option[value="sourceRecordId"]')).toBeEnabled();
  await shoot(page, testInfo, '01-select-knowledge-time.png', roleOf(page, 3));
  await stage(page);
  await save(page, '指定同步时间' + suffix);
  let saved = await published(page, type);
  expect(byApi(saved, 'receivedAt').semanticRole).toBe('knowledgeTime');
  for (const apiName of ['id', 'name', 'signedAt']) expect(byApi(saved, apiName)).not.toHaveProperty('semanticRole');

  // 刷新后回显；收起再展开“更多”、改别的属性名都不丢。
  await page.reload();
  await editProperties(page, type);
  await openMore(page, 4);
  await expect(roleOf(page, 4)).toHaveValue('knowledgeTime');
  await page.getByRole('button', { name: '第 4 行的更多设置' }).click();
  await expect(roleOf(page, 4)).toHaveCount(0);
  await page.getByLabel('属性3名称').fill('签收时刻');
  await openMore(page, 4);
  await expect(roleOf(page, 4)).toHaveValue('knowledgeTime');
  await stage(page);
  // 重新打开草稿仍是原值。
  await editProperties(page, type);
  await expect(page.getByLabel('属性3名称')).toHaveValue('签收时刻');
  await openMore(page, 4);
  await expect(roleOf(page, 4)).toHaveValue('knowledgeTime');
  await page.locator('.wizard-footer').getByRole('button', { name: '取消' }).click();
  await save(page, '改签收时间名称' + suffix);
  saved = await published(page, type);
  expect(byApi(saved, 'signedAt').displayName).toBe('签收时刻');
  expect(byApi(saved, 'receivedAt').semanticRole).toBe('knowledgeTime');

  // 选“未指定”即清除，发布的定义里不再有这个字段。
  await editProperties(page, type);
  await openMore(page, 4);
  await roleOf(page, 4).selectOption('');
  await stage(page);
  await save(page, '清除同步时间' + suffix);
  saved = await published(page, type);
  expect(byApi(saved, 'receivedAt')).not.toHaveProperty('semanticRole');
  expect(received.rid).toBe(byApi(saved, 'receivedAt').rid);
});

test('改类型后角色保留并就地提示，发布校验拦下后定位回该行显示服务端原话', async ({ page }, testInfo) => {
  const suffix = suffixOf(testInfo);
  await signIn(page);
  const type = receipt('RoleMismatch' + suffix, '类型不符' + suffix);
  byApi(type, 'receivedAt').semanticRole = 'knowledgeTime';
  await changeSet(page, '建立类型不符' + suffix, [operation(type)], true);
  const received = byApi(type, 'receivedAt');

  await editProperties(page, type);
  await expect(roleOf(page, 4)).toHaveCount(0);
  await page.getByLabel('属性4类型').selectOption('string');
  // 角色不再成立时自动展开，保留原值并说明。
  await expect(roleOf(page, 4)).toHaveValue('knowledgeTime');
  await expect(row(page, 4).getByRole('alert')).toContainText('同步时间需要 timestamp 属性，当前是 string');
  await page.getByLabel('属性4类型').selectOption('timestamp[]');
  await expect(row(page, 4).getByRole('alert')).toContainText('同步时间需要单值属性，当前是 timestamp[]');
  await expect(roleOf(page, 4)).toHaveValue('knowledgeTime');
  await page.getByLabel('属性4类型').selectOption('string');
  await shoot(page, testInfo, '02-type-mismatch-hint.png', roleOf(page, 4));
  await stage(page);

  const dialog = await openSave(page);
  await dialog.getByRole('tab', { name: /^错误/ }).click();
  const finding = dialog.locator('.save-findings > li').filter({ hasText: '语义角色' });
  await expect(finding).toContainText('收到时间 · 语义角色：语义角色 knowledgeTime 需要 timestamp 属性');
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
  await finding.getByRole('button', { name: '去修改' }).click();

  const select = page.locator(`[id="${received.rid}-semantic-role"]`);
  await expect(select).toBeFocused();
  await expect(page).toHaveURL(new RegExp('field=%2Fproperties%2F' + received.rid.replaceAll('.', '\\.')));
  await expect(row(page, 4).getByRole('alert')).toContainText('语义角色 knowledgeTime 需要 timestamp 属性');
  await shoot(page, testInfo, '03-located-server-message.png', select);
  await row(page, 4).getByRole('button', { name: '清除角色' }).click();
  await expect(select).toHaveValue('');
  await expect(row(page, 4).getByRole('alert')).toHaveCount(0);
  await stage(page);
  await save(page, '收到时间改为文本' + suffix);
  const saved = byApi(await published(page, type), 'receivedAt');
  expect(saved.dataType).toEqual({ base: 'string', array: false });
  expect(saved).not.toHaveProperty('semanticRole');
});

test('重复角色在两行调序后，按提交时的顺序定位到正确的属性行', async ({ page }, testInfo) => {
  const suffix = suffixOf(testInfo);
  await signIn(page);
  const type = receipt('RoleOrder' + suffix, '调序' + suffix);
  await changeSet(page, '建立调序' + suffix, [operation(type)], true);
  const signed = byApi(type, 'signedAt'),
    received = byApi(type, 'receivedAt');
  // 草稿里把两行对调，并让两行都指定同步时间。服务端按提交顺序报第 4 行（下标 3），即签收时间。
  const draft: ObjectType = {
    ...type,
    properties: [
      byApi(type, 'id'),
      byApi(type, 'name'),
      { ...received, semanticRole: 'knowledgeTime' },
      { ...signed, semanticRole: 'knowledgeTime' },
    ],
  };
  const cs = await changeSet(page, '调序且重复' + suffix, [operation(draft, 1)], false);

  await page.goto(`/p/workspace/catalog?rid=${type.rid}&cs=${cs}`);
  const dialog = await openSave(page);
  await dialog.getByRole('tab', { name: /^错误/ }).click();
  const finding = dialog.locator('.save-findings > li').filter({ hasText: '语义角色' });
  // 已发布版本的第 4 行是收到时间；按提交顺序换算才会指向签收时间。
  await expect(finding).toContainText('签收时间 · 语义角色：语义角色 knowledgeTime 在同一类型中只能指定一个属性');
  await finding.getByRole('button', { name: '去修改' }).click();

  const select = page.locator(`[id="${signed.rid}-semantic-role"]`);
  await expect(select).toBeFocused();
  await expect(page.getByLabel('属性4名称')).toHaveValue('签收时间');
  await expect(row(page, 4).getByRole('alert')).toContainText('在同一类型中只能指定一个属性');
  await shoot(page, testInfo, '04-duplicate-after-reorder.png', select);
  // 先占用的一行不报错。
  await openMore(page, 3);
  await expect(roleOf(page, 3)).toHaveValue('knowledgeTime');
  await expect(row(page, 3).getByRole('alert')).toHaveCount(0);

  await roleOf(page, 4).selectOption('occurredAt');
  await expect(row(page, 4).getByRole('alert')).toHaveCount(0);
  await expect(row(page, 4)).toContainText('业务上发生的时刻');
  await stage(page);
  await save(page, '签收时间改为发生时间' + suffix);
  const saved = await published(page, type);
  expect(saved.properties.map(item => item.apiName)).toEqual(['id', 'name', 'receivedAt', 'signedAt']);
  expect(byApi(saved, 'receivedAt').semanticRole).toBe('knowledgeTime');
  expect(byApi(saved, 'signedAt').semanticRole).toBe('occurredAt');
});

test('审阅页定位后，修正其中一项错误时更新同一属性的提示', async ({ page }, testInfo) => {
  const suffix = suffixOf(testInfo);
  await signIn(page);
  const type = receipt('RoleReview' + suffix, '审阅凭证' + suffix);
  const signed = byApi(type, 'signedAt');
  const received = byApi(type, 'receivedAt');
  const candidate = {
    ...type,
    properties: [
      byApi(type, 'id'),
      byApi(type, 'name'),
      { ...received, semanticRole: 'knowledgeTime' },
      { ...signed, dataType: { base: 'string', array: false }, semanticRole: 'knowledgeTime' },
    ],
  };
  const cs = await changeSet(page, '检查调序后的签收时间' + suffix, [operation(candidate)], false);
  try {
    const { data: draft } = await call<{ data: { base_version: number; revision: number } }>(page, '/changesets/' + cs);
    await expect(
      call(page, '/changesets/' + cs + '/validate', 'POST', { base_version: draft.base_version, revision: draft.revision }),
    ).rejects.toThrow('VALIDATION_FAILED');

    await page.goto('/p/workspace/reviews?id=' + cs);
    const serverMessage = '语义角色 knowledgeTime 需要 timestamp 属性';
    const finding = page.locator('.finding').filter({ hasText: serverMessage });
    await finding.getByRole('button', { name: '定位字段', exact: true }).click();

    const role = roleOf(page, 4);
    const alert = row(page, 4).getByRole('alert');
    await expect(role).toBeFocused();
    await expect(role).toHaveAttribute('data-field', 'properties/' + signed.rid + '/semanticRole');
    await expect(alert).toContainText(serverMessage);
    await page.getByLabel('属性2名称').fill('凭证名称');
    await expect(alert).toContainText(serverMessage);
    await page.getByLabel('属性4类型').selectOption('timestamp');
    await expect(alert).toContainText('已由 收到时间 使用');
    await expect(alert).not.toContainText('需要 timestamp');
    await role.selectOption('occurredAt');
    await expect(alert).toHaveCount(0);
  } finally {
    // 页面会自动选取未结束的改动单，后续用例应从自己的草稿开始。
    await call(page, '/changesets/' + cs, 'DELETE', undefined, true);
  }
});

test('派生属性不能承担同步时间（模拟派生属性）', async ({ page }, testInfo) => {
  const suffix = suffixOf(testInfo);
  await signIn(page);
  const type = receipt('RoleDerived' + suffix, '派生' + suffix);
  await changeSet(page, '建立派生' + suffix, [operation(type)], true);
  // 临时档案里没有可运行的函数，这里改写页面读到的定义，让收到时间由函数计算。
  let selected = false;
  await page.route(
    url => url.pathname.endsWith('/profiles/workspace/metadata/resources'),
    async route => {
      const response = await route.fetch();
      const json = await response.json();
      for (const item of json.data.items as ObjectType[]) {
        if (item.rid !== type.rid) continue;
        const target = byApi(item, 'receivedAt');
        target.derived = { function: 'receivedAtOf', implementationVersion: '1.0.0', inputs: {} };
        // 先看选项：签收时间占着同步时间；再看已选：收到时间本身是同步时间。
        if (selected) target.semanticRole = 'knowledgeTime';
        else byApi(item, 'signedAt').semanticRole = 'knowledgeTime';
      }
      await route.fulfill({ response, json });
    },
  );
  await editProperties(page, type);
  await openMore(page, 4);
  await expect(page.getByLabel('由函数计算（派生属性）')).toBeChecked();
  const option = roleOf(page, 4).locator('option[value="knowledgeTime"]');
  await expect(option).toBeDisabled();
  await expect(option).toHaveText('同步时间（派生属性不能承担）');
  await expect(roleOf(page, 4).locator('option[value="occurredAt"]')).toBeEnabled();

  // 已是同步时间的属性由函数计算时，保留原值并说明。
  selected = true;
  await editProperties(page, type);
  await expect(roleOf(page, 4)).toHaveValue('knowledgeTime');
  await expect(row(page, 4).getByRole('alert')).toContainText('同步时间不能由派生属性提供');
  await shoot(page, testInfo, '05-derived-blocked.png', roleOf(page, 4));
});
