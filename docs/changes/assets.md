# Assets at a site, agent-less assets, and performance history in reports

Branch `feat-assets`. Two things: assets can be assigned to a site of their customer (and things that cannot run an agent are first class), and the
device report and the Performance tab can prove how busy a computer really was.

## 1. Assets at a customer and a site

What changed

* New nullable column `assets.site_id` (migration `20261130_assets_site`, additive). Existing assets keep working with no site; assets that come
  from a device with an agent are given their device's site by the migration and by the hourly sync, and follow the device when it is moved.
* The site must belong to the asset's customer (server side, create and change). Changing the customer without sending a site clears the old
  site; an older client that does not send `siteId` keeps the existing site. An asset from a device cannot be re-sited by hand (move the device).
* Deleting a site that still holds assets is refused (409, "Move or delete the assets first"). The database itself uses ON DELETE SET NULL as a safety net.
* New types: firewall, router, switch, access point, UPS, storage (NAS/SAN), camera, desk phone (the old "Network device" type stays). Network-type
  assets have IP address, MAC address (stored as `AA:BB:CC:DD:EE:FF`) and firmware, next to maker, model, serial, location (room, rack), purchase and
  warranty dates and notes. These live in the asset's `details`, so no further schema change. Discovery and SNMP hosts now map to switch, camera and storage.
* Asset page: Site selector in the form that follows the chosen customer (changing the customer clears it, only that customer's sites are offered,
  and a person with customer-write rights can add a site inline); Site filter (needs a customer; "No site" is offered), "Without an agent" filter,
  Group by site / customer / type, a Site column, search by IP and MAC, and Export CSV (same filters, includes the site; audited).
* Customers page: each site section lists that site's assets without an agent (and the customer's assets at no site under "No site"), with a link to
  the Assets page already filtered. The site list API counts `assets` per site.
* Exports: the provider-neutral export (`/api/assets/export`) gained `siteId` and `site` columns at the end, so an importer matching on the old columns is unaffected.
* Provider rule kept: everything goes through the built-in asset manager endpoints, which answer "managed elsewhere" while an external provider is on.
  Nothing else writes into assets directly (device moves and discovery already used the existing asset service).

Try it

1. Devices > Assets > Add an asset. Pick a customer: the Site list shows only that customer's sites. Pick another customer: the site resets.
2. With a customer that has no sites, use "Add a site" in the form, then save the asset. Add a firewall with IP, MAC and firmware.
3. Filter by customer, then site (and "No site"), by type, and "Without an agent"; group by site; search by an IP or MAC; Export CSV and check the Site column.
4. Customers > a customer > Sites view: expand a site and check the assets list.
5. Try to delete a site that has an asset: it is refused. Move the asset, then delete.
6. Move a device to another site: its asset follows.

## 2. Performance history in reports and export

What changed

* New report "Performance history" (Reports page, any scope; schedulable like every devices.read report, and usable as a section of a designed report).
  Per device and metric: min, average, median, 95th percentile (linear interpolation), max, share of readings above a high level (default 90%) and at
  or under a normal level (default 60%), how much of the period has data, and a verdict. CPU and memory are percent in use; disks are percent used.
  For one device it adds line charts (average, peak and the high level), the busiest moments, gaps of an hour or more, and plain findings such as
  "CPU stayed at or under 60% for 97% of the last 7 days". For many devices it names who stood out.
* The device's Export report (the All report) now has this section, with a range choice (24 hours, 7 days, 14 days). Scheduled All reports for a device or customer include it too.
* Performance tab: "Export this history" with a range (24h, 7d, 14d, 30d cut to what is kept, or custom dates): CSV of the measurements (one row per
  minute, capped at 150,000 readings with a clear message in the UI and the `X-Export-Note` header) and a PDF summary.
* Parameters: `hours` (instead of dates), `highPercent`, `normalPercent`. Endpoints: `GET /api/devices/:id/performance/export` and
  `GET /api/reports/run/performance-history?deviceId=...&format=pdf|csv|json`.

Honest limits

* Detailed CPU, memory and disk readings are kept for the check-run retention, 14 days by default (`CHECK_RUNS_RETENTION_DAYS`). A longer range is cut and every output says so.
  Only availability and lowest daily free disk space go back further (existing Availability and Disk space trend reports). There is no downsampled long-term CPU store.
* The agent measures about every 5 minutes; spikes shorter than that are not seen. Percentages count readings, not exact time.
* Gaps (device off or agent silent) are reported, never counted as idle. A fleet report covers at most 500 devices.

Try it

1. Device page > Overview > Export this history: pick 7 days, download CSV and PDF. Compare the PDF numbers with the graphs.
2. Export report > choose a range > PDF: find the Performance history section.
3. Reports > Performance history for a customer: change the high level to 80 and see the shares change.
4. Schedule the All report for a device (or the Performance history report for a customer) and use "send now".

## Unproven

* Browser checks of the forms and the report pages (desktop and 375 px) were not run in this build; type check, lint and `next build` pass.
* Not tested against real agent data or a real mail send; fixtures only.
* `test/public-surface.e2e.cjs` reports three `/api/demo/*` routes as open; this is independent of these changes.
* `test/reports.e2e.cjs` has one failing check ("an open ticket past its due time is overdue") in the ticket SLA report; unrelated code, not compared with a baseline run.
* The existing check that a found switch maps to type "network" was updated to "switch" (and camera to "camera").
