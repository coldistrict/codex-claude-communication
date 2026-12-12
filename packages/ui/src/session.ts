// Tabs share a cookie. Let one finish rotating it before another reads it.
// Keep the one-time launch link and the CSRF token private to each tab.
export async function withSessionLock<T>(operation: () => Promise<T>, mode: LockMode = "exclusive"): Promise<T> {
  return navigator.locks ? await navigator.locks.request("duet-session", { mode }, operation) : operation();
}

// Background reads may overlap each other, but must not race cookie rotation.
export function readWithSession(path: string, options: Pick<RequestInit, "signal"> = {}) {
  return withSessionLock(() => fetch(path, { ...options, credentials: "same-origin" }), "shared");
}

export function waitForStream(stream: EventSource): Promise<void> {
  return new Promise(resolve => {
    // A slow or unavailable stream must not block history or another tab.
    const timeout = window.setTimeout(finish, 2000);
    function finish() {
      window.clearTimeout(timeout);
      stream.removeEventListener("ready", finish);
      stream.removeEventListener("error", finish);
      resolve();
    }
    stream.addEventListener("ready", finish);
    stream.addEventListener("error", finish);
  });
}

export async function bootstrap(capability: string): Promise<string> {
  const exchange = () => fetch(capability ? "/bootstrap" : "/session/restore", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(capability ? { capability } : {}),
  });
  let response = await exchange();
  // On browsers without Web Locks a concurrent restore can win the race.
  // Only retry restoration, never the launch capability or an app action.
  if (!capability && !navigator.locks && response.status === 403 &&
      (await response.clone().json()).error === "SESSION_INVALID_OR_EXPIRED") {
    response = await exchange();
  }
  if (capability) history.replaceState(null, "", `${location.pathname}${location.search}`);
  if (!response.ok) {
    throw new Error(
      capability
        ? "This launch link is invalid, expired, or already used. Open Duet.command again for a new link."
        : "This browser's dashboard session is missing or expired. Double-click Open Duet.command or open the full launch link shown when you start the app.",
    );
  }
  const body = await response.json();
  return body.csrf;
}
