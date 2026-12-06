// The lead events of this demo for the shared bus `demos-leads` (EventBridge, Demos account, created by
// the `craftech/demos` project, which turns them into HubSpot contacts; docs/architecture-guests.md
// §19). This demo only publishes, and never talks to HubSpot:
//
//   lead.registrado     the account confirmed its email      LeadNotifier, invoked by the registration
//   lead.verificado     the account verified its mobile      LeadNotifier, at the enrolment (where the
//                                                            lead notice goes)
//   cuenta.bloqueada    an operator blocked the account      scripts/console/block.ts
//   cuenta.desbloqueada an operator unblocked it             scripts/console/block.ts --off
//
// Never for an excluded account: `@craftech.io`, the SES mailbox simulator, the scenario runner's (a
// QA lead, marked by the server), an account that did not accept to be contacted, and any account that
// is not a self-signup lead (staff and `guest-NN` have none). Publishing is best effort: a failure is
// one operation line (`lead.event_failed`, no email) and the person's flow goes on; the shared
// reconciliation recovers it. The one PutEvents call lives in outbound/transports/lead-events.ts.
import type { Logger } from "../lib/log";
import type { Lead } from "./records";

export const LEADS_EVENT_BUS = "demos-leads";
export const LEADS_EVENT_SOURCE = "craftech.demos";
export const LEADS_EVENT_DEMO = "reclamo";

export const LEAD_EVENT = {
  REGISTERED: "lead.registrado",
  VERIFIED: "lead.verificado",
  BLOCKED: "cuenta.bloqueada",
  UNBLOCKED: "cuenta.desbloqueada",
} as const;
export type LeadEventType = (typeof LEAD_EVENT)[keyof typeof LEAD_EVENT];

/** The `Detail` of the shared contract (version 1); field names are the contract's. */
export interface LeadEventDetail {
  readonly version: 1;
  readonly demo: typeof LEADS_EVENT_DEMO;
  readonly cuentaId: string;
  readonly email: string;
  readonly nombre?: string;
  readonly empresa?: string;
  readonly cargo?: string;
  readonly telefono?: string;
  readonly idioma?: "es" | "en";
  readonly consentimientoContacto?: boolean;
  readonly consentimientoVersion?: string;
  readonly utmSource?: string;
  readonly utmCampaign?: string;
  readonly ocurrioEn: string;
}

export interface LeadEvent {
  readonly type: LeadEventType;
  readonly detail: LeadEventDetail;
}

/** The port of the bus: tests and local runs pass the memory double (leads/events-doubles.ts). */
export interface LeadEventPublisher {
  publish(event: LeadEvent): Promise<void>;
}

const EXCLUDED_DOMAINS = ["craftech.io", "simulator.amazonses.com"];

/** Why a lead never reaches the bus, or `undefined` when it does. */
export function leadEventExclusion(lead: Pick<Lead, "email" | "qa" | "consents">): "TEST_ACCOUNT" | "EXCLUDED_DOMAIN" | "NO_CONTACT_CONSENT" | undefined {
  if (lead.qa !== undefined) return "TEST_ACCOUNT";
  const domain = lead.email.trim().toLowerCase().split("@").at(-1) ?? "";
  if (EXCLUDED_DOMAINS.some((excluded) => domain === excluded || domain.endsWith(`.${excluded}`))) return "EXCLUDED_DOMAIN";
  if (!lead.consents.contact.accepted) return "NO_CONTACT_CONSENT";
  return undefined;
}

const base = (lead: Pick<Lead, "sub" | "email">, at: Date): Pick<LeadEventDetail, "version" | "demo" | "cuentaId" | "email" | "ocurrioEn"> => ({
  version: 1,
  demo: LEADS_EVENT_DEMO,
  cuentaId: lead.sub,
  email: lead.email.trim().toLowerCase(),
  ocurrioEn: at.toISOString(),
});

/** `lead.registrado`: what the person gave at the sign-up, at the confirmation of the email. */
export function registeredEvent(lead: Lead, at: Date): LeadEvent {
  return {
    type: LEAD_EVENT.REGISTERED,
    detail: {
      ...base(lead, at),
      ...(lead.name ? { nombre: lead.name } : {}),
      ...(lead.company ? { empresa: lead.company } : {}),
      ...(lead.jobTitle ? { cargo: lead.jobTitle } : {}),
      idioma: lead.locale,
      consentimientoContacto: lead.consents.contact.accepted,
      consentimientoVersion: lead.consents.contact.textVersion,
      ...(lead.utm?.source ? { utmSource: lead.utm.source } : {}),
      ...(lead.utm?.campaign ? { utmCampaign: lead.utm.campaign } : {}),
    },
  };
}

/** `lead.verificado`: the verified mobile, at the enrolment. */
export function verifiedEvent(lead: Lead, at: Date): LeadEvent | undefined {
  if (lead.phoneStatus !== "VERIFIED" || !lead.phone) return undefined;
  return { type: LEAD_EVENT.VERIFIED, detail: { ...base(lead, at), telefono: lead.phone } };
}

/** `cuenta.bloqueada` / `cuenta.desbloqueada`, from the operator's command. */
export function accountEvent(lead: Pick<Lead, "sub" | "email">, blocked: boolean, at: Date): LeadEvent {
  return { type: blocked ? LEAD_EVENT.BLOCKED : LEAD_EVENT.UNBLOCKED, detail: base(lead, at) };
}

export type PublishOutcome = "PUBLISHED" | "EXCLUDED" | "FAILED";

/** Best effort: a refused or failed publish is one operation line without the email, never an error. */
export async function publishLeadEvent(publisher: LeadEventPublisher, lead: Pick<Lead, "email" | "qa" | "consents">, event: LeadEvent | undefined, log: Pick<Logger, "warn">): Promise<PublishOutcome> {
  if (!event || leadEventExclusion(lead)) return "EXCLUDED";
  try {
    await publisher.publish(event);
    return "PUBLISHED";
  } catch (error) {
    log.warn("lead.event_failed", { detailType: event.type, errorName: error instanceof Error ? error.name : "UnknownError" });
    return "FAILED";
  }
}
