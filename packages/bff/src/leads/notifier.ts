// What `LeadNotifier` does (docs/architecture-guests.md §9, §17, FL-126; its Lambda entry is
// handlers/lead-notifier.ts): invoked asynchronously by the Bff when a self-signup verifies its mobile
// (the enrolment of the SMS code, never a later sign-in) with only `{leadId}`; a lead still pending its
// mobile is skipped. It re-reads the lead, sends at most one notice per lead (a conditional claim on `notifiedAtReal`, given back if the send
// fails so the asynchronous retry can try again), at most 100 per real day, never for a QA lead and
// never while `LeadNotifyEmail` is `not-configured`. Every outcome is audited without the email.
// It is also the one Lambda that publishes the lead events of the shared bus (leads/events.ts): at the
// enrolment, `lead.verificado` (whatever the notice does); and, invoked by the registration with
// `event: "REGISTERED"`, `lead.registrado` and nothing else.
import type { RepoContext } from "../connector/codec";
import type { Connector } from "../connector/port";
import type { Logger } from "../lib/log";
import type { LeadNoticeTransport } from "../outbound/transports/lead-notice";
import type { SignupCaps } from "../guests/caps";
import { leadNotice, leadNoticeRecipient } from "./notice";
import { LeadNoticeRequest } from "../guests/provision";
import { isPhonePendingLead, isTestLead } from "./records";
import type { LeadsRepo } from "./repo";
import { auditEdge } from "../guests/service-deps";
import { type LeadEventPublisher, type PublishOutcome, publishLeadEvent, registeredEvent, verifiedEvent } from "./events";

export interface LeadNotifierDeps {
  readonly ctx: RepoContext;
  readonly connector: Pick<Connector, "write">;
  readonly leads: LeadsRepo;
  readonly caps: SignupCaps;
  readonly transport: LeadNoticeTransport;
  /** Value of the `LeadNotifyEmail` secret. */
  readonly mailbox: () => string;
  /** The shared lead-events bus (outbound/transports/lead-events.ts, or the memory double). */
  readonly events: LeadEventPublisher;
  readonly log: Logger;
}

export type LeadNotifierOutcome = "SENT" | "ALREADY_SENT" | "NO_LEAD" | "QA_LEAD" | "PHONE_PENDING" | "NOT_CONFIGURED" | "DAILY_CAP" | `REGISTERED_${PublishOutcome}`;

export async function notifyLead(raw: unknown, deps: LeadNotifierDeps): Promise<LeadNotifierOutcome> {
  const { leadId, event } = LeadNoticeRequest.parse(raw);
  if (event === "REGISTERED") {
    const registered = await deps.leads.getLead(leadId);
    if (!registered) return "NO_LEAD";
    return `REGISTERED_${await publishLeadEvent(deps.events, registered, registeredEvent(registered, deps.ctx.now()), deps.log)}`;
  }
  const skip = async (outcome: Exclude<LeadNotifierOutcome, "SENT">): Promise<LeadNotifierOutcome> => {
    if (outcome !== "ALREADY_SENT") await auditEdge(deps, { action: "LEAD_NOTICE_SKIPPED", outcome, refs: { leadRef: leadId } });
    return outcome;
  };
  const lead = await deps.leads.getLead(leadId);
  if (!lead) return skip("NO_LEAD");
  if (isTestLead(lead)) return skip("QA_LEAD");
  // Not a lead for Craftech until its mobile is verified (docs/architecture-guests.md §17).
  if (isPhonePendingLead(lead)) return skip("PHONE_PENDING");
  // Before the notice and whatever it does (a cap, no mailbox, already sent): the contact gets its mobile.
  await publishLeadEvent(deps.events, lead, verifiedEvent(lead, deps.ctx.now()), deps.log);
  if (lead.notifiedAtReal) return skip("ALREADY_SENT");
  const to = leadNoticeRecipient(deps.mailbox());
  if (!to) return skip("NOT_CONFIGURED");
  if (!(await deps.caps.leadNotice())) return skip("DAILY_CAP");
  if (!(await deps.leads.claimNotice(leadId))) return skip("ALREADY_SENT");
  try {
    await deps.transport.send(leadNotice(lead, to));
  } catch (error) {
    await deps.leads.releaseNotice(leadId).catch(() => undefined);
    throw error;
  }
  await auditEdge(deps, { action: "LEAD_NOTICE_SENT", outcome: "SENT", refs: { leadRef: leadId } });
  return "SENT";
}
