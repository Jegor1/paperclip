import { createWorkScheduler } from "../work-scheduler.js";
import { LOST_INTERACTION_WAKE_GRACE_MS, LOST_INTERACTION_WAKE_RETRY_INTERVAL_MS } from "./lost-interaction-wakes.js";

// AGE-8328 / sleep-aware: nessuna scansione periodica. Il produttore (creazione di un'interazione) registra la
// scadenza reale; all'avvio la si ricostruisce dal database; dopo ogni giro si riarma solo se resta qualcosa da risolvere.
const scheduler = createWorkScheduler();
let runner: (() => Promise<{ unresolved: number }>) | null = null;
let running = false;
let nextDeadline: ((after: number) => Promise<number | null>) | null = null;

export function nextLostInteractionDeadline() { return scheduler.nextWakeAt(); }

export function armLostInteractionRecovery(at: number) {
  if (!runner) return;
  const current = scheduler.nextWakeAt();
  if (current !== null && current <= at) return;
  scheduler.schedule("lost-interaction", at, fire);
}

export function armLostInteractionRecoveryAfterCreate(now = Date.now()) {
  armLostInteractionRecovery(now + LOST_INTERACTION_WAKE_GRACE_MS);
}

function fire() {
  if (!runner || running) return;
  running = true;
  runner()
    .then(async ({ unresolved }) => {
      if (unresolved > 0) armLostInteractionRecovery(Date.now() + LOST_INTERACTION_WAKE_RETRY_INTERVAL_MS);
      // Altre interazioni create dopo la prima non ancora scadute: la loro scadenza non deve andare persa.
      const at = nextDeadline ? await nextDeadline(Date.now()) : null;
      if (at !== null) armLostInteractionRecovery(at);
    })
    .catch(() => armLostInteractionRecovery(Date.now() + LOST_INTERACTION_WAKE_RETRY_INTERVAL_MS))
    .finally(() => { running = false; });
}

export function startLostInteractionRecovery(input: { run: () => Promise<{ unresolved: number }>; restoreDeadline: (onlyAfter?: number) => Promise<number | null> }) {
  runner = input.run;
  nextDeadline = (after) => input.restoreDeadline(after);
  void input.restoreDeadline().then((at) => { if (at !== null) armLostInteractionRecovery(Math.max(Date.now(), at)); }).catch(() => undefined);
}

export function stopLostInteractionRecovery() { scheduler.cancel("lost-interaction"); runner = null; nextDeadline = null; }
