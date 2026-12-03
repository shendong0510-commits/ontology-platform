import { expect, test, type Locator } from '@playwright/test';

const width = async (locator: Locator) => (await locator.boundingBox())?.width ?? 0;
const left = async (locator: Locator) => (await locator.boundingBox())?.x ?? 0;

test('左栏收起成图标栏：名称在提示里，刷新后保持，Ctrl+B 切回', async ({ page }, testInfo) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/p\/workspace\/home$/);
  const nav = page.getByRole('navigation', { name: '平台导航' });
  const objects = nav.getByRole('link', { name: /^对象类型/ });
  const icon = objects.locator('.bp6-icon');
  const collapse = page.getByRole('button', { name: '收起侧边栏' });
  const expand = page.getByRole('button', { name: '展开侧边栏' });
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await expect(collapse).toHaveAttribute('aria-controls', 'platform-nav');
  // Blueprint 图标的路径是异步加载的，等画出来再量位置。
  await expect(icon.locator('svg')).toBeVisible();
  const iconBefore = await left(icon);
  const iconTop = (await icon.boundingBox())?.y;
  expect(iconBefore).toBeGreaterThan(0);

  // 开关的提示带快捷键。
  await collapse.hover();
  await expect(page.locator('.bp6-tooltip')).toContainText('收起侧边栏');
  await expect(page.locator('.bp6-tooltip')).toContainText('Ctrl B');
  await collapse.click();
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(() => width(nav)).toBe(50);

  // 图标横竖位置都不动；链接仍按名称可找到，18 个目的地一个不少。
  await expect(icon.locator('svg')).toBeVisible();
  await expect.poll(() => left(icon)).toBeCloseTo(iconBefore, 0);
  expect((await icon.boundingBox())?.y).toBe(iconTop);
  await expect(nav.getByRole('link')).toHaveCount(18);
  expect(await width(objects)).toBeLessThanOrEqual(34);

  // 鼠标悬停和键盘聚焦都能看到名称。
  // 按文字找提示：开关自己的提示可能还在淡出。
  await objects.hover();
  await expect(page.locator('.bp6-tooltip', { hasText: '对象类型' })).toBeVisible();
  await page.mouse.move(720, 450);
  await expect(page.locator('.bp6-tooltip')).toHaveCount(0);
  await page.locator('.identity-button').focus();
  await page.keyboard.press('Tab');
  await expect(nav.getByRole('link', { name: '概览' })).toBeFocused();
  await expect(page.locator('.bp6-tooltip', { hasText: '概览' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('01-collapsed-home.png') });

  // 收起状态下照常导航，当前页仍有标记；刷新后保持收起。
  await objects.click();
  await expect(page.locator('main h1').first()).toContainText('对象类型');
  await expect(objects).toHaveAttribute('aria-current', 'page');
  await page.reload();
  await expect(expand).toBeVisible();
  await expect.poll(() => width(nav)).toBe(50);

  // 在 Ontology Agent 输入框里按 Ctrl+B 也能切换，已输入的文字不受影响。
  await nav.getByRole('link', { name: 'Ontology Agent' }).click();
  const composer = page.locator('main textarea');
  await composer.fill('今天哪些到货单还没收货？');
  await page.screenshot({ path: testInfo.outputPath('02-collapsed-agent.png') });
  await composer.press('Control+b');
  await expect(collapse).toBeVisible();
  await expect.poll(() => width(nav)).toBe(216);
  await expect(composer).toHaveValue('今天哪些到货单还没收货？');
  await expect(composer).toBeFocused();
  expect(await page.evaluate(() => localStorage.getItem('ontology.sidebar.collapsed'))).toBe('false');
  await page.screenshot({ path: testInfo.outputPath('03-expanded-agent.png') });

  // 展开后提示不再出现，名称直接显示。
  await objects.hover();
  await expect(objects).toContainText('对象类型');
  await page.waitForTimeout(300);
  await expect(page.locator('.bp6-tooltip')).toHaveCount(0);
});
