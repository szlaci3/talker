// Run against the local Vite build with Playwright available on NODE_PATH.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');

function luminance(rgb) {
  const [r, g, b] = rgb.map(n => n / 255)
    .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}

function contrast(foreground, background) {
  const a = luminance(foreground), b = luminance(background);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}

async function checkAppearance(page) {
  const style = (selector, property) => page.locator(selector).evaluate(
    (element, key) => getComputedStyle(element)[key], property);
  const background = selector => style(selector, 'backgroundColor');
  async function readable(selector) {
    // Sample the composited backdrop, including translucent glass and artwork.
    const image = await page.locator(selector).screenshot({
      style: '* { -webkit-text-fill-color: transparent !important; text-shadow: none !important }',
    });
    const [text, ...fills] = await page.locator(selector).evaluate(async (element, png) => {
      const bitmap = await createImageBitmap(await (await fetch(png)).blob());
      const ctx = document.createElement('canvas').getContext('2d');
      // Sample behind the label text, not a nested control such as the Theme select.
      const range = document.createRange();
      range.selectNodeContents(element.firstChild);
      const box = element.getBoundingClientRect();
      // The selected native option has no independent text rectangle.
      const text = range.getClientRects()[0] ?? box;
      const y = Math.floor(text.top - box.top + text.height / 2);
      for (const [i, fraction] of [.2, .5, .8].entries()) {
        const x = Math.floor(text.left - box.left + text.width * fraction);
        ctx.drawImage(bitmap, x, y, 1, 1, i + 1, 0, 1, 1);
      }
      ctx.fillStyle = getComputedStyle(element).color;
      ctx.fillRect(0, 0, 1, 1);
      return [0, 1, 2, 3].map(x => Array.from(ctx.getImageData(x, 0, 1, 1).data));
    }, 'data:image/png;base64,' + image.toString('base64'));
    for (const fill of fills) assert(contrast(text, fill) >= 4.5, `${selector}: ${text} on ${fill}`);
    return fills;
  }
  async function change(target, color) {
    await page.getByLabel('Color target').selectOption(target);
    await page.getByLabel('Color value').fill(color);
  }
  const reset = page.getByRole('button', { name: 'Reset appearance' });
  await page.locator('summary').click();
  const forest = await style('.shell', 'backgroundImage');
  await change('pageBackground', '#ffffff');
  assert.notEqual(await style('.shell', 'backgroundImage'), forest);
  for (const selector of ['.status-row', '.footnote']) {
    assert.equal(await background(selector), 'rgb(255, 255, 255)');
    assert.equal(await style(selector, 'textShadow'), 'none');
  }
  await readable('.speech-service');
  await readable('.webmcp-status .desktop-status');
  await readable('.footnote');
  await readable('.welcome p');
  await change('headerBackground', '#ffffff');
  assert.equal(await background('header'), 'rgb(255, 255, 255)');
  await readable('.theme');
  await readable('.theme select');
  await reset.click();
  assert.equal(await style('.shell', 'backgroundImage'), forest);

  const theme = page.getByRole('combobox', { name: 'Theme' });
  await theme.selectOption('light');
  await page.reload();
  assert.equal(await theme.inputValue(), 'light');
  const draft = page.getByRole('textbox', { name: 'Message' });
  await draft.fill('Hi. Tell me a fun fact about ants in 21 words.');
  await draft.press('Enter');
  await page.locator('.assistant p').waitFor();
  await draft.fill('A new draft');
  for (const selector of ['.theme', '.user .content', '.assistant p', '.composer-preview-content']) {
    const fills = await readable(selector);
    assert(fills.every(fill => luminance(fill) > .5), `Expected a light surface behind ${selector}`);
  }
  await readable('.assistant a');
  await page.locator('summary').click();
  await reset.click();
  assert.equal(await theme.inputValue(), 'system');
  assert.equal(await style('.shell', 'backgroundImage'), forest);
  const glass = () => Promise.all(['.assistant', '.user', '.composer'].map(
    selector => style(selector, 'backgroundImage')));
  const original = await glass();
  assert(original.every(fill => fill.includes('gradient')));
  const userFill = await background('.user');
  for (const [color, rgb] of [['#ffffff', 'rgb(255, 255, 255)'], ['#aaddff', 'rgb(170, 221, 255)']]) {
    await change('messageBackground', color);
    assert.equal(await background('.assistant'), rgb);
    assert.equal(await style('.assistant p', 'textShadow'), 'none');
    assert.equal(await background('.user'), userFill);
    await readable('.assistant p');
    await readable('.assistant a');
    await readable('.user .content');
    await readable('.theme');
  }
  await change('userMessageBackground', '#fdfafa');
  await change('composerBackground', '#123456');
  assert.equal(await background('.user'), 'rgb(253, 250, 250)');
  assert.equal(await background('.composer'), 'rgb(18, 52, 86)');
  await readable('.user .content');
  assert.deepEqual(await glass(), ['none', 'none', 'none']);
  await reset.click();
  assert.deepEqual(await glass(), original);

  // The previous light theme saved these foregrounds with a light-blue assistant card.
  await page.setViewportSize({ width: 960, height: 720 });
  await page.evaluate(() => localStorage.setItem('ui-colors', JSON.stringify({
    messageBackground: '#aaddff', primaryText: '#292925', mutedText: '#717171',
    composerText: '#292925', accent: '#357d6f',
  })));
  await page.reload();
  assert.equal(await background('.welcome'), 'rgb(170, 221, 255)');
  assert.equal(await style('.shell', 'backgroundImage'), forest);
  await readable('.speech-service');
  await readable('.webmcp-status .desktop-status');

  await page.locator('summary').click();
  await reset.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Appearance' }).click();
  await change('headerBackground', '#757575');
  assert.equal(await background('header'), 'rgb(117, 117, 117)');
  await readable('.theme select');
  await reset.click();
  await page.locator('summary').click();
  await page.getByRole('button', { name: 'Appearance' }).click();
}

async function checkDraft(page) {
  await page.setViewportSize({ width: 320, height: 640 });
  const draft = page.locator('textarea');
  await draft.fill('Long dictated words '.repeat(60));
  const initial = await draft.evaluate(e => parseFloat(e.style.height));
  await page.getByRole('button', { name: 'Appearance' }).click();
  for (let i = 0; i < 3; i++) await page.getByLabel('Increase text size').click();
  await page.getByRole('button', { name: 'Appearance' }).click();
  const measured = await draft.evaluate(e => parseFloat(e.style.height));
  assert(measured > initial);
  // Change only the available field width. No window resize or input event.
  await page.locator('.composer-field').evaluate(e => e.style.maxWidth = '155px');
  await page.waitForFunction(previous => parseFloat(document.querySelector('textarea').style.height) > previous, measured);
  const metrics = await draft.evaluate(e => {
    const preview = document.querySelector('.composer-preview');
    return {
      scale: getComputedStyle(document.documentElement).getPropertyValue('--scale'),
      field: e.getBoundingClientRect().toJSON(), preview: preview.getBoundingClientRect().toJSON(),
      content: e.scrollHeight, previewContent: preview.scrollHeight,
    };
  });
  assert.equal(metrics.scale, '1.3');
  assert.equal(metrics.field.height, 256);
  assert(metrics.content > metrics.field.height);
  assert.deepEqual(metrics.preview, metrics.field);
  assert.equal(metrics.previewContent, metrics.content);
  const { scrollTop, displacement } = await draft.evaluate(async e => {
    e.scrollTop = 90;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const origin = e.getBoundingClientRect().top + parseFloat(getComputedStyle(e).paddingTop);
    const content = document.querySelector('.composer-preview-content').getBoundingClientRect();
    return { scrollTop: e.scrollTop, displacement: origin - content.top };
  });
  assert.equal(scrollTop, 90);
  assert.equal(displacement, scrollTop);
}

async function run() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ colorScheme: 'light', serviceWorkers: 'block' });
    page.setDefaultTimeout(4000);
    const origin = 'http://127.0.0.1:5189';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && (url.pathname === '/' || /^\/assets\/[\w.-]+$/.test(url.pathname))) {
        return route.fulfill({ path: path.join(__dirname, '../dist', url.pathname === '/' ? 'index.html' : url.pathname) });
      }
      if (url.pathname === '/api/session') return route.fulfill({ json: {} });
      if (url.pathname === '/api/chat') {
        const delta = 'Ants can carry up to fifty times their own body weight and communicate using [chemical trails](#trails) to coordinate massive underground colonies.';
        return route.fulfill({ contentType: 'text/event-stream', body: `data: ${JSON.stringify({ delta })}\n\ndata: [DONE]\n\n` });
      }
      return route.abort();
    });
    await page.addInitScript(() => sessionStorage.setItem('chat-token', 'test-session-token'));
    await page.goto(origin);
    await checkAppearance(page);
    await checkDraft(page);
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
