// The lead events of the shared bus `demos-leads` (docs/architecture-guests.md §19, FL-133): the right
// event at each moment, nothing for an excluded account, and a failed publish never breaks a flow.
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, describe, expect, it } from "vitest";
import { createSignupHarness, silentLogger, startInput } from "../guests/testing/harness";
import { createLogger } from "../lib/log";
import { eventBridgeLeadEvents } from "../outbound/transports/lead-events";
import { LEAD_EVENT, accountEvent, leadEventExclusion, publishLeadEvent, registeredEvent } from "./events";
import { memoryLeadEvents } from "./events-doubles";
import { type LeadNotifierDeps, notifyLead } from "./notifier";
import type { Lead } from "./records";

const EMAIL = "ana.prospecto@empresa-ficticia.ar";

async function confirmed(overrides: Parameters<typeof startInput>[0] = {}) {
  const harness = await createSignupHarness().ready();
  const email = typeof overrides.email === "string" ? overrides.email : EMAIL;
  const started = await harness.signup.start(startInput({ acceptContact: true, ...overrides }), "203.0.113.7");
  if (started.status !== "CODE_SENT") throw new Error(started.status);
  await harness.signup.confirm({ signupId: started.signupId, code: harness.cognito.lastCode(email) ?? "" });
  const sub = harness.cognito.user(email)?.sub ?? "";
  const events = memoryLeadEvents();
  const lines: string[] = [];
  const sent: unknown[] = [];
  const deps: LeadNotifierDeps = {
    ctx: harness.ctx,
    connector: harness.connector,
    leads: harness.leads,
    caps: harness.caps,
    transport: { send: async (notice) => void sent.push(notice) },
    mailbox: () => "ventas@craftech.io",
    events,
    log: createLogger({ sink: (line) => void lines.push(line) }),
  };
  return { harness, sub, events, deps, lines, sent };
}

describe("lead events of the shared bus [FL-133]", () => {
  it("[FL-133] lead.registrado at the registration: what the form gave, the language, the consent and the campaign", async () => {
    const r = await confirmed({ name: "Ana", utm: { source: "linkedin", campaign: "q4" } });
    expect(r.harness.invoked.notices).toEqual([{ leadId: r.sub, event: "REGISTERED" }]);
    expect(await notifyLead({ leadId: r.sub, event: "REGISTERED" }, r.deps)).toBe("REGISTERED_PUBLISHED");
    expect(r.events.published).toEqual([
      {
        type: "lead.registrado",
        detail: {
          version: 1,
          demo: "reclamo",
          cuentaId: r.sub,
          email: EMAIL,
          nombre: "Ana",
          idioma: "es",
          consentimientoContacto: true,
          consentimientoVersion: "signup-v2",
          utmSource: "linkedin",
          utmCampaign: "q4",
          ocurrioEn: r.harness.now().toISOString(),
        },
      },
    ]);
    // The registration event sends no notice: the notice waits for the mobile.
    expect(r.sent).toEqual([]);
  });

  it("[FL-133] lead.verificado at the enrolment, with the verified mobile, whatever the notice does after", async () => {
    const r = await confirmed();
    await r.harness.enrolPhone(r.sub);
    expect(await notifyLead({ leadId: r.sub }, r.deps)).toBe("SENT");
    expect(r.events.published).toEqual([{ type: "lead.verificado", detail: { version: 1, demo: "reclamo", cuentaId: r.sub, email: EMAIL, telefono: "+5491155550100", ocurrioEn: r.harness.now().toISOString() } }]);
    // A second invocation sends no second notice, and a pending mobile publishes nothing.
    const pending = await confirmed({ email: "beto@empresa-ficticia.ar" });
    expect(await notifyLead({ leadId: pending.sub }, pending.deps)).toBe("PHONE_PENDING");
    expect(pending.events.published).toEqual([]);
  });

  it("[FL-133] a publish that fails is one line without the email, and neither the registration nor the notice breaks", async () => {
    const r = await confirmed();
    r.events.failNext();
    expect(await notifyLead({ leadId: r.sub, event: "REGISTERED" }, r.deps)).toBe("REGISTERED_FAILED");
    await r.harness.enrolPhone(r.sub);
    r.events.failNext();
    expect(await notifyLead({ leadId: r.sub }, r.deps)).toBe("SENT");
    expect(r.sent).toHaveLength(1);
    const failed = r.lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.message === "lead.event_failed");
    expect(failed.map((line) => line.detailType)).toEqual(["lead.registrado", "lead.verificado"]);
    expect(r.lines.join("\n")).not.toContain(EMAIL);
    expect(r.lines.join("\n")).not.toContain("+5491155550100");
  });

  it("[FL-133] publishes nothing for an excluded account: @craftech.io, the mailbox simulator, the scenario runner's, no contact consent", async () => {
    const lead = (overrides: Partial<Lead>): Pick<Lead, "email" | "qa" | "consents"> => ({
      email: EMAIL,
      consents: { terms: { acceptedAtReal: "2026-12-06T12:00:00.000Z", textVersion: "signup-v2" }, contact: { accepted: true, textVersion: "signup-v2" } },
      ...overrides,
    });
    expect(leadEventExclusion(lead({}))).toBeUndefined();
    expect(leadEventExclusion(lead({ email: "lucia@craftech.io" }))).toBe("EXCLUDED_DOMAIN");
    expect(leadEventExclusion(lead({ email: "Ventas@Equipo.Craftech.io" }))).toBe("EXCLUDED_DOMAIN");
    expect(leadEventExclusion(lead({ email: "success+qa-r1-su1@simulator.amazonses.com" }))).toBe("EXCLUDED_DOMAIN");
    expect(leadEventExclusion(lead({ qa: { runId: "r1", key: "su1" } }))).toBe("TEST_ACCOUNT");
    expect(leadEventExclusion(lead({ consents: { terms: { acceptedAtReal: "2026-12-06T12:00:00.000Z", textVersion: "signup-v2" }, contact: { accepted: false, textVersion: "signup-v2" } } }))).toBe("NO_CONTACT_CONSENT");

    const noConsent = await confirmed({ email: "carla@empresa-ficticia.ar", acceptContact: false });
    expect(await notifyLead({ leadId: noConsent.sub, event: "REGISTERED" }, noConsent.deps)).toBe("REGISTERED_EXCLUDED");
    await noConsent.harness.enrolPhone(noConsent.sub);
    await notifyLead({ leadId: noConsent.sub }, noConsent.deps);
    expect(noConsent.events.published).toEqual([]);

    const events = memoryLeadEvents();
    const ours = { sub: "s", email: "lucia@craftech.io", consents: lead({}).consents } as const;
    expect(await publishLeadEvent(events, ours, accountEvent(ours, true, new Date()), silentLogger())).toBe("EXCLUDED");
    expect(events.published).toEqual([]);
  });

  it("[FL-133] builds the account events of the operator's command with the contract's base fields only", () => {
    const at = new Date("2026-12-06T12:00:00.000Z");
    expect(accountEvent({ sub: "s-1", email: " Ana@Empresa-Ficticia.AR " }, true, at)).toEqual({ type: "cuenta.bloqueada", detail: { version: 1, demo: "reclamo", cuentaId: "s-1", email: "ana@empresa-ficticia.ar", ocurrioEn: at.toISOString() } });
    expect(accountEvent({ sub: "s-1", email: EMAIL }, false, at).type).toBe(LEAD_EVENT.UNBLOCKED);
    expect(Object.values(LEAD_EVENT)).toEqual(["lead.registrado", "lead.verificado", "cuenta.bloqueada", "cuenta.desbloqueada"]);
  });
});

describe("the PutEvents transport [FL-133]", () => {
  const eventBridge = mockClient(EventBridgeClient);
  afterEach(() => eventBridge.reset());
  const event = registeredEvent(
    {
      sub: "s-1",
      email: EMAIL,
      locale: "es",
      consents: { terms: { acceptedAtReal: "2026-12-06T12:00:00.000Z", textVersion: "signup-v2" }, contact: { accepted: true, textVersion: "signup-v2" } },
      sourcePoc: "reclamo-en-regla",
      emailHash: "a".repeat(64),
      worldId: "gs-abcdefgh23",
      signupAtReal: "2026-12-06T12:00:00.000Z",
      confirmedAtReal: "2026-12-06T12:00:00.000Z",
    },
    new Date("2026-12-06T12:00:00.000Z"),
  );

  it("[FL-133] puts one entry on demos-leads from craftech.demos, once, and reads a failed entry as an error without the email", async () => {
    eventBridge.on(PutEventsCommand).resolvesOnce({ FailedEntryCount: 0, Entries: [{ EventId: "e-1" }] }).resolvesOnce({ FailedEntryCount: 1, Entries: [{ ErrorCode: "AccessDeniedException" }] });
    const transport = eventBridgeLeadEvents(new EventBridgeClient({ region: "us-east-1", maxAttempts: 1 }));
    await transport.publish(event);
    const input = eventBridge.commandCalls(PutEventsCommand)[0]?.args[0].input;
    expect(input?.Entries).toEqual([{ EventBusName: "demos-leads", Source: "craftech.demos", DetailType: "lead.registrado", Detail: JSON.stringify(event.detail) }]);
    const refused = await transport.publish(event).catch((error: unknown) => error);
    expect(refused).toMatchObject({ name: "LeadEventRefused", message: "AccessDeniedException" });
    expect(String((refused as Error).message)).not.toContain(EMAIL);
    expect(eventBridge.commandCalls(PutEventsCommand)).toHaveLength(2);
  });
});
