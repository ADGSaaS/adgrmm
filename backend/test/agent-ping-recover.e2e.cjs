// An agent that comes back after a long gap must be recorded as checked in, whatever its report holds. Against a real database: a device that was
// silent for 35 hours pings with text the database cannot store (NUL, a lone surrogate), with over-long names, and with a bad facts blob;
// the check-in is still written, the unsafe text is cleaned, and the health block carries the new fields (error kind, outage, clock skew).
"use strict";

const crypto = require("node:crypto");
const path = require("node:path");

if (process.env.ADG_E2E_ALLOW !== "1" || !/e2e/.test(process.env.DATABASE_URL || "")) {
    console.error("Refusing to run: set ADG_E2E_ALLOW=1 and an e2e-named DATABASE_URL.");
    process.exit(2);
}
process.env.JWT_SECRET ||= "e2e-only-not-a-real-secret-e2e-only-not-a-real-secret";
process.env.DATA_ENCRYPTION_KEY ||= "e2e-only-data-key";
process.env.IMAP_POLL_ENABLED = "false";
process.env.NODE_ENV = "development";

let failed = 0;
function check(name, ok, extra) {
    if (!ok) failed++;
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && extra !== undefined ? `: ${JSON.stringify(extra)}` : ""}`);
}

(async () => {
    require("reflect-metadata");
    const { NestFactory } = require("@nestjs/core");
    const dist = path.resolve(process.cwd(), "dist");
    const { AppModule } = require(path.join(dist, "app.module.js"));
    const { AgentsService } = require(path.join(dist, "agents/agents.service.js"));
    const { PrismaService } = require(path.join(dist, "storage/prisma.service.js"));

    const app = await NestFactory.createApplicationContext(AppModule, { logger: ["error"] });
    const agents = app.get(AgentsService, { strict: false });
    const prisma = app.get(PrismaService, { strict: false });

    const org = await prisma.organizations.upsert({ where: { slug: "default" }, create: { name: "Default Organization", slug: "default" }, update: {} });
    const stamp = Date.now();
    const client = await prisma.clients.create({ data: { organization_id: org.id, name: `Recover ${stamp}` } });
    const site = await prisma.sites.create({ data: { client_id: client.id, name: "HQ" } });
    const dev = await prisma.devices.create({ data: { site_id: site.id, hostname: `PC-RECOVER-${stamp}`, operating_system: "Windows 11 Pro" } });
    const agent = await prisma.agents.create({ data: { device_id: dev.id, agent_uuid: crypto.randomUUID(), version: "1.3.63", last_check_in_at: new Date(Date.now() - 35 * 3600_000), facts: { os: "windows" } } });
    const read = () => prisma.agents.findUnique({ where: { id: agent.id } });
    const fresh = (row) => Date.now() - row.last_check_in_at.getTime() < 60_000;

    // an ordinary ping after 35 hours of silence
    await agents.updateFacts(agent.id, { hostname: "PC", version: "1.3.64", user: "alice", facts: { cpu: "x" } });
    let row = await read();
    check("a ping after 35 hours of silence is recorded at once", fresh(row), row.last_check_in_at);

    // text Postgres refuses: NUL and a lone surrogate, in names and deep inside the facts
    await prisma.agents.update({ where: { id: agent.id }, data: { last_check_in_at: new Date(Date.now() - 35 * 3600_000) } });
    await agents.updateFacts(agent.id, {
        hostname: "PC\u0000-NUL", version: "1.3.64\u0000", primaryIp: "10.0.0.5", user: "al\u0000ice\ud800",
        facts: { os: { caption: "Windows\u0000 11", nested: { list: ["a\u0000b", "\udc00lone"] } }, "key\u0000": 1, big: "x".repeat(10_000) },
    });
    row = await read();
    check("a report with NUL and lone surrogates still counts as a check-in", fresh(row), row.last_check_in_at);
    check("the text was cleaned, not refused", row.hostname === "PC-NUL" && row.version === "1.3.64", [row.hostname, row.version]);
    const device = row.facts.device;
    check("the facts were stored cleaned and cut", device && device.os.caption === "Windows 11" && device.os.nested.list[0] === "ab" && device.os.nested.list[1] === "lone" && device.key === 1 && device.big.length === 4000, device);
    check("the signed-in user was cleaned", row.facts.user === "alice", row.facts.user);

    // over-long names are cut (a name of any length used to be a 400 for the whole ping; the service cuts too)
    await prisma.agents.update({ where: { id: agent.id }, data: { last_check_in_at: new Date(Date.now() - 35 * 3600_000) } });
    await agents.updateFacts(agent.id, { hostname: "H".repeat(500), user: "U".repeat(900) });
    row = await read();
    check("over-long names are cut and the ping counted", fresh(row) && row.hostname.length === 100 && row.facts.user.length === 200, [row.hostname?.length, row.facts.user?.length]);

    // nothing but a check-in: no facts, no health
    await prisma.agents.update({ where: { id: agent.id }, data: { last_check_in_at: new Date(Date.now() - 35 * 3600_000) } });
    await agents.updateFacts(agent.id, { hostname: "PC", os: "windows" });
    check("a thin report (no facts, no health) counts as a check-in", fresh(await read()));

    // the health block after an outage
    const local = new Date(Date.now() - 3 * 3600_000).toISOString();
    await agents.updateFacts(agent.id, { agentHealth: { lastErrorKind: "tls", outageSec: 126000, outageFailures: 420, degraded: true, localUtc: local, lastError: "x", consecutiveFailures: 0 } });
    const h = (await read()).facts.agent_health;
    check("the health block keeps the error kind, the outage and the degraded flag", h.lastErrorKind === "tls" && h.outageSec === 126000 && h.outageFailures === 420 && h.degraded === true, h);
    check("the server works out how far the agent's clock is off (3 hours behind)", Math.abs(h.clockSkewSec - 3 * 3600) < 120, h.clockSkewSec);

    await prisma.devices.delete({ where: { id: dev.id } }).catch(() => undefined);
    await app.close();
    console.log(failed ? `${failed} FAILED` : "ALL PASSED");
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
