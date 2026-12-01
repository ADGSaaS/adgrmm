// A fake release server for the update checker tests: a plain web server that serves /version.txt (the installer's "release base"),
// and can be told to misbehave. Shared by updates-units.cjs, updates-service.e2e.cjs and updates-http.e2e.cjs.
"use strict";
const http = require("node:http");

/**
 * mode: ok | notfound | garbage | huge | redirect | prerelease | empty | slow | error
 * version: what version.txt says in mode ok.
 */
function startFakeRelease(port = 0) {
    const state = { mode: "ok", version: "0.3.1", hits: 0, userAgents: [], cookies: [], urls: [] };
    const server = http.createServer((req, res) => {
        state.hits++;
        state.userAgents.push(String(req.headers["user-agent"] ?? ""));
        state.cookies.push(String(req.headers["cookie"] ?? "") + String(req.headers["authorization"] ?? ""));
        state.urls.push(req.url);
        if (req.url !== "/version.txt") { res.writeHead(404); return res.end("not here"); }
        switch (state.mode) {
            case "ok": res.writeHead(200, { "content-type": "text/plain" }); return res.end(`${state.version}\n`);
            case "notfound": res.writeHead(404); return res.end("missing");
            case "garbage": res.writeHead(200); return res.end("<html>this is not a version</html>");
            case "empty": res.writeHead(200); return res.end("");
            case "prerelease": res.writeHead(200); return res.end("9.9.9-rc1\n");
            case "huge": res.writeHead(200); return res.end("1".repeat(300 * 1024));
            case "redirect": res.writeHead(302, { location: "http://other.invalid/version.txt" }); return res.end();
            case "error": res.writeHead(500); return res.end("boom");
            case "slow": return; // never answers
            default: res.writeHead(500); return res.end();
        }
    });
    return new Promise((resolve) => server.listen(port, "127.0.0.1", () => {
        resolve({ state, port: server.address().port, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
    }));
}

module.exports = { startFakeRelease };
