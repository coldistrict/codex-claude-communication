# Duet workspace checks

Verified on macOS on December 11, 2026. The full live workflow used a separate state directory to keep test tasks out of the normal workspace.

## What changed

The previous implementation gave every phase a separate session and relied on the working directory for placement. The September acceptance test found that a directory and title alone did not keep the Codex sidebar organized. Duet now resolves a Codex project before generation, checks the thread assignment, and archives each newly created stage by default. An archive failure preserves the result and shows a warning. The option to keep stages visible applies only to the new task.

A call is addressed by its saved step key. The service resolves that key to a recorded session. A browser cannot choose a command, raw thread ID or external URL for the desktop routes. Opening a saved Codex thread checks its native project ID and working directory. The Claude route uses the [Claude Code desktop handoff](https://code.claude.com/docs/en/desktop#coming-from-the-cli) from the saved folder. These actions need the corresponding desktop app installed.

## Live checks

- Both providers passed the subscription checks after Claude sign-in. The composer defaults also passed model and effort resolution.
- A complete walkthrough used five Codex calls on GPT-6.2 Sol and three Claude calls on Opus 5.5, all at medium effort. No Fable calls were made. One Codex cross-review asked for changes without identifying a material objection. Validation rejected it and the corrected review passed. Both providers approved the resulting document. The event hash chain verified.
- All five Codex threads reported the same project ID and successful archival. Opening the combined draft restored that single thread. The desktop client showed it in the existing project for the selected folder. Claude Desktop opened the recorded proposal in the corresponding project.
- The standalone app server and the running desktop client can use different project IDs for the same folder. A newly created project in the server catalog does not guarantee an immediately visible desktop sidebar entry. Duet keeps the full project history locally. Opening a session is a deliberate way to bring it into the native app.
- All saved tasks from a copy of the pre-upgrade database were selectable in the browser. Their event chains verified, and existing native history was left in place.

## Repeatable checks

Run the commands in the [app guide](../README.md). The project suite covers folder selection, reuse after restart, grouping, search, continuation with an earlier answer, separate projects, mobile layout and accessibility. The UI regression suite also exercises delayed replies and recovery. Those checks use isolated fixtures. They do not measure the quality of model answers or spend model allowance.
