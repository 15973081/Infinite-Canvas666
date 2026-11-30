const test = require('node:test');
const assert = require('node:assert/strict');
const {fixture} = require('./helpers/canvas-browser.cjs');

test('repeated notifications renew their deadline and overflow removes the oldest', async t => {
    const {page} = await fixture(t,'smart',false);
    const items = page.locator('#toast .canvas-toast');
    await page.evaluate(() => {
        CanvasToast.show('重复提示','info',40);
        CanvasToast.show('重复提示','info',3000);
    });
    await page.waitForTimeout(200);
    assert.deepEqual(await items.allTextContents(),['重复提示']);
    await page.evaluate(() => {
        for (const text of ['第二条','第三条','第四条','第五条']) CanvasToast.show(text);
    });
    assert.ok(await items.count() <= 3);
    await page.waitForFunction(() => document.querySelector('#toast').textContent === '第三条第四条第五条');
    assert.deepEqual(await items.allTextContents(),['第三条','第四条','第五条']);
    await page.waitForFunction(() => !document.querySelector('#toast').matches(':popover-open'));
});

test('the workbench and embedded canvas directory use the same notification region', async t => {
    const {page} = await fixture(t,'classic',false,{home:true,startPath:'/workspaces/local'});
    const frame = page.frames().find(frame => frame.url().includes('canvas-home'));
    await frame.evaluate(() => CanvasToast.show('画布提示'));
    await page.evaluate(() => CanvasToast.show('工作台提示'));
    assert.equal(await frame.locator('#toast').count(),0);
    assert.deepEqual(await page.locator('#toast .canvas-toast').allTextContents(),['画布提示','工作台提示']);
});
