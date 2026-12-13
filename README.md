# Duet

Duet is a local workspace for getting a question, decision or plan reviewed by Codex and Claude. Both draft independently, compare their answers and review the same combined document. You can inspect the work as it happens and decide what to use. Implementation is a separate task.

## Open on this Mac

Double-click **Open Duet.command** in this folder. Keep its Terminal window open while you work. Double-clicking again reopens the running workspace in your browser. Press Control-C in the original window to stop it.

For a fresh checkout, install Node.js 22 and the desktop apps first. Run the following from the `product` directory.

```sh
npm ci
npm run build
npm run doctor
npm start -- --open
```

For a manually opened browser, `npm start` prints a private single-use link. Its fragment is exchanged for an HttpOnly, SameSite=Strict session and removed from the URL. The service listens on 127.0.0.1. Starting it and browsing projects consume no model calls. Avoid launching a separate CLI instance against an open database.

The service uses the installed Codex runtime and the project-local Claude Agent SDK. Runtime checks cover Codex CLI 0.177.3, its stable and experimental schemas, Claude Agent SDK 0.3.341 and its bundled CLI 2.1.341. Desktop updates can require renewed validation. See [the pin manifest](pin-manifest.json).

If the bundled runtime reports a missing Claude login, `npm run login:claude` launches the interactive subscription login. Complete that flow and choose **Retry preflight**. Unknown plans, metadata failures and usage limits have separate diagnostics.

## From brief to reviewed answer

1. Write your brief. Leave **Automatic** selected for a new project or an exact repeat. To follow up with different wording, open the earlier task and choose **Continue in project**. You can uncheck the option to include its last answer.
2. To work with a local folder, choose a saved project, a project listed by Codex, or **Choose folder**. To keep two similar requests separate, select **Create a separate project** and optionally give it a name.
3. Check model, effort and **Review mode**. Claude starts on Opus 5.5 in the composer. Fable requires explicit selection. Set **Codex reasoning** and **Claude effort** independently to **Medium** (default), **High** or **Extra High** (`xhigh`). Duet checks both model catalogs before starting and stops if a selection is unavailable. **Context and limits** controls files, required conditions, budget and whether to keep individual Codex stages in recent history.
4. Click **Start collaboration**. **Live activity** shows the current provider, next step and calls used. Select a row in **Call history** to read that response or reopen a saved native session. **Needs attention** collects tasks waiting for a decision.
5. Read the result, evidence, open questions and reviewer feedback. Revisit earlier revisions, copy the answer or use **Export Markdown** for a document and audit history. Searching the sidebar matches project names, folders, briefs and document titles.

### Review modes and shared limits

| Mode | Challenge rounds | Automatic revisions | Calls per provider | Combined calls | Provider work |
| --- | ---: | ---: | ---: | ---: | ---: |
| Quick | 1 | 1 | 6 | 10 | 10 minutes |
| Standard (default) | 1 | 1 | 9 | 16 | 12 minutes |
| Deep review | Up to 10 | Up to 10 | 30 | 60 | 120 minutes |

The last three columns are the defaults when the fields are blank. Increasing a budget alone does not add rounds. Choose **Deep review** for a back-and-forth exchange. Both providers first write independent proposals, then each critiques the other’s proposal. In subsequent rounds both see the previous pair of replies. Agreement, repeated objections or a limit can end the exchange early. Codex then combines the findings and both providers check the same draft. A revision changes this combined answer and triggers two fresh reviews. Disagreement can remain in the result.

The first complete pass needs seven calls (four for the author and three for the other reviewer). Each extra challenge round uses two calls. Each revision and its reviews use three. Both stages share the same budget. For example, after ten challenge rounds and the first reviewed answer, Codex has used 13 calls and Claude has used 12. At 30 calls each, up to eight full revisions fit. Clarifications, retries and corrections also consume calls. Duet reserves calls for synthesis and both reviews before adding a round. The time limit can still interrupt the work.

In Standard mode, **Extend budget** lets you specify a focus for one final revision when an issue remains and enough calls are available. It adds up to three calls per provider, capped at 30 each, within the existing combined limit. **Keep partial result** saves an incomplete answer when one is available. **Retry collaboration** resumes a paused task at the failed stage.

Provider agreement, required conditions and evidence are assessed separately. Two reviewers can agree on a claim that is wrong. Verify consequential claims against the source material.

## Project history

Each new automatic project has its own folder under `<state>/projects`. Automatic reuse matches the complete trimmed brief in the most recently created matching folderless task. A shared title or similar wording is insufficient. Matching alone shares no previous answers or source files. Changing the draft's folder clears selected files. Opting to include an earlier answer carries its exact revision, requirements, reviewer feedback and unresolved issues as unverified context. The new task checks the required conditions you enter for it.

Duet groups tasks by canonical folder. Codex project lookup checks every results page for that exact folder and creates a project when none exists. It rejects ambiguous matches and checks the returned project ID before starting a turn. Both providers use task-specific titles and the same working directory. Independent drafts and reviews keep separate provider sessions so they do not inherit each other’s context.

New Codex stage threads are archived by default after each call. **Open in Codex** checks the stored project and folder, restores that thread if archived and opens it. **Open in Claude Desktop** uses the recorded Claude Code session and its saved working directory. Native apps control what appears in their sidebars. Duet lists saved stages even if the desktop app omits them. Older native threads are left untouched. See [the desktop checks](docs/duet-workspace.md).

## Context and storage

Planning providers receive the same redacted evidence packet. They have no shell, browser, MCP or filesystem tools. Choosing a project folder includes a top-level inventory and README, plus any text files you select. A single selected file can use the entire 160 KB (160,000 bytes) shared file budget. Duet considers selected files in order before the automatic README, which is limited to 64 KB unless explicitly selected. Files that do not fit and binary files are omitted with notes. Symlinks, changed selected content and credential file selections are rejected. A previous answer can add up to 64 KB. The planning service writes documents outside the selected source folder.

The default state directory is `~/Library/Application Support/Collaboration`. Set `COLLAB_STATE_DIR` to use isolated state and `COLLAB_PORT` to request a port. SQLite retains hash-chained events and derived views. Documents are under `documents/<run ID>/` and exports under `exports/<run ID>/`. The providers keep their own session records. Historical execution runs and optional read-only legacy task browsing remain available.

Billing follows the recorded project policy: subscription allowance first, then only proven existing provider-managed prepaid credits. Claude's monthly spending cap is not evidence of prepaid funds; when the bundled metadata cannot prove that route, the app stops at the subscription limit. The app never selects API credentials, switches billing routes to bypass a failure, purchases credits, enables top-ups, or consumes reset credits. Official subscription authentication stays with the providers.

## Verification and evaluation

After installing dependencies, install the pinned Playwright browser once for the browser tests (the browser cache is not stored in Git):

```sh
PLAYWRIGHT_BROWSERS_PATH=.playwright npx playwright install chromium
```

```sh
npm run verify:pins
npm test
npm run verify:zero-call
npm run doctor
npm run verify:planning-ui
npm run verify:debate
npm run verify:projects
npm run verify:ui-regressions
npm run evaluate:planning
```

The regular suites use isolated deterministic fixtures and start zero models. `doctor` only probes runtime/authentication/billing metadata. The planning UI check uses a real browser with fake provider ports; its evidence is explicitly labeled.

For an interactive UI preview after building, run `node --import tsx tools/ui-preview.ts` and open its single-use launch URL. This serves deterministic planning fixtures on loopback port 3002 with temporary state and zero model calls. The UI regression suite covers form recovery, draft preservation, revision status, delayed responses, keyboard focus, and responsive accessibility. See [the UI review](docs/ui-review-2026-09-05.md) for findings and screenshots.

`evaluate:planning` prepares four cases and a protocol comparing a single answer, self-review, and the two-provider workflow. It starts no models. Live comparisons require a separate explicit, expiring authorization and call budget; the implementation smoke budget does not authorize a full benchmark. It records consumption, latency, corrections, unsupported claims, and anonymous outputs with blank human-rating fields. Keep `condition-key.json` hidden during human review. No improvement or user preference is inferred from agreement, test passes, or overhead ratios.

See [the implementation report](docs/planning-implementation-2026-09-04.md) for verified results and limitations, and [the live testing notes](docs/live-testing-2026-09-05.md) for early real-provider runs and the structured-output repair they led to. The [earlier assessment](docs/product-assessment-2026-09-04.md) and historical evidence remain unchanged.
