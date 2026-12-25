// Exercise the full review UI and event stream with a temporary project and deterministic providers.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { chromium, expect } from '@playwright/test';
import type { PlanningDocument, PlanningReview } from '@collab/contracts';
import { createCollabServer } from '../packages/service/src/server.ts';
import { fixturePort } from '../packages/service/test/planning-fixture.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'duet-debate-browser-')));
const project = join(root, 'Study');
const file = 'output/Fable-review.md';
mkdirSync(join(project, 'output'), { recursive: true });
const plan = 'Test the two-session schedule before starting.\n'.repeat(1900);
writeFileSync(join(project, file), plan);
let resume!: () => void;
const roundTwo = new Promise<void>(resolve => { resume = resolve; });
let publishRevision!: () => void;
const revision = new Promise<void>(resolve => { publishRevision = resolve; });
const priorities = [
  "3. Third priority", "", "   - First detail", "   - Second detail",
  "     Continued detail", "", "   ```", "   9. Code only", "   ```", "",
  "4. Fourth priority", "", "5. Fifth priority", "", "End of list.",
].join("\n");
const extraHigh = {
  codex: { model: 'gpt-6.3-astra', effort: 'xhigh' },
  claude: { model: 'claude-opus-5-6', effort: 'xhigh' },
};
let disagree = false;
const app = createCollabServer({
  stateFile: join(root, 'test.sqlite'),
  uiDirectory: resolve(process.env.DUET_TEST_UI_DIR ?? 'packages/ui/dist'),
  planning: {
    codexBinary: '/unused',
    portFactory: () => {
      const port = fixturePort({ reject: !disagree, disagree });
      return {
        ...port,
        async call(input) {
          if (input.key === '0|cross:claude:2') await roundTwo;
          if (input.phase === 'revision') await revision;
          const reply = await port.call(input);
          if (input.phase === 'review' && input.role === 'claude') {
            const { result } = reply.output as { result: PlanningReview };
            result.rationale += '\n\n**Checks**\n- Scope\n- `Deadline`';
          }
          if (input.key === '0|cross:claude') {
            const { result } = reply.output as { result: PlanningReview };
            result.verdict = 'revision_requested';
            result.objections = [{ id: 'scope', severity: 'material', issue: 'Missing test.',
              correction: 'Add a pilot week.', evidenceIds: ['E1'] }];
          }
          if (input.phase === 'synthesis') {
            const { result } = reply.output as { result: PlanningDocument };
            const { task } = JSON.parse(input.prompt.split('\n\n').at(-1)!);
            result.body += ' Test the schedule for one week.\n\n' + priorities;
            result.dispositions = task.crossReviews.flatMap(({ output }: { output: PlanningReview }) =>
              output.objections.map(o => ({ objectionId: o.id, disposition: 'addressed', reason: 'Added a pilot week.' })));
          }
          const settings = extraHigh[input.role];
          const reported = input.role === "claude" ? settings : { model: settings.model };
          return disagree ? reply : { ...reply, identity: { ...settings, reported } };
        },
      };
    },
  },
});
const address = await app.listen();
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(address.launchUrl);
  const goal = page.getByLabel('What would you like help answering, deciding, or planning?');
  const settings = page.getByText('Context and limits', { exact: true });
  const files = page.locator('[name=attachmentPaths]');
  const start = page.getByRole('button', { name: 'Start collaboration', exact: true });
  const mode = (name: string) => page.getByRole('radio', { name, exact: true });
  const fields = ['perProvider', 'combined', 'maxDurationMinutes'].map(name => page.locator(`[name=${name}]`));
  const verifyLimits = async (...values: number[]) => {
    for (const [i, value] of values.entries()) await expect(fields[i]!).toHaveValue(String(value));
  };
  const checkLayout = async () => {
    for (const width of [320, 390, 1360]) {
      await page.setViewportSize({ width, height: 1000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      assert.ok(overflow <= 1, `${width}px overflow by ${overflow}px`);
    }
    const report = await new AxeBuilder({ page: page as any }).analyze();
    assert.deepEqual(report.violations.filter(v => ['critical', 'serious'].includes(v.impact ?? '')), []);
  };
  await goal.fill('Challenge the study plan.');
  await page.getByLabel('Project or workspace', { exact: true }).fill(project);
  const codexReasoning = page.getByLabel('Codex reasoning', { exact: true });
  const claudeEffort = page.getByLabel('Claude effort', { exact: true });
  for (const field of [codexReasoning, claudeEffort]) {
    await expect(field).toHaveValue('high');
    await expect(field.locator('option')).toHaveText(['Medium', 'High', 'Extra High']);
  }
  await page.getByLabel('Codex model', { exact: true }).selectOption(extraHigh.codex.model);
  const claudeModel = page.getByLabel('Claude model', { exact: true });
  await expect(claudeModel).toHaveValue(extraHigh.claude.model);
  for (const id of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-6', extraHigh.claude.model]) {
    await claudeModel.selectOption(id);
    await expect(claudeModel).toHaveValue(id);
  }
  await codexReasoning.selectOption({ label: 'Extra High' });
  await expect(claudeEffort).toHaveValue('high');
  await claudeEffort.selectOption({ label: 'Extra High' });
  await settings.click();
  await files.fill(file);
  await expect(mode('Standard')).toBeChecked();
  await verifyLimits(9, 16, 12);
  await mode('Quick').check();
  await verifyLimits(6, 10, 10);
  await mode('Deep review').check();
  await verifyLimits(30, 60, 120);
  await page.getByLabel('Automatic Gemini review').uncheck();
  await expect(page.getByText(/One file can use the full 160 KB/)).toBeVisible();
  await expect(files).toHaveValue(file);
  await expect(page.locator('#review-summary')).toContainText('10 challenge rounds');
  await checkLayout();

  // Invalid values block the submission even when the settings were folded away.
  for (const [i, field] of fields.entries()) {
    await field.fill(String([31, 61, 121][i]));
    await settings.click();
    await start.click();
    await expect(field).toBeVisible();
    await expect(field).toBeFocused();
    assert.equal(app.store.listRunIds().length, 0);
    await field.fill('');
  }
  await expect(page.locator('.limits-summary')).toContainText('30 calls each · 60 combined · 120 min');
  await start.click();
  await expect(page.locator('.live-note')).toContainText('Claude is answering objections in challenge round 2');
  await expect(page.locator('.call-log .running')).toContainText('Challenge round 2');
  await expect(page.locator('.phase-progress > .active')).toContainText('Challenge round 2');
  await expect(page.locator('.participants')).toContainText('Opus 5.6 · Extra High');
  resume();
  const checkLists = async (container: string) => {
    const list = page.locator(container + ' .document-markdown > ol');
    await expect(list).toHaveAttribute('start', '3');
    assert.deepEqual(await list.locator(':scope > li').evaluateAll(items => items.map(li => li.getAttribute('value'))), ['3','4','5']);
    await expect(list.locator('li > ul > li')).toHaveCount(2);
    await expect(list.locator('li > ul > li').last()).toContainText('Continued detail');
    await expect(list.locator('li > pre > code')).toHaveText('9. Code only');
  };
  await expect(page.locator('.live-note')).toContainText('preparing version 2', { timeout: 20_000 });
  await checkLists('.document');
  await page.getByRole('button', { name: 'Stay on this version' }).click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText() { return new Promise<void>(done => { (window as any).finishCopy = done; }); },
    } });
  });
  await page.getByRole('button', { name: 'Copy answer' }).click();
  await page.getByRole('button', { name: 'Follow latest' }).focus();
  publishRevision();
  await expect(page.locator('.revision-notice')).toContainText('Version 2 is available');
  await expect(page.getByRole('button', { name: 'Back to latest' })).toBeFocused();
  await expect(page.getByLabel('Document revision')).toHaveValue('1');
  await page.getByRole('button', { name: 'Back to latest' }).click();
  await page.evaluate(() => (window as any).finishCopy());
  await expect(page.getByRole('button', { name: 'Copy answer' })).toBeVisible();
  // The remaining calls persist a full-size project snapshot on each update.
  await expect(page.locator('.planning-status')).toContainText('Both approved', { timeout: 20_000 });
  const rationale = page.locator('.review-claude > .document-markdown');
  await expect(rationale.locator('strong')).toHaveText('Checks');
  await expect(rationale.locator('ul li')).toHaveCount(2);
  await expect(rationale.locator('li code')).toHaveText('Deadline');
  const run = app.store.projection(app.store.listRunIds()[0]!);
  assert.deepEqual(run.goal!.planningModels, extraHigh);
  assert.equal(run.goal!.planningProfile, 'deep');
  assert.equal(run.goal!.autoCouncil, undefined);
  assert.equal(run.goal!.usefulWorkBudget.perProvider, 30);
  assert.equal(run.goal!.usefulWorkBudget.combined, 60);
  assert.equal(run.goal!.stopConditions?.maxDurationMinutes, 120);
  assert.ok(run.planning!.context.some(e => e.source === file && e.content === plan));
  assert.ok(run.planning!.debateStop);
  await expect(page.locator('.review-outcome')).toContainText('2 challenge rounds · 1 revision');
  await expect(page.locator('.review-outcome')).toContainText(run.planning!.debateStop);
  await expect(page.locator('.log-heading')).toContainText('12 of 60 combined');
  await expect(page.locator('.call-log button')).toHaveCount(12);
  await expect(page.getByLabel('Document revision')).toHaveValue('2');
  await expect(page.locator('.diag pre')).toHaveCount(0);
  await page.getByText('Messages, provider activity, usage, and diagnostics', { exact: true }).click();
  await expect(page.getByText(/Sent for last response/).filter({ hasText: 'claude-opus-5-6' })).toContainText('Extra High');
  await page.getByText('Original provider responses before validation', { exact: true }).click();
  await expect(page.locator('.diag pre')).toHaveCount(12);
  await page.getByText('Original provider responses before validation', { exact: true }).click();
  await expect(page.locator('.diag pre')).toHaveCount(0);
  await page.getByText('Messages, provider activity, usage, and diagnostics', { exact: true }).click();
  await page.locator('.call-log button').filter({ hasText: 'Combined draft' }).click();
  await checkLists('dialog.contribution');
  await page.keyboard.press('Escape');
  await checkLayout();
  await page.reload();
  const rounds = page.locator('.call-log button').filter({ hasText: 'Challenge round 2' });
  await expect(rounds).toHaveCount(2);
  await rounds.filter({ hasText: 'Claude' }).click();
  await expect(page.getByRole('dialog')).toContainText('Claude · Challenge round 2');
  await expect(page.getByRole('dialog')).toContainText('claude-opus-5-6 · Extra High effort');
  await expect(page.getByRole('dialog')).toContainText('Provider reported · claude-opus-5-6 · Extra High effort');
  await page.keyboard.press('Escape');
  await rounds.filter({ hasText: 'Codex' }).click();
  await expect(page.getByRole('dialog')).toContainText('gpt-6.3-astra · Extra High effort');
  await expect(page.getByRole('dialog')).toContainText('Effort unreported');
  await page.keyboard.press('Escape');

  // A hidden dialog retains an unsent review and custom limits.
  const open = page.getByRole('button', { name: 'New collaboration', exact: true });
  await open.click();
  await goal.fill('Another review');
  await mode('Deep review').check();
  await settings.click();
  await fields[1]!.fill('11');
  await mode('Standard').check();
  await verifyLimits(9, 16, 12);
  await mode('Deep review').check();
  await page.keyboard.press('Escape');
  await open.click();
  await expect(goal).toHaveValue('Another review');
  await expect(mode('Deep review')).toBeChecked();
  await verifyLimits(30, 11, 120);
  disagree = true;
  await start.click();
  await expect(page.locator('.planning-status')).toContainText('Disagreement recorded');
  const second = app.store.projection(app.store.listRunIds().find(id => id !== run.runId)!);
  assert.equal(second.goal!.planningModels?.codex?.effort, 'high');
  assert.equal(second.goal!.planningModels?.claude?.effort, 'high');
  assert.equal(second.goal!.usefulWorkBudget.combined, 11);
  assert.ok(second.planning!.revisionStop);
  assert.deepEqual(second.goal?.autoCouncil, { version: 1, effort: 'high' });
  assert.equal(app.store.listRunIds().length, 2, 'Disagreement must not trigger Gemini');
  await expect(page.locator('.review-outcome')).toContainText(second.planning!.revisionStop);
  await expect(page.locator('.log-heading')).toContainText('9 of 11 combined');
  await expect(page.locator('.review-outcome')).toContainText('2 challenge rounds · 0 revisions');
  assert.deepEqual(errors, []);
  console.log('Debate browser fixtures passed. No live model calls.');
} finally {
  resume();
  publishRevision();
  await browser.close();
  await app.close();
  rmSync(root, { recursive: true, force: true });
}
