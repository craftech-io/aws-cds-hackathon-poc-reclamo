// What the public procedures of the self-signup need (docs/architecture-guests.md §4), as one
// explicit bundle so the Lambda, the local flows and the unit tests build the same service over
// different adapters (DynamoDB or memory, Cognito or its fake, DNS or a stub).
import { randomBytes } from "node:crypto";
import type { RepoContext } from "../connector/codec";
import type { Connector } from "../connector/port";
import type { Logger } from "../lib/log";
import { ulid } from "../lib/crypto";
import { maskAuditRefs } from "../auth/audit";
import type { SignupCaps } from "./caps";
import type { GuestCognito } from "./cognito-port";
import type { MailDomainResolver } from "./email-domain";
import { base32, type LeadHashes } from "../leads/keys";
import type { ProvisionInvoker } from "./provision";
import { type EdgeAuditEntry, type LeadsRepo, edgeAuditOp } from "../leads/repo";

export interface SignupServiceDeps {
  readonly ctx: RepoContext;
  readonly connector: Pick<Connector, "audit" | "transact" | "write" | "worlds">;
  readonly leads: LeadsRepo;
  readonly caps: SignupCaps;
  readonly cognito: GuestCognito;
  /** Id of the `GuestSignupClient`, written in every request for the pre-sign-up trigger. */
  readonly clientId: string;
  readonly hashes: LeadHashes;
  readonly resolver: MailDomainResolver;
  readonly invoker: ProvisionInvoker;
  /** The pool sends its emails through the app's SES identity (DKIM verified, `DEVELOPER`). */
  readonly mailReady: () => boolean;
  readonly newSignupId?: () => string;
  readonly log: Logger;
}

/** 128 random bits in base32: the id of one form (`signupId`), kept only in the tab's sessionStorage. */
export function randomSignupId(): string {
  return base32(randomBytes(16)).slice(0, 26);
}

/** Audits a refusal or an event of the public edge; a failed audit never changes the answer. */
export async function auditEdge(deps: { readonly connector: Pick<Connector, "write">; readonly ctx: RepoContext; readonly log: Logger }, entry: EdgeAuditEntry): Promise<void> {
  const now = deps.ctx.now();
  try {
    await deps.connector.write(edgeAuditOp({ ...entry, refs: maskAuditRefs(entry.refs, deps.log) }, ulid(now.getTime()), now));
  } catch (error) {
    deps.log.error("signup.audit_failed", { action: entry.action, errorName: error instanceof Error ? error.name : "UnknownError" });
  }
}

/**
 * The asynchronous invocation after a registration. The scenario runner's world goes to the queue at
 * once (a failure leaves the ticket for the janitor's pass). A visitor's world and its lead notice wait
 * for the account's mobile (§17); its `lead.registrado` (leads/events.ts) goes now, through
 * `LeadNotifier`, which excludes what the shared contract excludes. Never awaited for the person: a
 * failure is one line.
 */
export async function afterRegistration(deps: Pick<SignupServiceDeps, "invoker" | "log">, registered: { readonly worldId: string; readonly requestId?: string }, leadId: string): Promise<void> {
  try {
    if (registered.requestId !== undefined) await deps.invoker.createWorld({ kind: "WORLD_CREATE", worldId: registered.worldId, requestId: registered.requestId });
    else await deps.invoker.notifyLead({ leadId, event: "REGISTERED" });
  } catch (error) {
    deps.log.warn("signup.invoke_failed", { errorName: error instanceof Error ? error.name : "UnknownError" });
  }
}
