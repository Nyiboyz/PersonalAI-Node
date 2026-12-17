"use strict";
/** v3.10.0 Infra Check: sanitized plugin + approval-gated agent task.
 * Mock Playwright pages only — no real LAN, no real credentials.
 * Fake .invalid hosts + unit-test passwords prove config comes from
 * env/secret refs and never leaks into declarations/results/history. */
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ENV = {
  INFRA_NAS_URL: "https://nas.test.invalid:5001/",
  INFRA_NAS_USERNAME: "unit-nas-user", INFRA_NAS_PASSWORD: "unit-nas-pass",
  INFRA_PRINTER_URL: "http://printer.test.invalid/",
  INFRA_UNIFI_URL: "https://unifi.test.invalid:8443/",
  INFRA_UNIFI_USERNAME: "unit-unifi-user", INFRA_UNIFI_PASSWORD: "unit-unifi-pass",
  INFRA_FIREWALL_URL: "https://fw.test.invalid/",
  INFRA_FIREWALL_USERNAME: "unit-fw-user", INFRA_FIREWALL_PASSWORD: "unit-fw-pass",
  INFRA_PROXMOX_URL: "https://pve.test.invalid:8006/",
  INFRA_PROXMOX_USERNAME: "unit-pve-user", INFRA_PROXMOX_PASSWORD: "unit-pve-pass",
  INFRA_SPEEDTEST_URL: "https://speed.test.invalid/"
};
const SECRETS = Object.values(ENV).filter((v) => v.includes("unit-") || v.includes("test.invalid"));

// Minimal Playwright-page mock: selector set + fill/click recording.
function mockPage({ fields = [], text = "", title = "Device", onClick = null, gotoError = null } = {}) {
  const page = {
    fields: new Set(fields), fills: {}, clicks: [], visited: null, text,
    goto: async (url) => { page.visited = url; if (gotoError) throw new Error(gotoError(url)); },
    $: async (sel) => (page.fields.has(sel) ? { selector: sel } : null),
    fill: async (sel, value) => { page.fills[sel] = value; },
    click: async (sel) => { page.clicks.push(sel); if (onClick) onClick(page, sel); },
    waitForTimeout: async () => {}, waitForLoadState: async () => {},
    title: async () => title, url: () => page.visited || "about:blank",
    evaluate: async () => page.text,
    screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2, 3, 4]),
    keyboard: { press: async () => {} }
  };
  return page;
}
const loginPage = (userSel, submitSel, afterText) => mockPage({
  fields: [userSel, 'input[type="password"]', submitSel],
  text: "Sign in",
  onClick: (page, sel) => {
    if (sel === submitSel) { page.fields.clear(); page.text = afterText; }
  }
});
function mockBrowser(pages, calls = []) {
  return async (cfg) => {
    calls.push(cfg.target);
    const page = pages[cfg.target];
    assert.ok(page, `mock page for ${cfg.target}`);
    return { page, close: async () => {} };
  };
}
function allPages() {
  return {
    // NAS: two-step login (username -> Next -> password -> Log in).
    nas: mockPage({
      fields: ['input[name="username"]', 'button[type="submit"]'], text: "Welcome",
      onClick: (page, sel) => {
        if (sel === 'button[type="submit"]' && !page.fields.has('input[type="password"]')) {
          page.fields.add('input[type="password"]');
        } else if (sel === 'button[type="submit"]') {
          page.fields.clear(); page.text = "Storage pool healthy, volume 42% used";
        }
      }
    }),
    printer: mockPage({ fields: [], text: "Printer ready, toner 80%" }),
    unifi: loginPage('input[name="username"]', 'button[type="submit"]', "UniFi dashboard, 12 clients"),
    // Firewall: login never completes (password field stays).
    firewall: mockPage({
      fields: ["#usernamefld", 'input[type="password"]', 'input[type="submit"]'],
      text: "Login failed"
    }),
    proxmox: loginPage('input[name="username"]', 'button[type="submit"]', "Proxmox node online, 3 VMs"),
    speedtest: mockPage({
      fields: ["#start-button"], text: "Ready",
      onClick: (page) => { page.text = "Download 123.4 Mbps Upload 45.6 Mbps"; }
    })
  };
}

let app, server, base, ownerCookie, owner;
before(async () => {
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pai390-"));
  process.env.DISABLE_CRON = "1";
  // No Ollama in tests: point at a closed localhost port so declaration
  // refresh fails fast instead of resolving "ollama" via any proxy.
  process.env.OLLAMA_URL = "http://127.0.0.1:9";
  for (const key of Object.keys(process.env)) if (key.startsWith("INFRA_")) delete process.env[key];
  app = require("../src/server.js");
  server = app.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const setup = await fetch(base + "/api/setup", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Kyaw", email: "k@example.com", password: "long-password-1" })
  });
  assert.equal(setup.status, 201);
  ownerCookie = setup.headers.get("set-cookie").split(";")[0];
  owner = app._bridgeOwner();
});
after(() => { server.closeAllConnections?.(); server.close(); });

test("v3.10.0 plugin loads: ask-policy agent-task tool, no IPs/credentials in plugin files", () => {
  assert.equal(app.VERSION, "3.11.0");
  assert.ok(app._plugins().some((p) => p.id === "infra-check"));
  const tool = app._allTools().find((t) => t.id === "plugin:infra-check:run");
  assert.ok(tool);
  assert.equal(tool.kind, "plugin-agent-task");
  assert.equal(tool.policy, "ask");
  assert.equal(tool.enabled, true);
  // Validator: agent-task needs a task type and must never be auto.
  assert.ok(app._validatePluginManifest({ id: "ok-plugin", name: "x",
    tools: [{ id: "tool1", kind: "agent-task", policy: "auto", agentTask: "infra_check" }] })
    .some((e) => /never auto/.test(e)));
  assert.ok(app._validatePluginManifest({ id: "ok-plugin", name: "x",
    tools: [{ id: "tool1", kind: "agent-task", policy: "ask" }] })
    .some((e) => /agentTask/.test(e)));
  assert.deepEqual(app._validatePluginManifest({ id: "ok-plugin", name: "x",
    tools: [{ id: "tool1", kind: "agent-task", policy: "ask", agentTask: "infra_check" }] }), []);
  const root = path.join(__dirname, "..", "plugins", "infra-check");
  for (const file of ["plugin.json", "env.example", "README.md"]) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    assert.ok(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(text), `${file} must contain no IP addresses`);
    assert.ok(!/PASSWORD=\S+/.test(text.replace(/\{\{secret:[^}]+\}\}/g, "")),
      `${file} must contain no password values`);
  }
});

test("declaration: infra_check approval+schedule, configured booleans only, no leaks", () => {
  const declared = app._declaredInfraCheck(ENV);
  assert.equal(declared.configuredCount, 6);
  assert.equal(declared.approvalRequired, true);
  assert.equal(declared.schedule.cadence, "daily");
  assert.deepEqual(declared.targets.map((t) => [t.target, t.configured, t.hasCredentials]), [
    ["nas", true, true], ["printer", true, false], ["unifi", true, true],
    ["firewall", true, true], ["proxmox", true, true], ["speedtest", true, false]
  ]);
  const decl = app._publicDeclaration(app._buildDeclaration());
  const infra = decl.agentTasks.find((t) => t.type === "infra_check");
  assert.equal(infra.approvalRequired, true);
  assert.equal(infra.schedule.supported, true);
  assert.ok(decl.agentCapabilities.includes("infra_check"));
  assert.ok(decl.infraCheck, "heartbeat declaration carries infraCheck");
  const json = JSON.stringify({ declared, decl });
  for (const secret of SECRETS) assert.ok(!json.includes(secret), `declaration leaked ${secret}`);
});

test("approval gate + args guard: nothing runs unapproved, URLs/credentials in args rejected", async () => {
  const calls = [];
  const impl = mockBrowser(allPages(), calls);
  await assert.rejects(
    () => app._executeAgentTask(owner, "infra_check", { targets: "nas" },
      { source: "test", env: ENV, infraBrowserImpl: impl }),
    (e) => e.code === "APPROVAL_REQUIRED" && /NOT run/.test(e.message));
  await assert.rejects(
    () => app._executeAgentTask(owner, "infra_check", { targets: "nas" },
      { source: "test", env: ENV, infraBrowserImpl: impl,
        requestApproval: async () => ({ approved: false, status: "denied" }) }),
    (e) => e.code === "APPROVAL_REQUIRED");
  assert.deepEqual(calls, [], "browser never opened without approval");
  for (const bad of [{ url: "https://evil.test.invalid/" }, { password: "x" },
                     { ip: "10.0.0.1" }, { username: "x" }]) {
    await assert.rejects(
      () => app._executeAgentTask(owner, "infra_check", { targets: "nas", ...bad },
        { source: "test", approved: true, env: ENV, infraBrowserImpl: impl }),
      (e) => e.code === "INFRA_ARGS_NOT_ALLOWED");
  }
  await assert.rejects(
    () => app._executeAgentTask(owner, "infra_check", { targets: "toaster" },
      { source: "test", approved: true, env: ENV, infraBrowserImpl: impl }),
    /Unknown infra target/);
  assert.deepEqual(calls, []);
});

test("mock run all six targets: logins, screenshots, statuses, sanitized result", async () => {
  const pages = allPages(), calls = [];
  const r = await app._executeAgentTask(owner, "infra_check",
    { targets: "all", waitMs: 0, speedtestWaitMs: 0 },
    { source: "test", approved: true, env: ENV, infraBrowserImpl: mockBrowser(pages, calls) });
  assert.deepEqual(calls, ["nas", "printer", "unifi", "firewall", "proxmox", "speedtest"]);
  assert.equal(r.status, "done");
  assert.equal(r.ok, false, "partial: firewall login failed");
  const byTarget = Object.fromEntries(r.data.checks.map((c) => [c.target, c]));
  assert.equal(byTarget.nas.status, "ok");
  assert.equal(byTarget.nas.loginAttempted, true);
  assert.equal(pages.nas.visited, ENV.INFRA_NAS_URL);
  assert.equal(pages.nas.fills['input[name="username"]'], "unit-nas-user");
  assert.equal(pages.nas.fills['input[type="password"]'], "unit-nas-pass");
  assert.equal(byTarget.printer.status, "ok");
  assert.equal(byTarget.printer.loginAttempted, false);
  assert.equal(byTarget.unifi.status, "ok");
  assert.equal(byTarget.firewall.status, "login_failed");
  assert.equal(byTarget.proxmox.status, "ok");
  assert.equal(byTarget.speedtest.status, "ok");
  assert.equal(byTarget.speedtest.speedMbps, 123.4);
  assert.deepEqual(pages.speedtest.clicks, ["#start-button"]);
  // Screenshots: array + first inlined for Telegram, saved paths present.
  assert.equal(r.screenshots.length, 6);
  assert.ok(r.screenshots.every((s) => s.base64 && s.screenshot.startsWith("/api/images/")));
  assert.equal(r.screenshotBase64, r.screenshots[0].base64);
  assert.match(r.summary, /Infra check \(5\/6 ok\)/);
  assert.match(r.summary, /Firewall: login_failed/);
  // Nothing sensitive anywhere in the result.
  const json = JSON.stringify(r);
  for (const secret of SECRETS) assert.ok(!json.includes(secret), `result leaked ${secret}`);
  // History: counts only, no base64, no secrets.
  const history = app._db().agentTasks.filter((h) => h.taskType === "infra_check");
  const last = history[history.length - 1];
  assert.equal(last.hasScreenshot, true);
  assert.equal(last.screenshotCount, 6);
  assert.ok(!JSON.stringify(history).includes("base64"));
  for (const secret of SECRETS)
    assert.ok(!JSON.stringify(history).includes(secret), `history leaked ${secret}`);
});

test("unconfigured / bad config / browser missing are honest unavailable", async () => {
  const none = await app._executeAgentTask(owner, "infra_check", {},
    { source: "test", approved: true, env: {}, infraBrowserImpl: mockBrowser({}) });
  assert.equal(none.status, "unavailable");
  assert.match(none.summary, /INFRA_NAS_URL/);
  assert.match(none.summary, /Nothing was contacted/);

  const explicit = await app._executeAgentTask(owner, "infra_check", { targets: ["nas", "printer"] },
    { source: "test", approved: true,
      env: { INFRA_PRINTER_URL: ENV.INFRA_PRINTER_URL },
      infraBrowserImpl: mockBrowser({ printer: mockPage({ text: "ready" }) }) });
  assert.equal(explicit.data.checks[0].status, "not_configured");
  assert.equal(explicit.data.checks[1].status, "ok");

  // Embedded credentials + metadata address are refused at config time.
  const bad = app._declaredInfraCheck({
    INFRA_NAS_URL: "https://user:pass@nas.test.invalid/",
    INFRA_UNIFI_URL: "http://169.254.169.254/latest/meta-data/"
  });
  assert.equal(bad.configuredCount, 0);
  const badRun = await app._executeAgentTask(owner, "infra_check", { targets: "nas" },
    { source: "test", approved: true,
      env: { INFRA_NAS_URL: "https://user:unit-embedded-pass@nas.test.invalid/" },
      infraBrowserImpl: mockBrowser({}) });
  assert.equal(badRun.data.checks[0].status, "not_configured");
  assert.ok(!JSON.stringify(badRun).includes("unit-embedded-pass"));

  const noBrowser = await app._executeAgentTask(owner, "infra_check", { targets: "printer" },
    { source: "test", approved: true, env: { INFRA_PRINTER_URL: ENV.INFRA_PRINTER_URL },
      infraBrowserImpl: async () => { throw new Error("Playwright is not installed in this image."); } });
  assert.equal(noBrowser.status, "unavailable");
  assert.match(noBrowser.summary, /browser profile/);

  const unreachable = await app._executeAgentTask(owner, "infra_check", { targets: "printer" },
    { source: "test", approved: true, env: { INFRA_PRINTER_URL: ENV.INFRA_PRINTER_URL },
      infraBrowserImpl: mockBrowser({ printer: mockPage({
        gotoError: (url) => `page.goto: net::ERR_CONNECTION_TIMED_OUT at ${url}` }) }) });
  assert.equal(unreachable.data.checks[0].status, "error");
  assert.match(unreachable.data.checks[0].detail, /same LAN\/VLAN/);
  assert.ok(!JSON.stringify(unreachable).includes("printer.test.invalid"));
});

test("redirect guard: credentials never typed on a different host", async () => {
  const page = loginPage('input[name="username"]', 'button[type="submit"]', "x");
  page.url = () => "https://elsewhere.test.invalid/login";
  const r = await app._executeAgentTask(owner, "infra_check", { targets: "nas", waitMs: 0 },
    { source: "test", approved: true, env: ENV,
      infraBrowserImpl: mockBrowser({ nas: page }) });
  assert.equal(r.data.checks[0].status, "login_required");
  assert.equal(r.data.checks[0].loginAttempted, false);
  assert.deepEqual(page.fills, {});
  assert.ok(!JSON.stringify(r).includes("elsewhere.test.invalid"));
});

test("secret refs: {{secret:}} password + {{env:}} URL resolve at runtime only", async () => {
  const saved = await fetch(base + "/api/secrets", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: ownerCookie },
    body: JSON.stringify({ name: "infra_nas_password", value: "unit-secret-ref-pass" })
  });
  assert.equal(saved.status, 200);
  const pages = { nas: loginPage('input[name="username"]', 'button[type="submit"]', "DSM home") };
  const env = {
    REAL_NAS_URL: ENV.INFRA_NAS_URL,
    INFRA_NAS_URL: "{{env:REAL_NAS_URL}}",
    INFRA_NAS_USERNAME: "unit-nas-user",
    INFRA_NAS_PASSWORD: "{{secret:infra_nas_password}}"
  };
  const r = await app._executeAgentTask(owner, "infra_check", { targets: "nas", waitMs: 0 },
    { source: "test", approved: true, env, infraBrowserImpl: mockBrowser(pages) });
  assert.equal(r.data.checks[0].status, "ok");
  assert.equal(pages.nas.fills['input[type="password"]'], "unit-secret-ref-pass");
  assert.ok(!JSON.stringify(r).includes("unit-secret-ref-pass"));
});

test("plugin tool execution strips base64 (chat/model safe), keeps screenshot path", async () => {
  process.env.INFRA_PRINTER_URL = ENV.INFRA_PRINTER_URL;
  const page = mockPage({ text: "Printer ready" });
  app._setBrowserDriver(async (options) => {
    assert.equal(options.ignoreHTTPSErrors, true, "LAN self-signed certs accepted for infra");
    return { page, close: async () => {} };
  });
  try {
    const r = await app._executeTool(owner, "plugin:infra-check:run", { targets: "printer" });
    assert.equal(r.status, "done");
    assert.equal(r.screenshotCount, 1);
    assert.ok(r.screenshot.startsWith("/api/images/"));
    assert.ok(!JSON.stringify(r).includes("base64"));
    assert.ok(!JSON.stringify(r).includes("printer.test.invalid"));
  } finally {
    app._setBrowserDriver(null);
    delete process.env.INFRA_PRINTER_URL;
  }
});

test("bridge agent_task job: scheduled approved run returns screenshots; unapproved refused", async () => {
  const pages = { printer: mockPage({ text: "ready" }) };
  const r = await app._executeBridgeJob(
    { id: "job-390-infra", type: "agent_task",
      payload: { taskType: "infra_check", args: { targets: ["printer"] },
        approved: true, scheduleId: "daily-1", scheduled: true } },
    { agentOpts: { env: { INFRA_PRINTER_URL: ENV.INFRA_PRINTER_URL },
        infraBrowserImpl: mockBrowser(pages) } });
  assert.equal(r.taskType, "infra_check");
  assert.equal(r.scheduleId, "daily-1");
  assert.equal(r.screenshots.length, 1);
  assert.ok(r.screenshotBase64);
  assert.equal(r.modelUsed, null);
  await assert.rejects(
    () => app._executeBridgeJob(
      { id: "job-390-infra-2", type: "agent_task",
        payload: { taskType: "infra_check", args: { targets: ["printer"] } } },
      { agentOpts: { env: { INFRA_PRINTER_URL: ENV.INFRA_PRINTER_URL },
          infraBrowserImpl: mockBrowser(pages) } }),
    (e) => e.code === "APPROVAL_REQUIRED");
});

test("daily schedule: Yangon due logic + Node-local run once per day", async () => {
  const env = { INFRA_CHECK_DAILY_TIME: "08:00", INFRA_CHECK_DAILY_TARGETS: "printer",
    INFRA_PRINTER_URL: ENV.INFRA_PRINTER_URL };
  // 01:30 UTC = 08:00 Asia/Yangon.
  assert.equal(app._infraDailyDue(new Date("2026-12-17T01:30:00Z"), env, null).due, true);
  assert.equal(app._infraDailyDue(new Date("2026-12-17T01:29:00Z"), env, null).due, false);
  assert.equal(app._infraDailyDue(new Date("2026-12-17T05:00:00Z"), env, "2026-12-17").due, false);
  assert.equal(app._infraDailyDue(new Date("2026-12-17T01:30:00Z"), {}, null).due, false);
  assert.equal(app._infraDailyConfig({ INFRA_CHECK_DAILY_TIME: "25:99" }).enabled, false);

  app._db().infraCheck = {};
  const pages = { printer: mockPage({ text: "ready" }) };
  const first = await app._runInfraDailyIfDue({
    now: new Date("2026-12-17T01:30:00Z"), env, infraBrowserImpl: mockBrowser(pages) });
  assert.equal(first.ran, true);
  assert.equal(first.result.data.checks[0].status, "ok");
  const second = await app._runInfraDailyIfDue({
    now: new Date("2026-12-17T02:30:00Z"), env, infraBrowserImpl: mockBrowser(pages) });
  assert.equal(second.ran, false, "once per day");
});

test("API: agent-tasks lists infra targets; run needs approval", async () => {
  const list = await (await fetch(base + "/api/agent-tasks",
    { headers: { Cookie: ownerCookie } })).json();
  assert.equal(list.infraCheck.targets.length, 6);
  assert.equal(list.infraCheck.approvalRequired, true);
  assert.match(list.scheduleNote, /INFRA_CHECK_DAILY_TIME/);
  const denied = await fetch(base + "/api/agent-tasks/run", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: ownerCookie },
    body: JSON.stringify({ taskType: "infra_check", args: { targets: "all" } })
  });
  assert.equal(denied.status, 403);
  const ok = await fetch(base + "/api/agent-tasks/run", {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: ownerCookie },
    body: JSON.stringify({ taskType: "infra_check", args: { targets: "all" }, approved: true })
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).result.status, "unavailable", "no INFRA_* in process env");
});

test("static audit: compose/install/docs/UI carry infra wiring, placeholders only", () => {
  const root = path.join(__dirname, "..");
  const compose = fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  for (const key of ["INFRA_NAS_URL", "INFRA_NAS_PASSWORD", "INFRA_PRINTER_URL",
    "INFRA_UNIFI_URL", "INFRA_FIREWALL_PASSWORD", "INFRA_PROXMOX_URL",
    "INFRA_SPEEDTEST_URL", "INFRA_CHECK_DAILY_TIME"])
    assert.ok(compose.includes(`${key}: "\${${key}:-}"`), `compose must pass ${key}`);
  const install = fs.readFileSync(path.join(root, "install.sh"), "utf8");
  assert.match(install, /^INFRA_NAS_URL=$/m);
  assert.match(install, /grep -q '\^INFRA_NAS_URL='/); // --update backfill
  const guide = fs.readFileSync(path.join(root, "docs", "INFRA-CHECK.md"), "utf8");
  for (const needle of ["INFRA_CHECK_DAILY_TIME", "{{secret:", "same LAN", "2FA",
    "rotate those device", "approved:true"])
    assert.ok(guide.includes(needle), `guide missing ${needle}`);
  const html = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  for (const needle of ["infra_check", "Infra Check targets", "VM Edition v3.11.0"])
    assert.ok(html.includes(needle), `UI missing ${needle}`);
});
