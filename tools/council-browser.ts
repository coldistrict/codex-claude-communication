import assert from "node:assert/strict";
import { realpathSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { createCollabServer } from "../packages/service/src/server.ts";
import { councilFixture, fakeCritic, changedBody } from "../packages/service/test/council-fixture.ts";
import type { CouncilPreview, CriticPort } from "@collab/contracts";
import type { PlanningCall } from "../packages/service/src/planning-runner.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "duet-council-browser-")));
const calls: PlanningCall[] = [];
const sent: CouncilPreview[] = [];
const fixture = fakeCritic(sent);
const checked: string[] = [];
let syntheticFixtures = 0;
let offline = true;
const critic: CriticPort = {
  ...fixture,
  async inspect(effort) {
    const info = await fixture.inspect(effort);
    if (offline) return { fingerprint: info.fingerprint, blockers: ["Fixture is offline"] };
    return checked.includes(effort) ? info : { fingerprint: info.fingerprint, blockers: [] };
  },
  async synthetic(effort) {
    syntheticFixtures++;
    checked.push(effort);
    return fixture.inspect(effort);
  }
};
const app = createCollabServer({
  critic,
  stateFile: join(root, "test.sqlite"),
  uiDirectory: resolve(process.env.DUET_TEST_UI_DIR ?? "packages/ui/dist"),
  planning: { codexBinary: "/unused", portFactory: () => councilFixture(calls) }
});
const browser = await chromium.launch();
try {
  const address = await app.listen();
  const newRun = () =>
    app.coordinator.createRun({
      goal: "Test recovery for the approved plan",
      workflow: "planning",
      planningProfile: "deep",
      workspace: root
    });
  const source = newRun();
  await expect.poll(() => app.store.projection(source).state).toBe("completed_consensus");
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"]
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const btn = (name: string) => page.getByRole("button", { name, exact: true });
  const fit = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(0);
  };
  await page.goto(address.launchUrl);
  const invite = btn("Get a Gemini critique");
  await invite.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Fixture is offline")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Route" })).toHaveCount(0);
  await expect(page.getByText(/manual exchange/i)).toHaveCount(0);
  await expect(btn("Preview critique")).toBeDisabled();
  const test = btn("Authorize one synthetic Neon call · no project data");
  await expect(test).toHaveCount(0);
  assert.equal(sent.length, 0);
  await btn("Not now").click();
  assert.equal(app.store.listRunIds().length, 1);
  offline = false;
  await invite.click();
  await expect(test).toBeVisible();
  await expect(page.getByLabel("Neon effort")).toHaveValue("high");
  await page.getByLabel("Neon effort").selectOption("xhigh");
  await test.click();
  await btn("Preview critique").click();
  assert.deepEqual(checked, ["xhigh"]);
  await expect(page.getByLabel("Exact disclosure")).toHaveValue(/"phase":"critique"/);
  const approve = btn("Approve limits and send once");
  offline = true;
  await approve.click();
  await expect(page.getByRole("alert").filter({ hasText: "Fixture is offline" })).toBeVisible();
  assert.equal(sent.length, 0);
  assert.equal(app.store.listRunIds().length, 1);
  offline = false;
  await btn("Check again").click();
  await btn("Preview critique").click();
  await expect(page.getByText(/Names or paths appear/)).toBeVisible();
  await fit(320);
  const first = await page.getByLabel("Exact disclosure").inputValue();
  await approve.click();
  const authorize = btn("Authorize Codex and Claude");
  await expect(authorize).toBeVisible();
  const id = app.store.listRunIds().find((x) => x !== source)!;
  const c = () => app.store.projection(id).council!;
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.message, first);
  assert.equal(sent[0]!.effort, "xhigh");
  assert.equal(calls.length, 0);
  await page.reload();
  await authorize.click();
  await btn("Preview final check").click();
  await expect(page.getByLabel("Exact disclosure")).toHaveValue(new RegExp(changedBody));
  assert.equal(sent.length, 1);
  const secondMessage = await page.getByLabel("Exact disclosure").inputValue();
  await approve.click();
  await expect.poll(() => sent.length).toBe(2);
  assert.equal(sent[1]!.message, secondMessage);
  assert.equal(c().packets.final!.route, "automatic");
  assert.deepEqual(checked, ["xhigh"]);
  await expect(page.getByLabel("Gemini JSON reply")).toHaveCount(0);
  await expect(page.getByText(/New open critic note/)).toBeVisible();
  await expect(page.getByText(/Gemini · disputed/)).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Last agreed version 2" })).toBeVisible();
  await fit(320);
  await fit(1440);
  await page.getByText("Compare versions").click();
  await btn("Copy answer").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(changedBody);
  await btn("Export Markdown").click();
  await expect(page.locator(".export-note")).toBeVisible();
  assert(readFileSync(join(root, "exports", id, "document.md"), "utf8").includes(changedBody));
  assert.equal(calls.length, 5);
  const violations = (await new AxeBuilder({ page: page as any }).analyze()).violations.filter((v) =>
    ["critical", "serious"].includes(v.impact ?? "")
  );
  assert.deepEqual(
    violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
    []
  );
  await page.getByRole("link", { name: "Return to source · version 1" }).click();
  await expect(page.getByRole("button", { name: /Open Council/ })).toBeVisible();
  const second = newRun();
  await expect.poll(() => app.store.projection(second).state).toBe("completed_consensus");
  await page.goto(address.url + "/?run=" + second);
  await invite.click();
  await test.click();
  await btn("Preview critique").click();
  await approve.click();
  await expect(authorize).toBeVisible();
  await btn("Cancel").click();
  await expect(page.getByText(/Cancelled by user/).first()).toBeVisible();
  await expect(authorize).toHaveCount(0);
  assert.equal(sent.length, 3);
  assert.equal(calls.length, 5);
  // One ordinary Deep submission authorizes every stage. No Council POST
  // from this page, even on first use, refresh, or returning to the source.
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/council/")) posts.push(request.url());
  });
  checked.length = 0;
  await btn("New collaboration").click();
  await page
    .getByLabel("What would you like help answering, deciding, or planning?")
    .fill("Review automatic recovery");
  await page.getByLabel("Project or workspace", { exact: true }).fill(root);
  await page.getByLabel("Claude model", { exact: true }).selectOption("claude-fable-5-2");
  const auto = page.getByLabel("Automatic Gemini review");
  await expect(auto).toHaveCount(0);
  await page.getByRole("radio", { name: "Deep review" }).check();
  await expect(auto).toBeChecked();
  await expect(page.getByLabel("Gemini Neon effort", { exact: true })).toHaveValue("high");
  await fit(320);
  await fit(1440);
  await btn("Start collaboration").click();
  await expect(page.getByRole("status").filter({ hasText: "Last agreed version 2" })).toBeVisible();
  await expect(page.getByText(/Gemini · disputed/)).toBeVisible();
  const child = app.store.projection(new URL(page.url()).searchParams.get("run")!);
  assert.equal(child.council?.automatic, true);
  assert.equal(child.goal?.planningModels?.claude?.model, "claude-fable-5-2");
  assert.equal(child.council?.attempts.length, 7);
  assert.equal(child.council?.packets.final?.effort, "high");
  await expect(authorize).toHaveCount(0);
  await expect(approve).toHaveCount(0);
  await page.reload();
  await page.getByRole("link", { name: "Return to source · version 1" }).click();
  await expect(page.getByRole("button", { name: /Open Council/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: /Open Council/ })).toBeVisible();
  assert.deepEqual(checked, ["high"]);
  assert.deepEqual(posts, []);
  assert.equal(sent.length, 5);
  assert.equal(calls.length, 10);

  // Interrupt the first primary response, then open the same test state with
  // a fresh connection. Merely reading history must not run any providers.
  const recoveryCalls: PlanningCall[] = [];
  const recoverySends: CouncilPreview[] = [];
  let connectionTests = 0;
  const openService = () => {
    let connected = false;
    const port = fakeCritic(recoverySends);
    return createCollabServer({
      stateFile: join(root, "recovery.sqlite"),
      uiDirectory: resolve(process.env.DUET_TEST_UI_DIR ?? "packages/ui/dist"),
      critic: {
        ...port,
        async inspect(effort) {
          const info = await port.inspect(effort);
          if (!connected) delete info.synthetic;
          return info;
        },
        async synthetic(effort) {
          connectionTests++;
          connected = true;
          return port.inspect(effort);
        }
      },
      planning: {
        codexBinary: "/unused",
        portFactory: () =>
          councilFixture(recoveryCalls, {
            async before({ signal }) {
              if (recoveryCalls.length === 1) {
                await new Promise<void>((resolve) =>
                  signal.addEventListener("abort", () => resolve(), { once: true })
                );
              }
            }
          })
      }
    });
  };
  const firstService = openService();
  let recoveryId: string;
  try {
    await firstService.listen();
    const parent = firstService.coordinator.createRun({
      goal: "Resume the approved review",
      workspace: root,
      planningProfile: "deep",
      autoCouncil: { version: 1, effort: "high" }
    });
    await expect.poll(() => recoveryCalls.length).toBe(1);
    recoveryId = firstService.store.listRunIds().find((x) => x !== parent)!;
  } finally {
    await firstService.close();
  }
  const secondService = openService();
  const recovery = await browser.newPage();
  try {
    const launch = await secondService.listen();
    await recovery.goto(launch.launchUrl.replace("/#", "/?run=" + recoveryId + "#"));
    const resume = recovery.getByRole("button", { name: "Approve charged recovery" });
    await expect(resume).toBeVisible();
    await recovery.reload();
    await expect(resume).toBeVisible();
    await expect(recovery.getByText(/public response to Gemini automatically/)).toBeVisible();
    await expect(recovery.getByText(/final disclosure separately/)).toHaveCount(0);
    assert.deepEqual([recoveryCalls.length, recoverySends.length, connectionTests], [1, 1, 1]);
    await resume.click();
    await expect(recovery.getByText(/Last agreed version 2/)).toBeVisible();
    await expect(recovery.getByText(/Gemini · disputed/)).toBeVisible();
    assert.deepEqual(
      recoverySends.map((p) => p.phase),
      ["critique", "final"]
    );
    assert.equal(connectionTests, 2);
    assert.equal(recoveryCalls.length, 6);
    assert.equal(secondService.store.verifyHashChain(recoveryId).ok, true);
  } finally {
    await recovery.close();
    await secondService.close();
  }
  assert.deepEqual(errors, []);
  console.log(
    "RESULT",
    JSON.stringify({
      suite: "council-browser",
      passed: true,
      widths: [320, 1440],
      seriousCritical: 0,
      primaryFixtures: calls.length,
      geminiFixtures: sent.length,
      syntheticFixtures,
      automaticFromStart: true,
      recoveredAfterRestart: true,
      automaticCouncilPosts: posts.length,
      modelStarts: 0
    })
  );
} finally {
  await browser.close();
  await app.close();
  rmSync(root, { recursive: true, force: true });
}
