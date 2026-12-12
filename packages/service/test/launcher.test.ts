import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CapabilitySessions } from "../src/auth.ts";
import { claimLauncher } from "../src/launcher.ts";

it("reopens the running workspace without starting a second database owner", async () => {
  const root = mkdtempSync(join("/tmp", "duet-launch-"));
  const reopen = vi.fn();
  const owner = await claimLauncher(root, reopen);
  try {
    expect(owner).not.toBeNull();
    expect(await claimLauncher(root, vi.fn())).toBeNull();
    await vi.waitFor(() => expect(reopen).toHaveBeenCalledOnce());
  } finally {
    if (owner) await once(owner.close(), "close");
    rmSync(root, { recursive: true, force: true });
  }
});

it("issues a fresh single-use link after the Mac launcher is reopened", () => {
  const sessions = new CapabilitySessions();
  const first = sessions.launchCapability();
  expect(first).toBe(sessions.capability);
  sessions.exchange(first);
  const next = sessions.launchCapability();
  expect(next).not.toBe(first);
  expect(() => sessions.exchange(first)).toThrow("CAPABILITY_INVALID_OR_REPLAYED");
  sessions.exchange(next);
  expect(() => sessions.exchange(next)).toThrow("CAPABILITY_INVALID_OR_REPLAYED");
});
