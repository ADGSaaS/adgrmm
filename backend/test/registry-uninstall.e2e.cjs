// Removing a program by its own registry entry, against a real database: the inventory stores the ids and facts, the list returns them,
// and the queued task names the target by id only, for a device that is online, visible and really has that program.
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
const fails = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(String(e.message ?? e)); } };

(async () => {
    require("reflect-metadata");
    const { NestFactory } = require("@nestjs/core");
    const dist = path.resolve(process.cwd(), "dist");
    const { AppModule } = require(path.join(dist, "app.module.js"));
    const { AgentsService } = require(path.join(dist, "agents/agents.service.js"));
    const { DevicesService } = require(path.join(dist, "devices/devices.service.js"));
    const { RegistryUninstallService } = require(path.join(dist, "software-library/registry-uninstall.service.js"));
    const { PrismaService } = require(path.join(dist, "storage/prisma.service.js"));

    const app = await NestFactory.createApplicationContext(AppModule, { logger: ["error"] });
    const agents = app.get(AgentsService, { strict: false });
    const devices = app.get(DevicesService, { strict: false });
    const uninstall = app.get(RegistryUninstallService, { strict: false });
    const prisma = app.get(PrismaService, { strict: false });

    const org = await prisma.organizations.upsert({ where: { slug: "default" }, create: { name: "Default Organization", slug: "default" }, update: {} });
    const stamp = Date.now();
    const client = await prisma.clients.create({ data: { organization_id: org.id, name: `Uninstall ${stamp}` } });
    const site = await prisma.sites.create({ data: { client_id: client.id, name: "HQ" } });
    const mk = async (label, online = true) => {
        const dev = await prisma.devices.create({ data: { site_id: site.id, hostname: `PC-${label}-${stamp}`, operating_system: "Windows 11 Pro" } });
        const agent = await prisma.agents.create({ data: { device_id: dev.id, agent_uuid: crypto.randomUUID(), version: "1.3.63", last_check_in_at: online ? new Date() : new Date(Date.now() - 3600_000), facts: { os: "windows" } } });
        return { dev, agent };
    };
    const A = "aaaaaaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbbbbbb", C = "cccccccccccccccccccc", D = "dddddddddddddddddddd";
    const d = await mk("online");
    await agents.replaceSoftwareInventory(d.agent.id, [
        { name: "7-Zip", version: "23", regId: A, uninstall: { silent: "quiet", hasUninstallString: true, msi: false, refused: null, security: false, evil: "x" } },
        { name: "Sophos Endpoint Agent", regId: B, uninstall: { silent: "quiet", hasUninstallString: true, msi: false, refused: null, security: true } },
        { name: "ADG RMM Agent", regId: C, uninstall: { silent: "refused", hasUninstallString: true, msi: false, refused: "This is the ADG RMM agent itself.", security: false } },
        { name: "Teams", regId: D, scope: "user", user: "PC\\alice", uninstall: { silent: "none", hasUninstallString: true, msi: false, refused: null, security: false } },
        { name: "Old agent item" },
        { name: "Bad id", regId: "../../x; calc" },
    ]);
    const list = await devices.listSoftware(d.dev.id);
    const zip = list.find((x) => x.name === "7-Zip");
    check("the list returns the id and the cleaned facts", zip.regId === A && zip.uninstall.silent === "quiet" && !("evil" in zip.uninstall), zip);
    check("an item from an older agent has no id and no facts", (() => { const o = list.find((x) => x.name === "Old agent item"); return o.regId === null && o.uninstall === null; })());
    check("a malformed id is never stored", list.find((x) => x.name === "Bad id").regId === null);

    const queue = (body, dev = d.dev.id) => uninstall.queue(dev, body, null, org.id);
    const r1 = await queue({ regId: A });
    const task = await prisma.agent_tasks.findUnique({ where: { id: r1.taskId } });
    check("a removal becomes one software_install task naming the target by id only", task.type === "software_install" && task.payload.method === "registry" && task.payload.action === "uninstall" && task.payload.regId === A && task.status === "queued" && !JSON.stringify(task.payload).includes("exe"), task.payload);
    check("the same program is not queued twice", await fails(() => queue({ regId: A }), /already waiting/));
    check("the agent itself is refused with its reason", await fails(() => queue({ regId: C }), /agent itself/));
    check("security software needs the confirm flag", await fails(() => queue({ regId: B }), /security software/));
    const r2 = await queue({ regId: B, confirmSecurity: true });
    check("security software with the flag is queued and carries it", (await prisma.agent_tasks.findUnique({ where: { id: r2.taskId } })).payload.confirmSecurity === true);
    const r3 = await queue({ regId: D, mode: "interactive" });
    check("a per-user item is queued with its user for the history", (await prisma.agent_tasks.findUnique({ where: { id: r3.taskId } })).payload.runAs.user === "PC\\alice");
    check("an id that is not on this device is refused", await fails(() => queue({ regId: "eeeeeeeeeeeeeeeeeeee" }), /not in this device/));
    check("an id that is not an id is refused", await fails(() => queue({ regId: "x; calc" }), /Choose a program/));
    check("custom switches with shell characters are refused", await fails(() => queue({ regId: A, mode: "custom", customArgs: "/S & calc" }), /may not contain/));

    const other = await mk("other");
    check("an id from another device is refused", await fails(() => queue({ regId: A }, other.dev.id), /not in this device/));
    const off = await mk("offline", false);
    await agents.replaceSoftwareInventory(off.agent.id, [{ name: "7-Zip", regId: A, uninstall: { silent: "quiet", hasUninstallString: true } }]);
    check("an offline device is refused rather than queued for later", await fails(() => queue({ regId: A }, off.dev.id), /offline/));
    check("a device that does not exist is refused", await fails(() => queue({ regId: A }, crypto.randomUUID()), /not found|no agent/i));

    await agents.replaceSoftwareInventory(d.agent.id, [{ name: "7-Zip", version: "23", regId: A, uninstall: { silent: "quiet", hasUninstallString: true } }]);
    check("a later report replaces the old one (the id of a removed program is gone)", (await devices.listSoftware(d.dev.id)).length === 1);

    // presence: the ping and any other authenticated call both keep the device online
    const stale = await mk("stale", false);
    await prisma.agents.updateMany({ where: { id: stale.agent.id }, data: { last_check_in_at: new Date(Date.now() - 3600_000) } });
    await agents.updateFacts(stale.agent.id, { user: "PC\\alice", agentHealth: { sessions: [{ id: 1, state: "Active", user: "PC\\alice", locked: true }], unattended: true, lateSec: 5, extra: "x" } });
    const row = await prisma.agents.findUnique({ where: { id: stale.agent.id } });
    check("a ping with health refreshes presence and stores the cleaned health", Date.now() - row.last_check_in_at.getTime() < 60_000 && row.facts.agent_health.unattended === true && row.facts.agent_health.sessions[0].locked === true && !("extra" in row.facts.agent_health), row.facts);

    await app.close();
    console.log(failed ? `${failed} FAILED` : "ALL PASSED");
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
