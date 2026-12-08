/** Run events that are bookkeeping, not evidence that the run did anything. */
export const LIVENESS_BOOKKEEPING_EVENT_TYPES = [
  "lifecycle",
  "adapter.invoke",
  "error",
  "legacy.case_handoff_cleanup_intent",
  "legacy.case_handoff_cleanup_verified",
];
