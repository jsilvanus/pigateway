/**
 * Rule examples in the handoff. The contact slug is a placeholder the operator replaces; the validator accepts the
 * literal "contact-slug" for the test. tests/handoff-rules.test.ts validates each example with the gateway's validator.
 */
export const RULE_HANDOFF_EXAMPLES: ReadonlyArray<{ title: string; rule: Record<string, unknown> }> = [
  {
    title: "Tell the operator when the YouTube stream drops during a service (dry until made live)",
    rule: {
      id: "stream-down-service",
      name: "YouTube stream down during a service",
      enabled: true,
      mode: "dry",
      armed: false,
      tags: ["service", "stream"],
      trigger: { events: ["youtube"] },
      when: {
        all: [
          { field: "youtube.state", op: "eq", value: "offline" },
          { field: "world.ceremony.loaded", op: "eq", value: true },
        ],
        for: "20s",
      },
      window: { days: ["sun"], from: "08:30", to: "13:00", tz: "Europe/Helsinki" },
      cooldown: "10m",
      debounce: "2s",
      rearm: "on-false",
      staleAfter: "90s",
      then: [
        {
          type: "notify",
          contact: "contact-slug",
          subject: "YouTube stream is down",
          body: "The YouTube stream has been offline for 20 seconds during the service (detected at {{time}}).",
        },
      ],
      else: [
        {
          type: "notify",
          contact: "contact-slug",
          subject: "YouTube stream is back",
          body: "The YouTube stream is live again (detected at {{time}}).",
        },
      ],
    },
  },
  {
    title: "Emit a bus event when a microphone feed goes silent (no action, safe to run live)",
    rule: {
      id: "pivoice-silent",
      name: "Speech feed silent",
      enabled: true,
      mode: "dry",
      armed: false,
      trigger: { events: ["pivoice"] },
      when: { field: "pivoice.stale", op: "eq", value: true, for: "60s" },
      staleAfter: "120s",
      then: [{ type: "emit", data: { note: "speech feed silent for 60 s" } }],
    },
  },
];
