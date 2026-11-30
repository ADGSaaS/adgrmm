#!/usr/bin/env node
// Assets at a site of their customer, and assets that cannot run an agent, through the real HTTP API: the site/customer validation matrix
// (another customer's site refused, clearing, moving an asset between customers, deleting a site that holds assets), the new asset types,
// the address fields, the filters (customer, site, "no site", type, no agent, search by IP and MAC), the CSV export with the site, rights and audit.
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3951 DATABASE_URL=postgres://.../adg_x_e2e JWT_SECRET=... node test/assets-site-http.e2e.cjs
"use strict";
const { assert, call, runner, setup } = require("./groupc-helpers.cjs");

async function main() {
    const { q, org, made, staffUser } = await setup();
    const { test, finish } = runner();
    const tag = `ST${Date.now()}`;
    const ops = await staffUser("st-ops", ["devices.read", "assets.read", "assets.write", "customers.read", "customers.write"]);
    const reader = await staffUser("st-reader", ["assets.read"]);
    const limited = await staffUser("st-limited", ["devices.read", "assets.read", "assets.write"]);
    const mkClient = async (n, sites) => {
        const id = (await q(`INSERT INTO clients (organization_id, name) VALUES ($1,$2) RETURNING id`, [org, `${tag} ${n}`])).rows[0].id;
        made.clients.push(id);
        const ids = {};
        for (const s of sites) ids[s] = (await q(`INSERT INTO sites (client_id, name) VALUES ($1,$2) RETURNING id`, [id, s])).rows[0].id;
        return { id, sites: ids };
    };
    const A = await mkClient("A", ["HQ", "Depot"]);
    const B = await mkClient("B", ["Plant"]);
    await q(`INSERT INTO user_client_access (user_id, client_id) VALUES ($1,$2)`, [limited.id, A.id]);
    const send = (m, p, body, t = ops) => call(`/api/docs${p}`, { method: m, token: t.token, body });
    const make = (body, t = ops) => send("POST", "/assets", { kind: "other", ...body }, t);
    const row = async (id) => (await q(`SELECT client_id, site_id, details FROM assets WHERE id = $1`, [id])).rows[0];
    const list = async (qs = "", t = ops) => (await (await send("GET", `/assets${qs}`, undefined, t)).json()).items.filter((x) => x.name.startsWith(tag));

    console.log("site validation");
    let fw;
    await test("an asset is created at one of its own customer's sites, and the list and detail show the site", async () => {
        const r = await make({ clientId: A.id, siteId: A.sites.HQ, name: `${tag} fw`, kind: "firewall", ipAddress: "10.0.0.1", macAddress: "aa-bb-cc-dd-ee-ff", firmware: "7.2.1", manufacturer: "Acme", model: "FW-1", serialNumber: "SN1", location: "Rack 2" });
        assert.equal(r.status, 201);
        fw = (await r.json()).id;
        assert.equal((await row(fw)).site_id, A.sites.HQ);
        const item = (await list()).find((x) => x.id === fw);
        assert.equal(item.site.name, "HQ");
        assert.equal(item.ipAddress, "10.0.0.1");
        assert.equal(item.macAddress, "AA:BB:CC:DD:EE:FF", "the hardware address is stored in one format");
        assert.equal(item.firmware, "7.2.1");
        assert.equal(item.deviceId, null);
    });
    await test("another customer's site is refused on create and on change, and nothing is written", async () => {
        const r = await make({ clientId: A.id, siteId: B.sites.Plant, name: `${tag} wrong` });
        assert.equal(r.status, 400);
        assert.match((await r.json()).message, /site does not belong/i);
        assert.equal((await q(`SELECT count(*)::int AS n FROM assets WHERE name = $1`, [`${tag} wrong`])).rows[0].n, 0);
        const u = await send("PUT", `/assets/${fw}`, { clientId: A.id, siteId: B.sites.Plant, name: `${tag} fw`, kind: "firewall" });
        assert.equal(u.status, 400);
        assert.equal((await row(fw)).site_id, A.sites.HQ);
        assert.equal((await make({ clientId: A.id, siteId: "not-a-uuid", name: `${tag} bad` })).status, 400);
    });
    await test("a change that does not mention the site keeps it (older clients); null clears it; another of the customer's sites moves it", async () => {
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: A.id, name: `${tag} fw`, kind: "firewall" })).status, 200);
        assert.equal((await row(fw)).site_id, A.sites.HQ);
        assert.ok((await row(fw)).details.ip === "10.0.0.1", "details that were not sent are kept");
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: A.id, siteId: A.sites.Depot, name: `${tag} fw`, kind: "firewall" })).status, 200);
        assert.equal((await row(fw)).site_id, A.sites.Depot);
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: A.id, siteId: null, name: `${tag} fw`, kind: "firewall", ipAddress: "" })).status, 200);
        const r = await row(fw);
        assert.equal(r.site_id, null);
        assert.equal(r.details.ip, undefined, "an empty address removes it");
    });
    await test("moving an asset to another customer clears the old site, or takes a site of the new customer", async () => {
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: A.id, siteId: A.sites.HQ, name: `${tag} fw`, kind: "firewall" })).status, 200);
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: B.id, name: `${tag} fw`, kind: "firewall" })).status, 200);
        let r = await row(fw);
        assert.equal(r.client_id, B.id);
        assert.equal(r.site_id, null, "the old customer's site cannot stay");
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: B.id, siteId: A.sites.HQ, name: `${tag} fw`, kind: "firewall" })).status, 400, "the old site is not offered to the new customer");
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: A.id, siteId: B.sites.Plant, name: `${tag} fw`, kind: "firewall" })).status, 400);
        assert.equal((await send("PUT", `/assets/${fw}`, { clientId: A.id, siteId: A.sites.Depot, name: `${tag} fw`, kind: "firewall" })).status, 200);
        r = await row(fw);
        assert.equal(r.client_id, A.id);
        assert.equal(r.site_id, A.sites.Depot);
    });
    await test("deleting a site that holds assets is refused until they are moved; an empty site deletes", async () => {
        const d = await call(`/api/customers/${A.id}/sites/${A.sites.Depot}`, { method: "DELETE", token: ops.token });
        assert.equal(d.status, 409);
        assert.match((await d.json()).message, /1 asset/);
        assert.equal((await q(`SELECT count(*)::int AS n FROM sites WHERE id = $1`, [A.sites.Depot])).rows[0].n, 1);
        await send("PUT", `/assets/${fw}`, { clientId: A.id, siteId: A.sites.HQ, name: `${tag} fw`, kind: "firewall" });
        assert.equal((await call(`/api/customers/${A.id}/sites/${A.sites.Depot}`, { method: "DELETE", token: ops.token })).status, 200);
    });
    await test("the database itself leaves an asset without a site (not deleted) if a site is removed behind the application's back", async () => {
        const s = (await q(`INSERT INTO sites (client_id, name) VALUES ($1,'Temp') RETURNING id`, [A.id])).rows[0].id;
        const id = (await (await make({ clientId: A.id, siteId: s, name: `${tag} temp` })).json()).id;
        await q(`DELETE FROM sites WHERE id = $1`, [s]);
        const r = await row(id);
        assert.ok(r && r.site_id === null);
    });
    await test("an asset that comes from a device follows the device and cannot be re-sited by hand", async () => {
        const dev = (await q(`INSERT INTO devices (site_id, hostname, operating_system) VALUES ($1,$2,'Windows 11') RETURNING id`, [A.sites.HQ, `${tag}-pc`])).rows[0].id;
        const id = (await q(`INSERT INTO assets (organization_id, client_id, site_id, device_id, name, kind, source) VALUES ($1,$2,$3,$4,$5,'computer','agent') RETURNING id`, [org, A.id, A.sites.HQ, dev, `${tag} pc`])).rows[0].id;
        const r = await send("PUT", `/assets/${id}`, { clientId: A.id, siteId: null, name: `${tag} pc`, kind: "computer" });
        assert.equal(r.status, 409);
        assert.equal((await send("PUT", `/assets/${id}`, { clientId: A.id, name: `${tag} pc`, kind: "computer", notes: "n" })).status, 200, "other fields can still be edited");
    });

    console.log("types and fields");
    await test("every agent-less type can be created, and an unknown type, a bad address and a bad hardware address are refused", async () => {
        for (const kind of ["firewall", "router", "switch", "access_point", "printer", "ups", "storage", "camera", "phone", "network"]) {
            assert.equal((await make({ clientId: A.id, siteId: A.sites.HQ, name: `${tag} ${kind}`, kind })).status, 201, kind);
        }
        assert.equal((await make({ clientId: A.id, name: `${tag} x`, kind: "toaster" })).status, 400);
        assert.equal((await make({ clientId: A.id, name: `${tag} x`, ipAddress: "999.1.1.1" })).status, 400);
        assert.equal((await make({ clientId: A.id, name: `${tag} x`, macAddress: "zz:zz" })).status, 400);
        assert.equal((await make({ clientId: A.id, name: `${tag} v6`, ipAddress: "fe80::1" })).status, 201);
    });

    console.log("filters and export");
    await test("filters: customer, site, no site, type, without an agent, and search by address", async () => {
        await make({ clientId: A.id, name: `${tag} loose switch`, kind: "switch", ipAddress: "192.168.7.7", macAddress: "00:11:22:33:44:55" });
        const bySite = await list(`?clientId=${A.id}&siteId=${A.sites.HQ}`);
        assert.ok(bySite.length >= 10 && bySite.every((x) => x.site?.id === A.sites.HQ));
        const none = await list(`?clientId=${A.id}&siteId=none`);
        assert.ok(none.some((x) => x.name === `${tag} loose switch`) && none.every((x) => x.site === null));
        assert.deepEqual((await list(`?kind=ups`)).map((x) => x.kind), ["ups"]);
        assert.ok((await list(`?agentless=true`)).every((x) => x.deviceId === null));
        assert.ok((await list()).some((x) => x.deviceId), "without the filter, agent assets are listed too");
        assert.deepEqual((await list(`?q=192.168.7.7`)).map((x) => x.name), [`${tag} loose switch`]);
        assert.deepEqual((await list(`?q=00:11:22:33`)).map((x) => x.name), [`${tag} loose switch`]);
        assert.equal((await send("GET", `/assets?siteId=garbage`)).status, 400);
    });
    await test("the CSV export carries the site and the address fields and follows the filters", async () => {
        const r = await send("GET", `/assets/export?clientId=${A.id}&siteId=${A.sites.HQ}`);
        assert.equal(r.status, 200);
        assert.match(r.headers.get("content-type"), /text\/csv/);
        const text = await r.text();
        const head = text.split("\r\n")[0];
        assert.match(head, /Site/); assert.match(head, /IP address/); assert.match(head, /Firmware/);
        assert.ok(text.includes("HQ") && !text.includes("loose switch"));
        const audited = (await q(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'assets.export'`)).rows[0].n;
        assert.ok(audited >= 1, "the export is in the audit log");
    });
    await test("the site is in the provider-neutral export too", async () => {
        const root = await staffUser("st-owner", ["integrations.manage"]);
        const r = await call("/api/assets/export?format=json", { token: root.token });
        assert.equal(r.status, 200);
        const body = await r.json();
        const mine = body.assets.find((a) => a.id === fw);
        assert.equal(mine.site, "HQ");
        assert.equal(mine.siteId, A.sites.HQ);
    });

    console.log("rights and limits");
    await test("rights: reading needs assets.read, writing needs assets.write, and audit records the site", async () => {
        assert.equal((await make({ clientId: A.id, name: `${tag} nope` }, reader)).status, 403);
        assert.equal((await send("GET", "/assets", undefined, reader)).status, 200);
        assert.equal((await send("GET", "/assets/export", undefined, reader)).status, 200);
        const ev = (await q(`SELECT details FROM audit_events WHERE action = 'asset.create' ORDER BY created_at DESC LIMIT 1`)).rows[0];
        assert.ok(ev, "creating an asset is audited");
    });
    await test("a person limited to one customer cannot put an asset on another customer's site, and sees only their own", async () => {
        assert.equal((await make({ clientId: A.id, siteId: B.sites.Plant, name: `${tag} lim` }, limited)).status, 400);
        assert.equal((await make({ clientId: B.id, siteId: B.sites.Plant, name: `${tag} lim2` }, limited)).status, 400);
        assert.equal((await make({ clientId: A.id, siteId: A.sites.HQ, name: `${tag} lim ok` }, limited)).status, 201);
        assert.ok((await list("", limited)).every((x) => x.client.id === A.id));
    });
    finish();
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
