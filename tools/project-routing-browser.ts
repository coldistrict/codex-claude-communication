// End-to-end project selection with deterministic providers; no model calls.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { createCollabServer } from '../packages/service/src/server.ts';
import { fixturePort } from '../packages/service/test/planning-fixture.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'collab-project-browser-')));
const project = join(root, 'Learning TypeScript');
mkdirSync(project);
writeFileSync(join(project, 'README.md'), '# Learning TypeScript\nCourse context.');
const evidence = resolve('artifacts/project-routing-2026-09-05');
mkdirSync(evidence, { recursive: true });
const destinations: string[] = [];
const options = {
  stateFile: join(root, 'events.sqlite'), uiDirectory: resolve('packages/ui/dist'),
  directoryPicker: async () => project,
  planning: { codexBinary: '/unused', portFactory: (_id: string, cwd: string) => { destinations.push(cwd); return fixturePort(); } },
};
let app = createCollabServer(options);
let address = await app.listen();
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(address.launchUrl);
  const goal = page.getByLabel('What would you like help answering, deciding, or planning?');
  const folder = page.getByLabel('Project or workspace', { exact: true });
  await page.getByRole("button",{name:"How Duet works"}).click();
  await expect(page.getByRole("dialog")).toContainText("Follow the review");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await goal.fill('Review my TypeScript learning plan.');
  await page.getByRole('button', { name: 'Choose folder…', exact: true }).click();
  await expect(folder).toHaveValue(project);
  await expect(page.locator('#workspace-help')).toContainText('Both providers use this folder.');
  await expect(page.locator('#workspace-help')).toContainText('shared as read-only context.');
  await page.screenshot({ path: join(evidence, 'project-picker.png'), fullPage: true });
  await page.getByRole('button', { name: 'Start collaboration', exact: true }).click();
  await page.getByText('Ready for your consideration', { exact: true }).waitFor();
  await expect(page.getByLabel('Collaboration project')).toContainText('Learning TypeScript');
  await expect(page.getByLabel('Collaboration project').locator('[title]')).toHaveAttribute('title', project);
  await expect(page.locator('.project-group')).toContainText('Learning TypeScript');
  assert.deepEqual(destinations, [project]);
  assert.equal(app.store.projection(app.store.listRunIds()[0]!).goal?.projectContext, project);
  assert.equal(readFileSync(join(project, 'README.md'), 'utf8'), '# Learning TypeScript\nCourse context.');

  // Reopening the app restores both the saved destination and recent choices.
  await app.close();
  app = createCollabServer(options);
  address = await app.listen();
  await page.goto(address.launchUrl);
  await expect(page.getByLabel('Collaboration project')).toContainText('Learning TypeScript');
  await page.getByRole('button', { name: 'New collaboration', exact: true }).click();
  const recent = page.getByLabel('Recent projects', { exact: true });
  await recent.selectOption(project);
  await expect(folder).toHaveValue(project);
  await goal.fill('Compare the next course options.');
  for (const width of [320, 390, 1360]) {
    await page.setViewportSize({ width, height: 1000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${width}px composer overflow: ${overflow}`);
    const axe = await new AxeBuilder({ page: page as any }).analyze();
    assert.deepEqual(axe.violations.filter(v => ['serious', 'critical'].includes(v.impact ?? '')), []);
  }
  await page.screenshot({ path: join(evidence, 'recent-project.png'), fullPage: true });
  await page.getByRole('button', { name: 'Start collaboration', exact: true }).click();
  await page.getByText('Ready for your consideration', { exact: true }).waitFor();
  assert.deepEqual(destinations, [project, project]);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 1);
  await page.screenshot({ path: join(evidence, 'project-result-mobile.png'), fullPage: true });
  await page.setViewportSize({width:1360,height:960});
  await expect(page.locator(".project-group")).toHaveCount(1);
  await expect(page.locator(".run-item")).toHaveCount(2);
  await page.locator(".call-log button").first().click();
  await expect(page.getByRole("dialog")).toContainText("meets the supplied brief");
  await page.getByRole("button", {name:"Close contribution"}).click();
  await page.getByRole("button", {name:"Continue in project"}).click();
  await expect(folder).toHaveValue(project);
  await expect(page.locator("[name=includeAnswer]")).toBeChecked();
  await expect(page.locator("[name=claudeModel]")).toHaveValue("claude-opus-5-5");
  await goal.fill("Make a checklist for the next course.");
  await page.getByRole("button", {name:"Start collaboration"}).click();
  await expect(page.locator("#run-goal-heading")).toHaveText("Make a checklist for the next course.");
  await expect(page.locator(".parent-link")).toHaveCount(1);
  await expect(page.locator(".run-item")).toHaveCount(3);
  const saved = app.store.projection(app.store.listRunIds()[0]!);
  assert.equal(saved.goal?.projectContext,project);
  assert.ok(saved.planning?.context.some(entry => entry.source.startsWith("Earlier answer")));
  await page.getByRole("searchbox").fill("checklist");
  await expect(page.locator(".run-item")).toHaveCount(1);
  await page.getByRole("button",{name:"Clear search"}).click();
  await page.locator(".parent-link").click();
  await expect(page.locator("#run-goal-heading")).toHaveText("Compare the next course options.");
  await page.reload();
  await expect(page.locator("#run-goal-heading")).toHaveText("Compare the next course options.");
  await page.getByRole("button",{name:"New collaboration"}).click();
  await recent.selectOption("fresh");
  await page.getByLabel("Project name").fill("Independent study");
  await goal.fill("Compare the next course options.");
  await page.getByRole("button",{name:"Start collaboration"}).click();
  await expect(page.getByLabel("Collaboration project")).toContainText("Independent study");
  await expect(page.locator(".project-group")).toHaveCount(2);
  await expect(page.locator(".run-item")).toHaveCount(4);
  assert.equal(app.store.projection(app.store.listRunIds()[0]!).goal?.projectContext,null);
  assert.deepEqual(errors, []);
  const result = { passed: true, modelStarts: 0, folderPicker: true, recentProject: true, projectRetainedAfterRestart: true, projectGrouping: true, continuation: true, search: true, sourceUnchanged: true, seriousCriticalViolations: 0 };
  writeFileSync(join(evidence, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(`RESULT ${JSON.stringify(result)}`);
} finally { await browser.close(); await app.close(); }
