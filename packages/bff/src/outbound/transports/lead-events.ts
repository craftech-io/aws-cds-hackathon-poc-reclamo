// Transport of the lead events (leads/events.ts) to the shared bus `demos-leads`: the app's only
// `PutEvents`, kept with the transports so `lint:chokepoint` finds it in one place. One event per call,
// 2 s and exactly one attempt (the SDK never retries, `maxAttempts: 1`, and neither does this code), so
// a slow answer never becomes a duplicate; a call the bus answers with a failed entry is an error too.
// IAM: `events:PutEvents` on that one bus (infra/leads.ts, and the boundary's LeadsBus).
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { awsClientConfig } from "../../lib/clients";
import { LEADS_EVENT_BUS, LEADS_EVENT_SOURCE, type LeadEventPublisher } from "../../leads/events";

const EVENTS_TIMEOUTS = { requestTimeoutMs: 2_000, connectionTimeoutMs: 1_000, maxAttempts: 1 } as const;

export class LeadEventRefused extends Error {
  override readonly name = "LeadEventRefused";
}

export function eventBridgeLeadEvents(client: Pick<EventBridgeClient, "send"> = new EventBridgeClient(awsClientConfig(EVENTS_TIMEOUTS))): LeadEventPublisher {
  return {
    async publish(event) {
      const answer = await client.send(
        new PutEventsCommand({ Entries: [{ EventBusName: LEADS_EVENT_BUS, Source: LEADS_EVENT_SOURCE, DetailType: event.type, Detail: JSON.stringify(event.detail) }] }),
      );
      // Only the error code: the entry carries the email.
      if ((answer.FailedEntryCount ?? 0) > 0) throw new LeadEventRefused(answer.Entries?.[0]?.ErrorCode ?? "FailedEntry");
    },
  };
}
