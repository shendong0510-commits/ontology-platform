import { expect, test, type Page, type Route } from '@playwright/test';

// 问答模型设置和对话里的模型选择。模型接口、测试结果和回答都由下面的模拟后端给出，
// 只有「接口未接通」和审阅者权限两处走测试服务的真实接口。密钥都是假值。
const agentPath = '**/api/v1/profiles/workspace/agent';
const fakeKey = 'sk-fake-browser-0001';

const presets = [
  {
    kind: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com',
    models: [
      { modelId: 'deepseek-v4-flash', label: 'DeepSeek Flash' },
      { modelId: 'deepseek-v4-pro', label: 'DeepSeek Pro' },
    ],
  },
  { kind: 'openaiCompatible', label: 'OpenAI 兼容接口', models: [] },
];
const unconfigured = { provider: null, models: [], defaultModelRef: null, revision: 0, presets };
const flash = { ref: 'm-deepseek-v4-flash', label: 'DeepSeek Flash', provider: 'DeepSeek 官方' };
const pro = { ref: 'm-deepseek-v4-pro', label: 'DeepSeek Pro', provider: 'DeepSeek 官方' };

type Settings = typeof unconfigured | Record<string, unknown>;
type TestReply = {
  connection: { status: string; message?: string; latencyMs?: number };
  models: { modelId: string; status: string; message?: string }[];
};

const envelope = (data: unknown, requestId: string) => ({
  data,
  readContext: { profileId: 'workspace', ontologyVersion: 1 },
  warnings: [],
  requestId,
});

/** 设置接口：GET 读当前值，PUT 按请求体保存并把密钥换成「已配置」，test 按队列回答。 */
async function mockSettings(page: Page, initial: Settings, tests: TestReply[]) {
  let current: Record<string, unknown> = { ...initial };
  const saves: Record<string, unknown>[] = [];
  const testBodies: Record<string, unknown>[] = [];
  await page.route(agentPath + '/model-settings', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: envelope(current, 'req-settings') });
    const body = route.request().postDataJSON();
    saves.push(body);
    current = {
      provider: { kind: body.provider.kind, baseUrl: body.provider.baseUrl, apiKeyConfigured: true },
      models: body.models.map((model: { modelId: string }) => ({ ref: 'm-' + model.modelId, ...model })),
      defaultModelRef: 'm-' + body.defaultModelId,
      revision: Number(current.revision) + 1,
      updatedAt: '2026-12-03T02:20:00Z',
      updatedBy: '本机操作者',
      presets,
    };
    return route.fulfill({ json: envelope(current, 'req-save-' + saves.length) });
  });
  await page.route(agentPath + '/model-settings/test', async route => {
    testBodies.push(route.request().postDataJSON());
    const reply = tests.shift();
    if (!reply)
      return route.fulfill({ status: 500, json: { error: { code: 'NO_MOCK', message: '没有准备测试结果' } } });
    return route.fulfill({
      json: envelope({ testedAt: '2026-12-03T02:18:00Z', ...reply }, 'req-test-' + testBodies.length),
    });
  });
  return { saves, testBodies, current: () => current };
}

/** 对话可选模型。传函数时每次请求重新计算，用来接上刚保存的设置。 */
async function mockModels(page: Page, reply: () => { status?: number; data?: unknown }) {
  let calls = 0;
  await page.route(agentPath + '/models', route => {
    calls += 1;
    const { status, data } = reply();
    return status
      ? route.fulfill({ status, json: { error: { code: 'AGENT_MODELS_FAILED', message: '模型列表读取失败' } } })
      : route.fulfill({ json: envelope(data, 'req-models-' + calls) });
  });
  return () => calls;
}

type ChatStep = { status?: number; error?: { code: string; message: string }; reply?: Record<string, unknown> };

/** 未指定模型的追问沿用上一次成功的选择。 */
async function mockChat(page: Page, models: (typeof flash)[], steps: ChatStep[] = []) {
  const bodies: Record<string, unknown>[] = [];
  const conversations = new Map<string, typeof flash>();
  await page.route(agentPath + '/chat/stream', async (route: Route) => {
    const body = route.request().postDataJSON();
    bodies.push(body);
    const requestId = 'req-chat-' + bodies.length;
    const step = steps.shift();
    if (step?.status) return route.fulfill({ status: step.status, json: { error: step.error, requestId } });
    const id = (body.conversationId as string) ?? 'conv-' + bodies.length;
    const used = models.find(model => model.ref === body.modelRef) ?? conversations.get(id) ?? models[0];
    conversations.set(id, used);
    const reply = {
          conversationId: id,
          outcome: 'verified',
          asOf: '2026-12-02T14:00:00+08:00',
          timeZone: 'Asia/Shanghai',
          message: `提货签到晚 32 分钟 [c4/0]。`,
          evidence: [
            {
              ref: 'c4/0',
              title: '追查要货明细晚点环节',
              record: '运单明细 WL-20261202-01-01',
              sources: [{ system: 'TMS_APP', recordId: 'APP/EV-20261202-01-1-01' }],
            },
          ],
          effectiveModel: { ref: used.ref, modelId: used.ref.slice(2), label: used.label, provider: used.provider, reasoningEffort: body.reasoningEffort },
          ...step?.reply,
    };
    return route.fulfill({
      headers: { 'Content-Type': 'text/event-stream', 'X-Request-ID': requestId },
      body: `event: reply\ndata: ${JSON.stringify(reply)}\n\n`,
    });
  });
  return bodies;
}

const input = (page: Page) => page.getByRole('textbox', { name: '问题' });
const turn = (page: Page, n: number) => page.locator(`.assistant-turn[data-turn="${n}"]`);
const sendButton = (page: Page) => page.getByRole('button', { name: '发送', exact: true });
const answerModel = (page: Page, n: number) => turn(page, n).locator('.answer-model');

async function ask(page: Page, question: string) {
  await input(page).fill(question);
  await input(page).press('Enter');
}

/** 浏览器里不应留下密钥：地址栏、两种存储和页面源码都查一遍。 */
async function expectKeyNotKept(page: Page, key: string) {
  expect(page.url()).not.toContain(key);
  const kept = await page.evaluate(
    () =>
      JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.documentElement.outerHTML,
  );
  expect(kept).not.toContain(key);
}

test('首次配置 DeepSeek，测试通过后保存，再去 Ontology Agent 用默认模型提问', async ({ page }, testInfo) => {
  const settings = await mockSettings(page, unconfigured, [
    {
      connection: { status: 'ok', latencyMs: 320 },
      models: [
        { modelId: 'deepseek-v4-flash', status: 'ok' },
        { modelId: 'deepseek-v4-pro', status: 'ok' },
      ],
    },
  ]);
  await page.goto('/p/workspace/integrations?tab=agent-models');
  await expect(page.getByRole('tab', { name: '问答模型' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('还没有问答模型。完成下面三步后')).toBeVisible();
  await expect(page.getByRole('radio', { name: /DeepSeek 官方/ })).toBeChecked();
  await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue('https://api.deepseek.com');
  await expect(page.getByLabel('服务地址', { exact: true })).toHaveAttribute('readonly', '');
  await expect(page.getByRole('checkbox', { name: '启用 DeepSeek Flash' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: '启用 DeepSeek Pro' })).toBeChecked();
  await page.getByRole('radio', { name: '设 DeepSeek Pro 为默认模型' }).check({ force: true });
  const save = page.getByRole('button', { name: '保存设置' });
  await expect(save).toBeDisabled();
  await expect(page.locator('.model-status')).toHaveText('先测试连接，通过后再保存。');
  await page.screenshot({ path: testInfo.outputPath('01-first-setup.png'), fullPage: true });

  // 没填密钥时不发测试请求，焦点落到密钥框。
  await page.getByRole('button', { name: '测试连接' }).click();
  await expect(page.getByText('请填写 API Key。')).toBeVisible();
  await expect(page.getByLabel('API Key', { exact: true })).toBeFocused();
  expect(settings.testBodies).toHaveLength(0);

  // 在密钥框里按 Enter 就是测试。
  await page.getByLabel('API Key', { exact: true }).fill(fakeKey);
  await page.getByLabel('API Key', { exact: true }).press('Enter');
  await expect(page.locator('.model-connection')).toContainText('连接成功');
  expect(settings.testBodies[0]).toEqual({
    provider: { kind: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: fakeKey },
    models: [{ modelId: 'deepseek-v4-flash' }, { modelId: 'deepseek-v4-pro' }],
  });
  await expect(page.locator('.model-result.is-ok')).toHaveCount(2);
  await expect(page.locator('.model-status')).toContainText('测试通过');
  await expect(save).toBeEnabled();
  await expect(save).toBeFocused();
  await page.screenshot({ path: testInfo.outputPath('02-test-passed.png'), fullPage: true });

  // 键盘走完：保存按钮已有焦点，按 Enter 保存，焦点落到下一步的入口。
  await page.keyboard.press('Enter');
  await expect(page.locator('.model-done')).toContainText('新对话默认使用 DeepSeek Pro。');
  await expect(page.getByRole('link', { name: '去问第一道问题' })).toBeFocused();
  expect(settings.saves[0]).toEqual({
    revision: 0,
    provider: { kind: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKey: fakeKey },
    models: [
      { modelId: 'deepseek-v4-flash', label: 'DeepSeek Flash', enabled: true },
      { modelId: 'deepseek-v4-pro', label: 'DeepSeek Pro', enabled: true },
    ],
    defaultModelId: 'deepseek-v4-pro',
  });
  const current = page.locator('.model-current');
  await expect(current).toContainText('DeepSeek 官方');
  await expect(current).toContainText('默认模型DeepSeek Pro');
  await expect(current).toContainText('API Key已配置');
  await expect(page.getByRole('button', { name: '更换密钥' })).toBeVisible();
  await expect(page.getByRole('button', { name: '保存设置' })).toBeDisabled();
  await expectKeyNotKept(page, fakeKey);
  await page.screenshot({ path: testInfo.outputPath('03-saved.png'), fullPage: true });

  // 保存后去问第一道问题：业务页读到刚保存的模型，默认是 Pro。
  const saved = () => settings.current() as { models: { ref: string; label: string }[]; defaultModelRef: string };
  await mockModels(page, () => ({
    data: {
      models: saved().models.map(model => ({ ref: model.ref, label: model.label, provider: 'DeepSeek 官方' })),
      defaultModelRef: saved().defaultModelRef,
    },
  }));
  const bodies = await mockChat(page, [flash, pro]);
  await page.getByRole('link', { name: '去问第一道问题' }).click();
  await expect(page).toHaveURL(/\/p\/workspace\/assistant$/);
  await expect(page.getByRole('button', { name: '对话模型：DeepSeek Pro' })).toBeVisible();
  await ask(page, '一厂 那批车门线束最早在哪个环节晚了？');
  await expect(answerModel(page, 1)).toHaveText('回答模型：DeepSeek Pro');
  expect(bodies[0]).toEqual({
    question: '一厂 那批车门线束最早在哪个环节晚了？',
    timeZone: 'Asia/Shanghai',
    modelRef: 'm-deepseek-v4-pro',
  });
  await expectKeyNotKept(page, fakeKey);
});

test('自定义网关认证失败、工具调用不可用，修改后重测再保存', async ({ page }, testInfo) => {
  const settings = await mockSettings(page, unconfigured, [
    {
      connection: { status: 'authFailed', message: '401 Unauthorized' },
      models: [
        { modelId: 'gw-flash', status: 'skipped' },
        { modelId: 'gw-pro', status: 'skipped' },
      ],
    },
    {
      connection: { status: 'ok', latencyMs: 410 },
      models: [
        { modelId: 'gw-flash', status: 'ok' },
        { modelId: 'gw-pro', status: 'toolsUnsupported', message: '返回里没有 tool_calls' },
      ],
    },
    {
      connection: { status: 'ok', latencyMs: 380 },
      models: [
        { modelId: 'gw-flash', status: 'ok' },
        { modelId: 'gw-pro-tools', status: 'ok', reasoning: { levels: ['low', 'medium'], defaultLevel: 'low' } },
      ],
    },
  ]);
  await page.goto('/p/workspace/integrations?tab=agent-models');
  await page.getByRole('radio', { name: /OpenAI 兼容接口/ }).check({ force: true });
  await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('服务地址', { exact: true })).not.toHaveAttribute('readonly', '');
  await page.getByLabel('服务地址', { exact: true }).fill('https://gateway.example.test/v1');
  await page.getByLabel('API Key', { exact: true }).fill('sk-fake-wrong');
  await page.getByLabel('第 1 行显示名').fill('网关 Flash');
  await page.getByLabel('第 1 行模型 ID').fill('gw-flash');
  await page.getByRole('button', { name: '添加模型' }).click();
  await expect(page.getByLabel('第 2 行显示名')).toBeFocused();
  await page.getByLabel('第 2 行显示名').fill('网关 Pro');
  await page.getByLabel('第 2 行模型 ID').fill('gw-pro');

  await page.getByRole('button', { name: '测试连接' }).click();
  await expect(page.locator('.model-connection')).toContainText('认证失败');
  await expect(page.getByText('服务拒绝了这个 API Key。确认密钥属于这个服务地址，或更换后重新测试。')).toBeVisible();
  await expect(page.getByLabel('API Key', { exact: true })).toBeFocused();
  await expect(page.locator('.model-status')).toHaveText('测试未通过。按标出的位置修改后重新测试。');
  await expect(page.getByRole('button', { name: '保存设置' })).toBeDisabled();
  expect(settings.testBodies[0]).toMatchObject({
    provider: { kind: 'openaiCompatible', baseUrl: 'https://gateway.example.test/v1', apiKey: 'sk-fake-wrong' },
    models: [{ modelId: 'gw-flash' }, { modelId: 'gw-pro' }],
  });
  await page.screenshot({ path: testInfo.outputPath('04-auth-failed.png'), fullPage: true });

  // 改了密钥，上一组结果立即失效。
  await page.getByLabel('API Key', { exact: true }).fill('sk-fake-right');
  await expect(page.locator('.model-connection')).toHaveCount(0);
  await expect(page.locator('.model-status')).toContainText('上次的测试结果已失效');

  await page.getByRole('button', { name: '测试连接' }).click();
  const proRow = page.locator('.model-table tbody tr').nth(1);
  await expect(proRow).toContainText('工具调用不可用');
  await expect(proRow).toContainText('这个模型不能调用平台工具，不能用于问答。换一个模型，或取消勾选。');
  await expect(page.locator('.model-table tbody tr').first()).toContainText('可调用工具');
  await expect(page.getByRole('button', { name: '保存设置' })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('05-tools-unsupported.png'), fullPage: true });

  // 只改这一行的模型 ID：这一行变回未测试，第一行的结果保留。
  await page.getByLabel('第 2 行模型 ID').fill('gw-pro-tools');
  await expect(proRow).toContainText('未测试');
  await expect(page.locator('.model-table tbody tr').first()).toContainText('可调用工具');
  await page.getByRole('button', { name: '测试连接' }).click();
  await expect(proRow).toContainText('可调用工具');
  await expect(page.getByRole('button', { name: '保存设置' })).toBeEnabled();
  await page.getByRole('button', { name: '保存设置' }).click();
  await expect(page.locator('.model-done')).toContainText('新对话默认使用 网关 Flash。');
  expect(settings.saves[0]).toEqual({
    revision: 0,
    provider: { kind: 'openaiCompatible', baseUrl: 'https://gateway.example.test/v1', apiKey: 'sk-fake-right' },
    models: [
      { modelId: 'gw-flash', label: '网关 Flash', enabled: true },
      { modelId: 'gw-pro-tools', label: '网关 Pro', enabled: true, reasoning: { levels: ['low', 'medium'], defaultLevel: 'low' } },
    ],
    defaultModelId: 'gw-flash',
  });
  await expectKeyNotKept(page, 'sk-fake-right');
  await expectKeyNotKept(page, 'sk-fake-wrong');

  // 重新打开页面：只改默认模型不用重测；换服务地址后要重新填写这个地址的密钥。
  await page.reload();
  await expect(page.locator('.model-current')).toContainText('默认模型网关 Flash');
  await expect(page.getByRole('radio', { name: /OpenAI 兼容接口/ })).toBeChecked();
  await expect(page.locator('.model-status')).toHaveText('当前设置已生效。');
  await page.getByRole('radio', { name: '设 网关 Pro 为默认模型' }).check({ force: true });
  await expect(page.locator('.model-status')).toHaveText('只改了显示名、启用或默认模型，测试过的配置可以直接保存。');
  await expect(page.getByRole('button', { name: '保存设置' })).toBeEnabled();
  await page.getByLabel('服务地址', { exact: true }).fill('https://gateway2.example.test/v1');
  await expect(page.getByLabel('API Key', { exact: true })).toHaveValue('');
  await expect(page.getByText('服务地址变了，请填写这个地址对应的 API Key。')).toBeVisible();
  await expect(page.getByRole('button', { name: '保存设置' })).toBeDisabled();
});

test('普通用户看不到问答模型设置，打开页面直接用唯一的默认模型提问', async ({ page }, testInfo) => {
  // 业务用户：能问答，没有 providers:manage。
  await page.route('**/api/v1/profiles/workspace/whoami', async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.data.operations = json.data.operations.filter((op: string) => op !== 'providers:manage');
    await route.fulfill({ response, json });
  });
  let settingsCalls = 0;
  await page.route(agentPath + '/model-settings**', route => {
    settingsCalls += 1;
    return route.abort();
  });
  await page.goto('/p/workspace/integrations?tab=agent-models');
  await expect(page.getByRole('heading', { name: '当前身份无权限' })).toBeVisible();
  await expect(
    page.getByText('问答模型由平台管理员配置。业务人员可以直接在 Ontology Agent 使用默认模型提问。'),
  ).toBeVisible();
  expect(settingsCalls).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('06-business-user-denied.png') });

  await mockModels(page, () => ({ data: { models: [flash], defaultModelRef: flash.ref } }));
  const bodies = await mockChat(page, [flash]);
  await page.getByRole('link', { name: '打开 Ontology Agent' }).click();
  // 只有一个模型：直接显示名字，没有下拉，也没有配置入口。
  const picker = page.locator('.composer-model');
  await expect(picker).toHaveText('对话模型：DeepSeek Flash');
  await expect(page.getByRole('button', { name: /对话模型/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '配置问答模型' })).toHaveCount(0);
  await ask(page, '车门线束收齐了吗？');
  await expect(answerModel(page, 1)).toHaveText('回答模型：DeepSeek Flash');
  expect(bodies[0]).toMatchObject({ modelRef: flash.ref });
});

test('审阅者在真实测试服务上打开问答模型设置，看到权限提示', async ({ page }) => {
  await page.goto('/p/workspace/integrations?tab=agent-models');
  await page.getByRole('button', { name: '当前身份：操作者' }).click();
  await page.getByRole('option', { name: '审阅者' }).click();
  await expect(page.getByRole('button', { name: '当前身份：审阅者' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '当前身份无权限' })).toBeVisible();
  await expect(page.getByText('问答模型由平台管理员配置。')).toBeVisible();
});

test('同一对话从 Flash 切到 Pro，重试可以换模型，每轮保留实际模型', async ({ page }, testInfo) => {
  await mockModels(page, () => ({ data: { models: [flash, pro], defaultModelRef: flash.ref } }));
  const bodies = await mockChat(
    page,
    [flash, pro],
    [
      {},
      {},
      {},
      { status: 502, error: { code: 'AGENT_MODEL_FAILED', message: '模型服务 60 秒内没有返回。' } },
      { reply: { effectiveModel: { ref: 'm-flash-runtime', modelId: 'flash-runtime', label: 'Flash Runtime' } } },
    ],
  );
  await page.goto('/p/workspace/assistant');
  const pickerButton = page.getByRole('button', { name: '对话模型：DeepSeek Flash' });
  await expect(pickerButton).toBeVisible();
  await pickerButton.click();
  const menu = page.getByRole('listbox', { name: '选择对话模型' });
  await expect(menu.getByRole('option')).toHaveCount(2);
  await expect(menu.getByRole('option', { name: /DeepSeek Flash/ })).toContainText('默认');
  await page.waitForTimeout(300); // 等弹出动画结束再截图
  await page.screenshot({ path: testInfo.outputPath('07-model-menu.png') });
  await menu.getByRole('option', { name: /DeepSeek Flash/ }).click();

  const question = '一厂 上午要求 09:35 到的那批车门线束，最早在哪个环节晚了？';
  await ask(page, question);
  await expect(answerModel(page, 1)).toHaveText('回答模型：DeepSeek Flash');
  expect(bodies[0]).toEqual({ question, timeZone: 'Asia/Shanghai', modelRef: flash.ref });
  await pickerButton.click();
  await menu.getByRole('option', { name: /DeepSeek Pro/ }).click();

  await ask(page, '这批料后来几点收齐的？');
  await expect(answerModel(page, 2)).toHaveText('回答模型：DeepSeek Pro');
  expect(bodies[1]).toEqual({
    question: '这批料后来几点收齐的？',
    conversationId: 'conv-1',
    timeZone: 'Asia/Shanghai',
    modelRef: pro.ref,
  });

  // 离开再回来，旧回答仍显示当时实际用的模型。
  await page.goto('/p/workspace/home');
  await page.goto('/p/workspace/assistant');
  await expect(answerModel(page, 1)).toHaveText('回答模型：DeepSeek Flash');
  await expect(answerModel(page, 2)).toHaveText('回答模型：DeepSeek Pro');
  await expect(page.getByRole('button', { name: '对话模型：DeepSeek Pro' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('08-pro-follow-up.png') });

  // 新建对话回到档案的默认模型。
  await page.getByRole('button', { name: '新建对话' }).click();
  await expect(pickerButton).toBeEnabled();
  await ask(page, question);
  await expect(answerModel(page, 1)).toHaveText('回答模型：DeepSeek Flash');
  expect(bodies[2]).toEqual({ question, timeZone: 'Asia/Shanghai', modelRef: flash.ref });
  await page.screenshot({ path: testInfo.outputPath('09-flash-same-question.png') });

  await pickerButton.click();
  await menu.getByRole('option', { name: /DeepSeek Pro/ }).click();
  const followUp = '两次签收的数量各是多少？';
  await ask(page, followUp);
  const failure = turn(page, 2).getByRole('alert');
  await expect(failure).toContainText('DeepSeek Pro 调用失败');
  await expect(failure).toContainText('模型服务 60 秒内没有返回。');
  await expect(input(page)).toHaveValue(followUp);
  expect(bodies[3]).toMatchObject({ conversationId: 'conv-3', modelRef: pro.ref });
  await page.screenshot({ path: testInfo.outputPath('10-pro-failed.png') });
  await page.getByRole('button', { name: '对话模型：DeepSeek Pro' }).click();
  await menu.getByRole('option', { name: /DeepSeek Flash/ }).click();
  await input(page).fill('');
  await failure.getByRole('button', { name: '重新发送' }).click();
  await expect(answerModel(page, 2)).toHaveText('回答模型：Flash Runtime');
  expect(bodies[4]).toEqual({
    question: followUp,
    conversationId: 'conv-3',
    timeZone: 'Asia/Shanghai',
    modelRef: flash.ref,
  });
  await expect(answerModel(page, 1)).toHaveText('回答模型：DeepSeek Flash');
  await expect(turn(page, 2).locator('.answer-note.is-model')).toHaveText(
    '这轮选择的是 DeepSeek Flash，服务端实际使用了 Flash Runtime。',
  );
});

test('在输入框按轮选择推理等级，单模型也能选，旧回答保留当时的等级', async ({ page }) => {
  const reasoning = { levels: ['off', 'low', 'high', 'max'], defaultLevel: 'high' };
  await mockModels(page, () => ({ data: { models: [{ ...flash, reasoning }], defaultModelRef: flash.ref } }));
  const bodies = await mockChat(page, [flash]);
  await page.goto('/p/workspace/assistant');
  const picker = page.getByRole('button', { name: /^推理等级/ });
  await expect(picker).toHaveAccessibleName('推理等级：高');
  await picker.click();
  const menu = page.getByRole('listbox', { name: '选择推理等级' });
  await expect(menu.getByRole('option')).toHaveCount(4);
  await menu.getByRole('option', { name: '低', exact: true }).click();
  await ask(page, '你好');
  await expect(answerModel(page, 1)).toContainText('推理等级：低');
  await page.reload();
  await expect(picker).toHaveAccessibleName('推理等级：低');
  await picker.click();
  await menu.getByRole('option', { name: '最高', exact: true }).click();
  await ask(page, '查一下这笔货');
  await expect(answerModel(page, 2)).toContainText('推理等级：最高');
  await expect(answerModel(page, 1)).toContainText('推理等级：低');
  expect(bodies.map(b => b.reasoningEffort)).toEqual(['low', 'max']);
  expect(bodies[1].conversationId).toEqual('conv-1');
  expect(bodies[1]).not.toHaveProperty('modelRef');
  await page.getByRole('button', { name: '新建对话' }).click();
  await expect(picker).toHaveAccessibleName('推理等级：高');
});

test('模型列表读取失败时先重试；旧会话没有模型字段照原样显示；长模型名不挤掉发送按钮', async ({ page }, testInfo) => {
  const long = {
    ref: 'm-long',
    label: '企业网关 DeepSeek Reasoner 长上下文工具调用版（华东二区）',
    provider: '自建网关',
  };
  let fail = true;
  const calls = await mockModels(page, () =>
    fail ? { status: 500 } : { data: { models: [long, flash], defaultModelRef: long.ref } },
  );
  const bodies = await mockChat(page, [long, flash]);
  await page.goto('/p/workspace/assistant');
  await input(page).fill('车门线束最早在哪里晚了？');
  await expect(page.locator('.composer-notice')).toHaveText('没有读到可用模型，暂时不能开始新对话。');
  await expect(sendButton(page)).toBeDisabled();
  await input(page).press('Enter');
  expect(bodies).toHaveLength(0);
  fail = false;
  await page.getByRole('button', { name: '重新读取模型' }).click();
  await expect.poll(calls).toBe(2);
  const picker = page.getByRole('button', { name: '对话模型：' + long.label });
  await expect(picker).toBeVisible();
  await expect(page.locator('.composer-notice')).toHaveText('');

  // 长名字截断，完整名字在悬停提示里。凭证面板打开后输入区变窄，模型和发送仍在输入框内。
  await input(page).press('Enter');
  await expect(answerModel(page, 1)).toContainText('企业网关');
  expect(bodies[0]).toMatchObject({ modelRef: long.ref });
  await turn(page, 1).getByRole('button', { name: '查看第 1 轮凭证 c4/0' }).click();
  await expect(page.locator('#assistant-evidence')).toBeVisible();
  await input(page).fill('这批料后来几点收齐的？');
  const composer = await page.locator('.assistant-composer').boundingBox();
  for (const part of [page.locator('.composer-model'), sendButton(page)]) {
    await expect(part).toBeVisible();
    const box = (await part.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(composer!.x);
    expect(box.x + box.width).toBeLessThanOrEqual(composer!.x + composer!.width + 0.5);
  }
  await expect(sendButton(page)).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('11-long-name-with-evidence.png') });

  // 模拟升级前存下的会话：没有 model 和 effectiveModel 字段。
  await page.evaluate(() => {
    const key = 'ontology.agent.chat.workspace';
    const saved = JSON.parse(sessionStorage.getItem(key)!);
    delete saved.chat.model;
    for (const item of saved.chat.turns) {
      delete item.model;
      if (item.reply) delete item.reply.effectiveModel;
    }
    sessionStorage.setItem(key, JSON.stringify(saved));
  });
  await page.goto('/p/workspace/home');
  await page.goto('/p/workspace/assistant');
  await expect(turn(page, 1).locator('.answer')).toContainText('提货签到晚 32 分钟');
  await expect(answerModel(page, 1)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '对话模型：沿用原模型' })).toBeEnabled();
  await input(page).fill('这批料后来几点收齐的？');
  await input(page).press('Enter');
  await expect(answerModel(page, 2)).toContainText('企业网关');
  expect(bodies[1]).toEqual({
    question: '这批料后来几点收齐的？',
    conversationId: 'conv-1',
    timeZone: 'Asia/Shanghai',
  });
});

test('管理员从真实后端读取未配置档案和官方模型预设', async ({ page }) => {
  const response = page.waitForResponse(reply => reply.url().endsWith('/agent/model-settings'));
  await page.goto('/p/workspace/integrations?tab=agent-models');
  const settings = await response;
  expect(settings.status()).toBe(200);
  const { data } = await settings.json();
  expect(data).toMatchObject({ revision: 0, provider: null, models: [], defaultModelRef: null });
  await expect(page.getByRole('radio', { name: /DeepSeek 官方/ })).toBeChecked();
  await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue(data.presets[0].baseUrl);
  for (const model of data.presets[0].models) {
    await expect(page.getByText(model.modelId, { exact: true })).toBeVisible();
  }
});

test('没有问答权限的身份：真实模型接口拒绝后，开场直接说明原因，不给重试', async ({ page }, testInfo) => {
  // 测试档案没有已发布的消费范围。模型列表和问答用同一套权限，服务在列表这一步就拒绝。
  let chats = 0;
  page.on('request', request => {
    if (request.url().endsWith('/agent/chat/stream')) chats++;
  });
  const models = page.waitForResponse(reply => reply.url().endsWith('/agent/models'));
  await page.goto('/p/workspace/assistant');
  const real = await models;
  expect(real.status()).toBe(403);
  expect((await real.json()).error.code).toBe('AGENT_SCOPE_REQUIRED');

  const intro = page.locator('.assistant-intro');
  await expect(intro.getByRole('heading', { name: '没有使用 Ontology Agent 的权限' })).toBeVisible();
  await expect(intro).toContainText('ONTOLOGY_AGENT_SCOPE');
  await expect(intro).toContainText('AGENT_SCOPE_REQUIRED');
  await expect(page.getByText('没有读到可用模型')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重新读取模型' })).toHaveCount(0);
  await expect(page.locator('.composer-model')).toHaveCount(0);
  await expect(page.locator('.assistant-examples')).toHaveCount(0);

  const input = page.locator('main textarea');
  await input.fill('今天哪些到货单还没收货？');
  await input.press('Enter');
  await expect(page.locator('.composer-notice')).toHaveText('当前身份不能提问。');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(input).toHaveValue('今天哪些到货单还没收货？');
  expect(chats).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('13-agent-no-permission.png') });
});

test('模型接口未接通：设置页如实说明，问答沿用原来的请求字段', async ({ page }, testInfo) => {
  // Simulate a rolling deployment where the old server still serves chat.
  for (const path of ['model-settings', 'models']) {
    await page.route('**/api/v1/profiles/workspace/agent/' + path, route =>
      route.fulfill({ status: 404, json: { error: { code: 'ROUTE_NOT_FOUND' } } }),
    );
  }
  const settings = page.waitForResponse(reply => reply.url().endsWith('/agent/model-settings'));
  await page.goto('/p/workspace/integrations?tab=agent-models');
  const real = await settings;
  expect(real.status()).toBe(404);
  expect((await real.json()).error.code).toBe('ROUTE_NOT_FOUND');
  await expect(page.getByRole('heading', { name: '问答模型设置接口尚未接通' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('12-settings-not-connected.png') });

  const models = page.waitForResponse(reply => reply.url().endsWith('/agent/models'));
  await page.goto('/p/workspace/assistant');
  expect((await models).status()).toBe(404);
  await expect(page.locator('.composer-model')).toHaveCount(0);
  const bodies = await mockChat(page, [flash], [{ reply: { effectiveModel: undefined } }]);
  await ask(page, '车门线束最早在哪里晚了？');
  await expect(turn(page, 1).locator('.answer')).toContainText('提货签到晚 32 分钟');
  expect(bodies[0]).toEqual({ question: '车门线束最早在哪里晚了？', timeZone: 'Asia/Shanghai' });
  await turn(page, 1).getByRole('button', { name: '查看第 1 轮凭证 c4/0' }).click();
  await expect(page.locator('#assistant-evidence')).toContainText('TMS_APP');
});
