import { expect, test, type Page } from '@playwright/test';
import starterQuestions from '../../examples/inbound-logistics/agent-examples.json';

// 各轮可以重复使用同一引用编号。样例故意让两轮的 c4/0 指向不同原始记录。
const chatPath = '**/api/v1/profiles/workspace/agent/chat/stream';

// Exercise conversations created before the model picker was deployed.
test.beforeEach(async ({ page }) => {
  await page.route('**/api/v1/profiles/workspace/agent/models', route =>
    route.fulfill({ status: 404, json: { error: { code: 'ROUTE_NOT_FOUND' } } }),
  );
});

type Step = {
  reply?: Record<string, unknown>;
  status?: number;
  error?: { code: string; message: string };
  gate?: Promise<void>;
  abort?: boolean;
};

async function mockChat(page: Page, steps: Step[]) {
  const bodies: Record<string, unknown>[] = [];
  await page.route(chatPath, async route => {
    bodies.push(route.request().postDataJSON());
    const step = steps.shift();
    const requestId = 'req-test-' + bodies.length;
    if (step?.gate) await step.gate;
    try {
      if (!step)
        await route.fulfill({ status: 500, json: { error: { code: 'NO_MOCK', message: '测试没有准备响应' }, requestId } });
      else if (step.abort) await route.abort('connectionrefused');
      else if (step.reply)
        await route.fulfill({
          headers: { 'Content-Type': 'text/event-stream', 'X-Request-ID': requestId },
          body: `event: reply\ndata: ${JSON.stringify(step.reply)}\n\n`,
        });
      else await route.fulfill({ status: step.status ?? 500, json: { error: step.error, requestId } });
    } catch {
      // 页面已经取消了这次请求。
    }
  });
  return bodies;
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => (release = resolve));
  return { promise, release };
}

/** 14:00 追查晚点：提货签到约定 07:20、实际 07:52，晚 32 分钟。 */
const delayReply = {
  conversationId: 'conv-test-1',
  outcome: 'verified',
  asOf: '2026-12-02T14:00:00+08:00',
  timeZone: 'Asia/Shanghai',
  message:
    '最早晚点的环节是提货签到：约定 07:20 前签到，实际 07:52 签到，晚 32 分钟 [c4/0]。\n之后首站发车晚 38 分钟，到厂签到晚 2 分钟 [c4/0]。\n\n提货签到的打卡记录 [c6/0]，到厂签到的打卡记录 [c6/4]。优先找瑞联线束制造有限公司、承运商D核实。',
  evidence: [
    {
      ref: 'c4/0',
      title: '追查要货明细晚点环节',
      record: '运单明细 WL-20261202-01-01',
      sources: [
        { system: 'ERP', recordId: 'REQ/20261202-001' },
        { system: 'TMS', recordId: 'ITEM/WL-20261202-01-01' },
        { system: 'TMS_APP', recordId: 'APP/EV-20261202-01-1-01' },
      ],
      fields: [
        { label: '提货预约截止', value: '2026/12/02 07:20' },
        { label: '提货签到', value: '2026/12/02 07:52' },
        { label: '提货签到相对预约截止的分钟差', value: '32' },
      ],
      object: {
        type: 'WaybillLine',
        primaryKey: 'WL-20261202-01-01',
        href: '/p/workspace/objects?type=WaybillLine&pk=WL-20261202-01-01&view=full',
      },
    },
    {
      ref: 'c6/0',
      title: '现场作业记录',
      record: '作业记录号 EV-20261202-01-1-01',
      sources: [
        {
          system: 'TMS_APP',
          recordId: 'APP/EV-20261202-01-1-01',
          occurredAt: '2026-12-01T23:52:00.000Z',
          ingestedAt: '2026-12-01T23:53:00.000Z',
        },
      ],
      fields: [{ label: '作业类型', value: '签到' }],
    },
    {
      ref: 'c6/4',
      title: '现场作业记录',
      record: '作业记录号 EV-20261202-01-2-01',
      sources: [
        {
          system: 'TMS_APP',
          recordId: 'APP/EV-20261202-01-2-01',
          occurredAt: '2026-12-02T02:02:00.000Z',
          ingestedAt: '2026-12-02T02:03:00.000Z',
        },
      ],
    },
  ],
  steps: [
    { label: '定位要货明细', summary: '找到 1 条' },
    { label: '追查晚点环节', summary: '函数返回 1 行' },
    { label: '读取现场作业记录', summary: '8 条' },
  ],
};

/** 追问收齐时间：10:50 和 11:26 各签收 55 套。引用号同样是 c4/0，但指向签收记录。 */
const receiptReply = {
  conversationId: 'conv-test-1',
  outcome: 'verified',
  asOf: '2026-12-02T14:00:00+08:00',
  timeZone: 'Asia/Shanghai',
  message: '这批车门线束 11:26 收齐，分两次签收 [c4]。\n10:50 签收 55 套 [c4/0]；11:26 签收 55 套 [c4/1]。',
  evidence: [
    {
      ref: 'c4/0',
      title: '仓库签收记录',
      record: '签收明细 RC-20261202-01-01-1',
      sources: [
        {
          system: 'WMS',
          recordId: 'RCPT/RC-20261202-01-01-1',
          occurredAt: '2026-12-02T02:50:00.000Z',
          ingestedAt: '2026-12-02T02:52:00.000Z',
        },
      ],
      fields: [{ label: '实收数量', value: '55 套' }],
    },
    {
      ref: 'c4/1',
      title: '仓库签收记录',
      record: '签收明细 RC-20261202-01-01-2',
      sources: [
        {
          system: 'WMS',
          recordId: 'RCPT/RC-20261202-01-01-2',
          occurredAt: '2026-12-02T03:26:00.000Z',
          ingestedAt: '2026-12-02T03:27:00.000Z',
        },
      ],
      fields: [{ label: '实收数量', value: '55 套' }],
    },
  ],
};

/** 09:45 时点：只有提货侧记录，到厂和签收凭证还没有。 */
const earlyReply = {
  conversationId: 'conv-test-2',
  outcome: 'verified',
  asOf: '2026-12-02T09:45:00+08:00',
  timeZone: 'Asia/Shanghai',
  message:
    '截至 09:45，最早晚点的环节是提货签到：约定 07:20，实际 07:52，晚 32 分钟 [c4/0]。\n要求 09:40 至 10:00 到厂，这个时点还没有到厂签到和仓库签收记录 [c4/0]。',
  evidence: [
    {
      ref: 'c4/0',
      title: '追查要货明细晚点环节',
      record: '运单明细 WL-20261202-01-01',
      sources: [
        {
          system: 'TMS_APP',
          recordId: 'APP/EV-20261202-01-1-01',
          occurredAt: '2026-12-01T23:52:00.000Z',
          ingestedAt: '2026-12-01T23:53:00.000Z',
        },
      ],
      fields: [{ label: '缺失的业务记录', value: '到厂签到、仓库签收' }],
    },
  ],
};

const delayExample = starterQuestions.find(example => example.function === 'ExplainShipmentDelay')!;
const question1 = delayExample.question;
const question2 = '这批料后来几点收齐的？';

async function openAgent(page: Page) {
  await page.goto('/p/workspace/assistant');
  await expect(page.getByRole('heading', { name: 'Ontology Agent', level: 1 })).toBeVisible();
}

const input = (page: Page) => page.getByRole('textbox', { name: '问题' });
const panel = (page: Page) => page.locator('#assistant-evidence');
const turn = (page: Page, n: number) => page.locator(`.assistant-turn[data-turn="${n}"]`);

async function setHistory(page: Page, value: string) {
  await page.getByRole('combobox', { name: '查询时点' }).selectOption('history');
  await page.getByLabel('历史查询时点（北京时间）').fill(value);
}

test('问候作为普通对话显示，同一会话接着查业务凭证', async ({ page }) => {
  await openAgent(page);
  const bodies = await mockChat(page, [
    { reply: { ...delayReply, outcome: 'conversation', message: '你好！', evidence: [], steps: [] } },
    { reply: receiptReply },
  ]);
  await input(page).fill('你好');
  await input(page).press('Enter');
  const first = turn(page, 1);
  await expect(first.locator('.answer-status strong')).toHaveText('对话');
  await expect(first.locator('.answer-text')).toHaveText('你好！');
  await expect(first.locator('.answer-footer, .answer-note')).toHaveCount(0);
  await input(page).fill(question2);
  await input(page).press('Enter');
  await expect(turn(page, 2).locator('.answer-status strong')).toHaveText('已核实');
  expect(bodies[1].conversationId).toBe(delayReply.conversationId);
});

test('从导航进入，按历史时点提问、连续追问，两轮凭证各自打开', async ({ page }, testInfo) => {
  await page.route('**/api/v1/profiles/workspace/agent/examples', route =>
    route.fulfill({ json: { data: starterQuestions.map(({ label, question }) => ({ label, question })) } }),
  );
  await page.goto('/p/workspace/home');
  const nav = page.getByRole('navigation', { name: '平台导航' });
  await nav.getByRole('link', { name: 'Ontology Agent' }).click();
  await expect(page).toHaveURL(/\/p\/workspace\/assistant$/);
  await expect(page.getByRole('heading', { name: 'Ontology Agent', level: 1 })).toBeVisible();

  // 空白会话：输入框可见，四个示例各演示一类问题，时点默认当前时间。
  await expect(input(page)).toBeVisible();
  const examples = page.locator('.assistant-examples').getByRole('button');
  await expect(examples).toHaveText(['查收货进度', '查晚点原因', '看供应商准时', '查少货补发']);
  await expect(page.getByRole('combobox', { name: '查询时点' })).toHaveValue('now');
  await page.screenshot({ path: testInfo.outputPath('01-empty.png') });

  // 选历史时点时默认填现在，不是演示日期。
  await page.getByRole('combobox', { name: '查询时点' }).selectOption('history');
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  await expect(page.getByLabel('历史查询时点（北京时间）')).toHaveValue(new RegExp('^' + today + 'T\\d\\d:\\d\\d'));
  await page.getByLabel('历史查询时点（北京时间）').fill('2026-12-02T14:00');

  const first = gate();
  const bodies = await mockChat(page, [{ reply: delayReply, gate: first.promise }, { reply: receiptReply }]);
  await page.getByRole('button', { name: delayExample.label, exact: true }).click();
  await expect(input(page)).toHaveValue(question1);
  await expect(input(page)).toBeFocused();
  await input(page).press('Enter');

  // 查询中：显示等待，换成停止按钮；再按 Enter 不会重复发送。
  await expect(turn(page, 1).locator('.answer-pending')).toContainText('正在查询平台记录');
  await expect(page.getByRole('button', { name: '停止' })).toBeVisible();
  await expect(input(page)).toHaveValue('');
  await input(page).fill(question2);
  await input(page).press('Enter');
  await expect(page.locator('.composer-notice')).toHaveText('上一问还在查询，回答后再发送');
  await page.screenshot({ path: testInfo.outputPath('02-pending.png') });
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toEqual({ question: question1, asOf: '2026-12-02T14:00:00+08:00', timeZone: 'Asia/Shanghai' });
  first.release();

  // 第一轮：结论、时点、引用。
  const answer1 = turn(page, 1).locator('.answer');
  await expect(answer1.locator('.answer-status')).toHaveText(/已核实\s*截至 2026\/12\/02 14:00 北京时间/);
  await expect(answer1).toContainText('晚 32 分钟');
  await expect(turn(page, 1).locator('.turn-question small')).toHaveText('按 2026/12/02 14:00 查询（北京时间）');
  await answer1.getByRole('button', { name: '查看第 1 轮凭证 c6/0' }).click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).toContainText('第 1 轮回答');
  await expect(panel(page)).toContainText('TMS_APP');
  await expect(panel(page)).toContainText('APP/EV-20261202-01-1-01');
  await expect(panel(page)).toContainText('发生时间2026/12/02 07:52');
  await expect(panel(page)).toContainText('同步时间2026/12/02 07:53');
  await page.screenshot({ path: testInfo.outputPath('03-turn1-evidence.png') });

  // 追问沿用会话和时点。
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(turn(page, 2).locator('.answer-status')).toContainText('已核实');
  expect(bodies[1]).toEqual({
    question: question2,
    conversationId: 'conv-test-1',
    asOf: '2026-12-02T14:00:00+08:00',
    timeZone: 'Asia/Shanghai',
  });

  // 两轮都有 c4/0，各自打开自己的凭证。
  const answer2 = turn(page, 2).locator('.answer');
  await expect(answer2).toContainText('10:50 签收 55 套');
  await answer2.getByRole('button', { name: '查看第 2 轮凭证 c4/0' }).click();
  await expect(panel(page)).toContainText('第 2 轮回答');
  await expect(panel(page)).toContainText('WMS');
  await expect(panel(page)).toContainText('RCPT/RC-20261202-01-01-1');
  await expect(panel(page)).toContainText('发生时间2026/12/02 10:50');
  await expect(panel(page)).not.toContainText('TMS_APP');
  await page.screenshot({ path: testInfo.outputPath('04-turn2-evidence.png') });

  const chip1 = answer1.getByRole('button', { name: '查看第 1 轮凭证 c4/0' }).first();
  await chip1.click();
  await expect(panel(page)).toContainText('第 1 轮回答');
  await expect(panel(page)).toContainText('运单明细 WL-20261202-01-01');
  await expect(panel(page)).toContainText('ERP');
  await expect(panel(page)).toContainText('接口没有提供这条记录的时间');
  await expect(panel(page)).not.toContainText('WMS');

  // 键盘：Esc 关闭，焦点回到引用号；Enter 也能打开。
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(chip1).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel(page)).toContainText('运单明细 WL-20261202-01-01');

  // 整轮凭证：第二轮两条签收各 55 套。
  await answer2.getByRole('button', { name: '凭证 2 条' }).click();
  await expect(panel(page).locator('.evidence-card')).toHaveCount(2);
  await expect(panel(page)).toContainText('发生时间2026/12/02 11:26');
  await expect(panel(page).locator('.evidence-fields').first()).toContainText('55 套');

  // 查询过程折叠成一行，展开后看到每一步。
  await turn(page, 1).getByText(/查询过程 · 3 步/).click();
  await expect(turn(page, 1).locator('.answer-steps li')).toHaveCount(3);

  // 离开页面再回来，对话还在，可以接着问。
  await nav.getByRole('link', { name: '概览' }).click();
  await nav.getByRole('link', { name: 'Ontology Agent' }).click();
  await expect(turn(page, 2).locator('.answer')).toContainText('11:26 收齐');
  await expect(page.getByLabel('历史查询时点（北京时间）')).toHaveValue('2026-12-02T14:00');
});

test('新建对话后按 09:45 查询；旧请求晚到不进新对话；输入法与换行', async ({ page }, testInfo) => {
  await openAgent(page);
  const late = gate();
  const bodies = await mockChat(page, [{ reply: delayReply, gate: late.promise }, { reply: earlyReply }]);

  // 中文输入法组字时按 Enter 只上屏，不发送；Shift+Enter 换行。
  await input(page).fill('一厂 车门线束');
  await input(page).dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await input(page).press('Shift+Enter');
  await input(page).pressSequentially('最早在哪里晚了？');
  await expect(input(page)).toHaveValue('一厂 车门线束\n最早在哪里晚了？');
  expect(bodies).toHaveLength(0);

  await input(page).press('Enter');
  await expect(turn(page, 1).locator('.answer-pending')).toBeVisible();
  expect(bodies[0]).toEqual({ question: '一厂 车门线束\n最早在哪里晚了？', timeZone: 'Asia/Shanghai' });

  // 回答还没到就新建对话：旧回答到达后不出现。
  await page.getByRole('button', { name: '新建对话' }).click();
  await expect(page.locator('.assistant-turn')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: '查询时点' })).toHaveValue('now');
  late.release();
  await page.waitForTimeout(300);
  await expect(page.locator('.assistant-turn')).toHaveCount(0);
  await expect(page.getByText('晚 32 分钟')).toHaveCount(0);

  await setHistory(page, '2026-12-02T09:45');
  await input(page).fill(question1);
  await input(page).press('Enter');
  const answer = turn(page, 1).locator('.answer');
  await expect(answer.locator('.answer-status')).toHaveText(/截至 2026\/12\/02 09:45 北京时间/);
  expect(bodies[1]).toEqual({ question: question1, asOf: '2026-12-02T09:45:00+08:00', timeZone: 'Asia/Shanghai' });
  await expect(answer).toContainText('还没有到厂签到和仓库签收记录');
  await answer.getByRole('button', { name: '查看第 1 轮凭证 c4/0' }).first().click();
  await expect(panel(page)).toContainText('TMS_APP');
  await expect(panel(page)).toContainText('到厂签到、仓库签收');
  await expect(panel(page)).not.toContainText('WMS');
  await expect(answer.getByRole('button', { name: /c6\/4/ })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('05-early.png') });
});

test('需要补充条件、未能核实、无权限和接口不可用', async ({ page }, testInfo) => {
  await openAgent(page);
  const bodies = await mockChat(page, [
    {
      reply: {
        conversationId: 'conv-test-3',
        outcome: 'clarification',
        asOf: '2026-12-02T14:00:00+08:00',
        message: '请指定要查的对象，可以给出名称或主键。',
        evidence: [],
        candidates: [
          { index: 1, label: '车门线束（左）', detail: 'RL-20261202-001' },
          { index: 2, label: '车门线束（右）', detail: 'RL-20261202-002' },
        ],
      },
    },
    {
      reply: {
        conversationId: 'conv-test-3',
        outcome: 'unverified',
        asOf: '2026-12-02T14:00:00+08:00',
        message: '未得到可核实的答案。',
        evidence: [],
      },
    },
    { status: 403, error: { code: 'OPERATION_FORBIDDEN', message: 'forbidden' } },
    { status: 503, error: { code: 'AGENT_UNAVAILABLE', message: 'agent offline' } },
    { abort: true },
  ]);

  await input(page).fill('车门线束最早在哪里晚了？');
  await input(page).press('Enter');
  const first = turn(page, 1).locator('.answer');
  await expect(first.locator('.answer-status')).toContainText('需要补充条件');
  await first.getByRole('button', { name: '选第 2 个：车门线束（右）' }).click();
  expect(bodies[1]).toMatchObject({ question: '第2个', conversationId: 'conv-test-3' });
  await expect(turn(page, 2).locator('.answer-status')).toContainText('未能核实');
  await expect(turn(page, 2)).toContainText('这次没有可以核实的结论');
  await expect(first.getByRole('button', { name: /^选第/ }).first()).toBeDisabled();

  await input(page).fill('收货差异是多少？');
  await input(page).press('Enter');
  await expect(turn(page, 3).getByRole('alert')).toContainText('没有使用 Ontology Agent 的权限');
  await expect(input(page)).toHaveValue('收货差异是多少？');
  await expect(turn(page, 3)).toContainText('问题已保留在输入框');
  await page.screenshot({ path: testInfo.outputPath('06-permission.png') });

  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(turn(page, 4).getByRole('alert')).toContainText('Agent 服务暂不可用');
  await expect(input(page)).toHaveValue('收货差异是多少？');
  await input(page).fill('');
  await turn(page, 4).getByRole('button', { name: '重新发送' }).click();
  await expect(turn(page, 4).getByRole('alert')).toContainText('Agent 服务暂不可用');
  expect(bodies).toHaveLength(5);
  expect(bodies[4]).toMatchObject({ question: '收货差异是多少？', conversationId: 'conv-test-3' });
  await expect(input(page)).toHaveValue('收货差异是多少？');
});

test('停止后保留问题，空档案的真实聊天接口拒绝越范围查询', async ({ page }, testInfo) => {
  const starters = page.waitForResponse(reply => reply.url().endsWith('/agent/examples'));
  await openAgent(page);
  expect((await (await starters).json()).data).toEqual([]);
  await expect(page.locator('.assistant-examples')).toHaveCount(0);
  const hold = gate();
  const bodies = await mockChat(page, [{ reply: delayReply, gate: hold.promise }]);
  await input(page).fill(question1);
  await input(page).press('Enter');
  await page.getByRole('button', { name: '停止' }).click();
  await expect(turn(page, 1)).toContainText('已停止。问题已放回输入框。');
  await expect(input(page)).toHaveValue(question1);
  // 停止按钮切回提交按钮时，同一次点击不能触发浏览器的默认表单提交。
  await expect(page.locator('.assistant-turn')).toHaveCount(1);
  expect(bodies).toHaveLength(1);
  hold.release();

  // 测试档案没有已发布的消费范围，服务应在启动模型调用前拒绝请求。
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const response = page.waitForResponse(reply => reply.url().endsWith('/agent/chat/stream'));
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const real = await response;
  expect(real.status()).toBe(403);
  expect((await real.json()).error.code).toBe('AGENT_SCOPE_REQUIRED');
  await expect(turn(page, 2).getByRole('alert')).toBeVisible();
  await expect(input(page)).toHaveValue(question1);
  await page.screenshot({ path: testInfo.outputPath('07-real-endpoint.png') });
});

test('查询中逐步列出已完成的读取，答完收进查询过程', async ({ page }, testInfo) => {
  // route.fulfill 只能一次给完整个响应体，这里在页面里换掉 fetch，让进度帧先到、答复等测试放行再到。
  await page.addInitScript(reply => {
    const native = window.fetch.bind(window);
    const hold = window as unknown as { releaseReply?: () => void };
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.endsWith('/agent/chat/stream')) return native(input, init);
      const encoder = new TextEncoder();
      const frame = (event: string, data: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(frame('progress', { label: '查找工厂', summary: '一厂', failed: false }));
          controller.enqueue(frame('progress', { label: '查询要货明细', summary: '3 行', failed: false }));
          hold.releaseReply = () => {
            controller.enqueue(frame('reply', reply));
            controller.close();
          };
        },
      });
      return Promise.resolve(
        new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'X-Request-ID': 'req-stream-1' } }),
      );
    };
  }, delayReply);
  await openAgent(page);
  await input(page).fill(question1);
  await input(page).press('Enter');

  const live = turn(page, 1).locator('.answer-pending');
  await expect(live.getByRole('status')).toContainText('已完成 2 步');
  await expect(live.locator('.answer-steps li')).toHaveText([/查找工厂\s*一厂/, /查询要货明细\s*3 行/]);
  await page.screenshot({ path: testInfo.outputPath('08-live-progress.png') });

  await page.evaluate(() => (window as unknown as { releaseReply: () => void }).releaseReply());
  await expect(turn(page, 1).locator('.answer-pending')).toHaveCount(0);
  await expect(turn(page, 1).locator('.answer-text')).toContainText('最早晚点的环节是提货签到');
  await expect(turn(page, 1).locator('.answer-steps summary')).toContainText('查询过程');
});

test('答复带建议行动时给出平台表单入口，提醒还要补齐的参数', async ({ page }, testInfo) => {
  await mockChat(page, [
    {
      reply: {
        ...delayReply,
        action: {
          label: '更新预计到厂时间',
          actionType: 'ReportDeliveryEta',
          href: '/p/workspace/actions?action=ReportDeliveryEta&p.stop=STOP-D',
          unprefilled: ['reason'],
        },
      },
    },
  ]);
  await openAgent(page);
  await input(page).fill(question1);
  await input(page).press('Enter');
  const action = turn(page, 1).getByRole('group', { name: '建议操作：更新预计到厂时间' });
  await expect(action).toContainText('还有 1 项参数需要在表单里补齐');
  await expect(action.getByRole('button', { name: '在平台核对并提交' })).toHaveAttribute(
    'href',
    '/p/workspace/actions?action=ReportDeliveryEta&p.stop=STOP-D',
  );
  await page.screenshot({ path: testInfo.outputPath('09-action-handoff.png') });
});

test('回答分开显示结论、定位说明和查询明细，三处的引用号都能打开凭证', async ({ page }) => {
  await openAgent(page);
  const reply = {
    ...delayReply,
    message: '最早晚点的环节是提货签到，晚 32 分钟 [c4/0]。',
    basis: '按一厂车门线束的要货明细查 [c4/0]。',
    details: '查询明细可查看现场作业记录 [c6]。',
  };
  await mockChat(page, [{ reply }]);
  await input(page).fill(question1);
  await input(page).press('Enter');
  const answer = turn(page, 1);
  await expect(answer.locator('.answer-text')).toHaveText('最早晚点的环节是提货签到，晚 32 分钟 c4/0。');
  await expect(answer.locator('.answer-basis p')).toHaveText(['按一厂车门线束的要货明细查 c4/0。', '查询明细可查看现场作业记录 c6。']);
  await answer.locator('.answer-basis').getByRole('button', { name: '查看第 1 轮凭证 c6' }).click();
  await expect(panel(page).getByText('作业记录号 EV-20261202-01-2-01')).toBeVisible();
});

/** 一轮回放：预检索一次，两次模型请求之间同批并行查了 c2、c3，最后交卷通过。 */
function traceSpan(
  spanId: string,
  parentSpanId: string | null,
  name: string,
  source: 'platform' | 'agent',
  start: number,
  duration: number,
  attributes: Record<string, unknown> = {},
) {
  const kind = name.startsWith('POST') ? 'SERVER' : name.startsWith('chat') ? 'CLIENT' : 'INTERNAL';
  return {
    traceId: 'trace-test',
    spanId,
    parentSpanId,
    name,
    kind: source === 'platform' && name.startsWith('execute_tool') ? 'SERVER' : kind,
    startTimeMs: 1_796_446_290_000 + start,
    durationMs: duration,
    source,
    status: 'ok',
    errorCode: null,
    attributes,
  };
}
const tool = (name: string, call?: string, rows?: number) => ({
  'gen_ai.operation.name': 'execute_tool',
  'gen_ai.tool.name': name,
  ...(call ? { 'ontology.callId': call } : {}),
  ...(rows === undefined ? {} : { 'ontology.rowCount': rows, 'ontology.requestId': `mcp-${call}` }),
});
const chatSpan = (input: number, output: number) => ({
  'gen_ai.operation.name': 'chat',
  'gen_ai.request.model': 'deepseek/deepseek-flash',
  'gen_ai.response.model': 'deepseek-flash',
  'gen_ai.usage.input_tokens': input,
  'gen_ai.usage.output_tokens': output,
});
const invoke = { 'gen_ai.operation.name': 'invoke_agent' };
const traceFixture = {
  traceId: 'trace-test',
  receiptId: 'receipt-test-1',
  spans: [
    traceSpan('root', null, 'POST /agent/chat/stream', 'platform', 0, 2400),
    traceSpan('invoke', 'root', 'invoke_agent ontology-agent', 'platform', 50, 2300, invoke),
    traceSpan('agent', 'invoke', 'invoke_agent ontology-agent', 'agent', 600, 1700, {
      ...invoke,
      'ontology.verification.result': 'verified',
    }),
    traceSpan('read', 'agent', 'execute_tool describe_ontology', 'platform', 700, 40, tool('describe_ontology', 'c1', 21)),
    traceSpan('chat1', 'agent', 'chat deepseek-flash', 'agent', 760, 740, chatSpan(4677, 56)),
    traceSpan('t2', 'agent', 'execute_tool search_objects', 'agent', 1510, 260, tool('search_objects', 'c2', 1)),
    traceSpan('t3', 'agent', 'execute_tool fn_TraceInboundDelay', 'agent', 1512, 268, tool('fn_TraceInboundDelay', 'c3', 1)),
    traceSpan('p2', 't2', 'execute_tool search_objects', 'platform', 1570, 190, tool('search_objects', 'c2', 1)),
    traceSpan('p3', 't3', 'execute_tool fn_TraceInboundDelay', 'platform', 1610, 160, tool('fn_TraceInboundDelay', 'c3', 1)),
    traceSpan('chat2', 'agent', 'chat deepseek-flash', 'agent', 1790, 410, chatSpan(4930, 45)),
    traceSpan('submit', 'agent', 'execute_tool submit_answer', 'agent', 2210, 5, {
      ...tool('submit_answer'),
      'ontology.verification.result': 'accepted',
      'ontology.verification.reasonCodes': [],
    }),
  ],
};
const tracePath = '**/api/v1/profiles/workspace/agent/receipts/*/trace';

test('回答可以打开回放：按时间线看模型请求和工具调用，引用号定位到产生记录的那次查询', async ({ page }, testInfo) => {
  await openAgent(page);
  await page.route(tracePath, route => route.fulfill({ json: { data: traceFixture, requestId: 'req-trace' } }));
  const reply = {
    ...delayReply,
    receiptId: 'receipt-test-1',
    message: '提货签到晚 32 分钟 [c3/0]，打卡记录 [c2/0]。',
    evidence: [
      { ...delayReply.evidence[1], ref: 'c2/0' },
      { ...delayReply.evidence[0], ref: 'c3/0' },
    ],
  };
  await mockChat(page, [{ reply }]);
  await input(page).fill(question1);
  await input(page).press('Enter');
  const answer = turn(page, 1);
  await answer.getByRole('button', { name: '打开第 1 轮回答的回放' }).click();

  // 外层的接口和 invoke_agent 只算进总用时；每次模型请求、工具调用各占一行。
  const replay = panel(page);
  await expect(replay.getByRole('heading', { name: '回放' })).toBeVisible();
  await expect(replay.locator('.replay-summary')).toContainText('2.40 秒');
  await expect(replay.locator('.replay-counts')).toHaveText('模型请求 2 次 · 工具调用 2 次 · 预检索 1 次');
  await expect(replay.getByRole('list', { name: '调用时间线' }).locator('.replay-row-label')).toHaveText([
    'c1预检索 · 读取本体目录',
    '模型请求 · deepseek-flash',
    'c2搜索对象',
    // 业务函数的工具名是 fn_TraceInboundDelay，显示成这次调用返回行的标题。
    'c3追查要货明细晚点环节',
    '模型请求 · deepseek-flash',
    '提交答复 · 通过',
  ]);

  // 回放开着时点引用号，展开产生这行记录的调用，并能回到凭证。
  await answer.getByRole('button', { name: '查看第 1 轮凭证 c3/0' }).click();
  const c3 = replay.locator('.replay-row.is-target');
  await expect(c3.locator('.replay-row-head')).toHaveAttribute('aria-expanded', 'true');
  await expect(c3.locator('.replay-details')).toContainText('mcp-c3');
  await expect(c3.locator('.replay-cited code')).toHaveText('c3/0');
  await page.screenshot({ path: testInfo.outputPath('06-replay.png') });
  await c3.getByRole('button', { name: '查看凭证' }).click();
  await expect(panel(page).getByRole('heading', { name: '凭证 c3/0' })).toBeVisible();
  await panel(page).getByRole('button', { name: '在回放中查看这次查询' }).click();
  await expect(panel(page).locator('.replay-row.is-target .replay-row-label')).toHaveText('c3追查要货明细晚点环节');
});

test('没有开启追踪时，回放说明原因', async ({ page }) => {
  await openAgent(page);
  await page.route(tracePath, route =>
    route.fulfill({ status: 404, json: { error: { code: 'TRACE_UNAVAILABLE', message: '未开启追踪' }, requestId: 'r' } }),
  );
  await mockChat(page, [{ reply: { ...delayReply, receiptId: 'receipt-test-2' } }]);
  await input(page).fill(question1);
  await input(page).press('Enter');
  await turn(page, 1).getByRole('button', { name: '打开第 1 轮回答的回放' }).click();
  await expect(panel(page).getByRole('alert')).toHaveText(
    '这个平台没有开启问答追踪。部署方设置 ONTOLOGY_TRACE_DIR 后，新的回答才有回放。',
  );
});

const conversationsPath = '**/api/v1/profiles/workspace/agent/conversations**';

test('对话栏列出旧对话：打开后接着问、每轮可回放；删除和过期都有说明', async ({ page }, testInfo) => {
  const day = 86_400_000;
  const at = (ago: number) => new Date(Date.now() - ago).toISOString();
  const summary = (id: string, title: string, ago: number) => ({
    conversationId: id,
    title,
    createdAt: at(ago),
    updatedAt: at(ago),
    turnCount: 1,
  });
  let saved = [
    summary('conv-old-1', '一厂车门线束最早在哪晚了', 60_000),
    summary('conv-old-2', '瑞联这周的准时率', 3 * day),
    summary('conv-old-3', '上个月补送的原因', 20 * day),
  ];
  const removed: string[] = [];
  await page.route(conversationsPath, async route => {
    const request = route.request();
    const id = new URL(request.url()).pathname.split('/conversations/')[1];
    if (!id) return route.fulfill({ json: { data: { items: saved, nextCursor: null }, requestId: 'req-list' } });
    if (request.method() === 'DELETE') {
      removed.push(id);
      saved = saved.filter(item => item.conversationId !== id);
      return route.fulfill({ json: { data: { deleted: true }, requestId: 'req-delete' } });
    }
    if (id !== 'conv-old-1') {
      saved = saved.filter(item => item.conversationId !== id);
      return route.fulfill({
        status: 404,
        json: { error: { code: 'AGENT_CONVERSATION_GONE', message: '对话不存在' }, requestId: 'req-gone' },
      });
    }
    const reply = { ...delayReply, conversationId: id, receiptId: 'receipt-old-1' };
    const turns = [
      {
        question: question1,
        status: 'answered',
        startedAt: '2026-12-02T14:00:05+08:00',
        durationMs: 18_200,
        receiptId: 'receipt-old-1',
        requestId: 'req-old-1',
        reply,
      },
    ];
    return route.fulfill({ json: { data: { ...saved[0], turns }, requestId: 'req-detail' } });
  });
  await openAgent(page);

  const rail = page.getByRole('navigation', { name: '对话记录' });
  await expect(rail.getByRole('region', { name: '今天' })).toContainText('一厂车门线束最早在哪晚了');
  await expect(rail.getByRole('region', { name: '近 7 天' })).toContainText('瑞联这周的准时率');
  await expect(rail.getByRole('region', { name: '更早' })).toContainText('上个月补送的原因');

  // 打开旧对话：问题、答复和提问时间都回来，追问沿用这段对话，不带时点。
  await rail.getByRole('button', { name: '打开对话：一厂车门线束最早在哪晚了' }).click();
  const first = turn(page, 1);
  await expect(first.locator('.turn-question small')).toHaveText('提问于 2026/12/02 14:00');
  await expect(first.locator('.answer-text')).toContainText('晚 32 分钟');
  await expect(first.getByRole('button', { name: '打开第 1 轮回答的回放' })).toBeVisible();
  await expect(rail.locator('[aria-current="true"]')).toHaveAccessibleName('打开对话：一厂车门线束最早在哪晚了');
  const bodies = await mockChat(page, [{ reply: { ...receiptReply, conversationId: 'conv-old-1' } }]);
  await input(page).fill(question2);
  await input(page).press('Enter');
  await expect(turn(page, 2).locator('.answer-status strong')).toHaveText('已核实');
  expect(bodies[0]).toMatchObject({ question: question2, conversationId: 'conv-old-1' });
  expect(bodies[0].asOf).toBeUndefined();
  await expect(turn(page, 2).locator('.turn-question small')).toHaveText('沿用这段对话的查询时点');
  await page.screenshot({ path: testInfo.outputPath('09-rail.png') });

  // 删除要先确认；已过期的对话打开时说明原因，并从列表里去掉。
  await rail.getByRole('button', { name: '删除对话：瑞联这周的准时率' }).click();
  const dialog = page.getByRole('dialog', { name: '删除对话' });
  await expect(dialog).toContainText('删除「瑞联这周的准时率」？删除后不能恢复。');
  await dialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(removed).toEqual(['conv-old-2']);
  await expect(rail.getByText('瑞联这周的准时率')).toHaveCount(0);
  await rail.getByRole('button', { name: '打开对话：上个月补送的原因' }).click();
  await expect(rail.getByRole('status')).toHaveText('这段对话已删除或过期。');
  await expect(rail.getByText('上个月补送的原因')).toHaveCount(0);
  await expect(turn(page, 2)).toBeVisible();

  // 收起后只留展开和新建两个按钮。
  await rail.getByRole('button', { name: '收起对话记录' }).click();
  await expect(rail).toHaveClass(/is-collapsed/);
  await expect(rail.getByRole('button', { name: '新建对话' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('10-rail-collapsed.png') });
  await rail.getByRole('button', { name: '新建对话' }).click();
  await expect(page.locator('.assistant-turn')).toHaveCount(0);
});
