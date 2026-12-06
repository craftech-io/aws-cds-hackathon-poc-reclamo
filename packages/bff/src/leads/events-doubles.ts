// The memory double of the lead-events bus (leads/events.ts): tests and local runs, nothing reaches AWS.
import type { LeadEvent, LeadEventPublisher } from "./events";

export interface MemoryLeadEvents extends LeadEventPublisher {
  readonly published: LeadEvent[];
  /** The next publish throws, as a refused or timed-out PutEvents would. */
  failNext(): void;
}

export function memoryLeadEvents(): MemoryLeadEvents {
  const published: LeadEvent[] = [];
  let fail = false;
  return {
    published,
    failNext: () => {
      fail = true;
    },
    async publish(event) {
      if (fail) {
        fail = false;
        throw Object.assign(new Error("PutEvents refused"), { name: "InternalException" });
      }
      published.push(event);
    },
  };
}
