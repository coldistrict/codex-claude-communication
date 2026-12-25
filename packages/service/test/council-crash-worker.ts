// Subprocess fixture. Exit without coordinator shutdown or SQLite close at a
// precise boundary. The parent opens the temporary database only after exit.
import { join } from "node:path";
import { EventStore } from "@collab/kernel";
import { Coordinator } from "../src/coordinator.ts";
import { councilFixture, criticText, fakeCritic } from "./council-fixture.ts";

const [root, point] = process.argv.slice(2);
if (!root || !point || !root.includes("duet-crash-test-")) throw new Error("Temporary fixture required");
const store = new EventStore(join(root, "crash.sqlite"));
const critic = fakeCritic([]);
if (point === "lost-google") critic.call = async () => process.exit(93);
const coordinator = new Coordinator(store, {
  codexBinary: "/unused",
  critic,
  planning: {
    portFactory: () =>
      councilFixture([], {
        before: async () => {
          if (point === "inside-primary") process.exit(93);
        }
      })
  }
});
if (point.startsWith("auto-")) {
  store.appendListener = (event) => {
    if (point === "auto-source" && event.type === "planning_finished") process.exit(93);
    if (point === "auto-linked" && event.type === "goal_set" && event.actor === "coordinator") process.exit(93);
    if (event.type === "council_result") {
      const stage = store.projection(event.runId).council!.stage;
      if (point === "auto-" + stage) process.exit(93);
    }
    if (point === "auto-packet" && event.type === "council_consent") process.exit(93);
    if (point === "auto-lost" && event.type === "council_claimed") process.exit(93);
  };
}
const id = coordinator.createRun({
  goal: "Crash recovery",
  ...(point.startsWith("auto-") ? { autoCouncil: { version: 1 as const, effort: "high" as const } } : {}),
  workflow: "planning",
  planningProfile: "deep",
  workspace: root
});
if (point.startsWith("auto-")) await new Promise(() => setTimeout(() => process.exit(94), 5000));
while (!store.projection(id).completedAt) await new Promise((resolve) => setTimeout(resolve, 5));
store.appendListener = (event) => {
  if (event.type === "council_claimed" && point === "claim") process.exit(93);
  if (event.type === "council_result" && point === "reply") process.exit(93);
  if (event.type === "goal_set" && point === "before-claim") process.exit(93);
};
const automatic = point === "lost-google" || point === "before-claim";
const { packet, token } = await coordinator.council.preview(id, {
  route: automatic ? "automatic" : "manual",
  effort: "high",
  evidence: []
});
const linked = await coordinator.council.consent(id, token, packet.approval);
if (!automatic) {
  coordinator.council.importReply(linked, store.projection(linked).seq, criticText(packet));
  coordinator.council.authorize(linked, store.projection(linked).seq);
}
setTimeout(() => process.exit(94), 2000);
