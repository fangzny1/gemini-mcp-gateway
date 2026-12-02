import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WORKER_PORT = 18787;
const BASE_URL = `http://127.0.0.1:${WORKER_PORT}`;
const ADMIN_PASSWORD = "dev-admin-pass";
const NEW_ADMIN_PASSWORD = "new-admin-pass-2026";
const CLIENT_TOKEN = "gcli_dev_client_token_replace_me";
const ROOT_DIR = path.resolve(import.meta.dirname, "..");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(timeoutMs = 30_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await sleep(300);
  }
  throw new Error("Worker did not become healthy in time");
}

async function waitForConfigCreds(configPath, expectedToken, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(configPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (cfg.deviceId && cfg.mcpUrl && cfg.gatewayToken) {
          if (!expectedToken || cfg.gatewayToken === expectedToken) {
            return cfg;
          }
        }
      } catch {
        // retry
      }
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for credentials in ${configPath}`);
}

async function mcpCall(mcpUrl, method, params = {}, token) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 100000),
      method,
      params
    })
  });
  return { status: res.status, headers: res.headers, body: await res.json() };
}

function killProcessTree(proc) {
  if (!proc?.pid) return;
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

async function run() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-e2e-"));
  const tempWs1 = path.join(tempRoot, "ws1");
  const tempWs2 = path.join(tempRoot, "ws2");
  fs.mkdirSync(tempWs1, { recursive: true });
  fs.mkdirSync(tempWs2, { recursive: true });
  const cfgPath1 = path.join(tempRoot, "client1.json");
  const cfgPath2 = path.join(tempRoot, "client2.json");
  const wranglerPersist = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-mcp-wrangler-"));

  let workerProc;
  let clientProc1;
  let clientProc2;

  try {
    console.log("1. Starting wrangler dev...");
    workerProc = spawn(
      "npx",
      ["wrangler", "dev", "--port", String(WORKER_PORT), "--persist-to", wranglerPersist],
      {
        cwd: path.join(ROOT_DIR, "packages/worker"),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    workerProc.stderr.on("data", (d) => {
      const s = d.toString();
      if (s.includes("ERROR")) process.stderr.write(`[worker] ${s}`);
    });

    await waitForHealth();
    console.log("   Worker healthy.");

    console.log("2. Connecting two independent local clients (Go binary + Node bundle)...");
    clientProc1 = spawn(
      path.join(ROOT_DIR, "packages/client-go/dist/gemini-mcp"),
      [
        "--config",
        cfgPath1,
        "--url",
        BASE_URL,
        "--token",
        CLIENT_TOKEN,
        "--name",
        "device-alpha"
      ],
      { cwd: ROOT_DIR, detached: true, stdio: ["ignore", "pipe", "pipe"] }
    );

    clientProc2 = spawn(
      path.join(ROOT_DIR, "packages/client/dist/gemini-mcp.cjs"),
      [
        "--config",
        cfgPath2,
        "--url",
        BASE_URL,
        "--token",
        CLIENT_TOKEN,
        "--name",
        "device-beta"
      ],
      { cwd: ROOT_DIR, detached: true, stdio: ["ignore", "pipe", "pipe"] }
    );

    const cfg1 = await waitForConfigCreds(cfgPath1);
    const cfg2 = await waitForConfigCreds(cfgPath2);
    assert.notEqual(cfg1.deviceId, cfg2.deviceId);
    assert.notEqual(cfg1.gatewayToken, cfg2.gatewayToken);
    assert.equal(cfg1.mcpUrl, `${BASE_URL}/mcp/${cfg1.deviceId}`);
    assert.equal(cfg2.mcpUrl, `${BASE_URL}/mcp/${cfg2.deviceId}`);
    console.log(`   Device 1: ${cfg1.deviceId} -> ${cfg1.mcpUrl}`);
    console.log(`   Device 2: ${cfg2.deviceId} -> ${cfg2.mcpUrl}`);

    console.log("3. Testing WebUI login & multi-device list...");
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PASSWORD })
    });
    assert.equal(loginRes.status, 200);
    let cookieHeader = loginRes.headers.get("set-cookie").split(";")[0];

    const devsRes = await fetch(`${BASE_URL}/api/devices`, {
      headers: { Cookie: cookieHeader }
    });
    const { devices } = await devsRes.json();
    assert.equal(devices.length, 2);
    assert.ok(devices.every((d) => d.online));

    console.log("4. Verifying per-device token isolation & custom password update...");
    const crossAuth = await mcpCall(cfg2.mcpUrl, "initialize", {}, cfg1.gatewayToken);
    assert.equal(crossAuth.status, 401);

    // Update Device 1's password from WebUI and verify client config auto-updates
    const customDevicePass = "custom-dev1-secret-999";
    const patchDevRes = await fetch(`${BASE_URL}/api/devices/${cfg1.deviceId}/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ gatewayToken: customDevicePass })
    });
    assert.equal(patchDevRes.status, 200);
    const syncedCfg1 = await waitForConfigCreds(cfgPath1, customDevicePass);
    assert.equal(syncedCfg1.gatewayToken, customDevicePass);

    // Old token for device 1 should now fail; new custom password succeeds
    const oldTokRes = await mcpCall(cfg1.mcpUrl, "initialize", {}, cfg1.gatewayToken);
    assert.equal(oldTokRes.status, 401);
    const newTokRes = await mcpCall(cfg1.mcpUrl, "initialize", { protocolVersion: "2025-11-25" }, customDevicePass);
    assert.equal(newTokRes.status, 200);

    console.log("4b. Testing Gemini Web OAuth 2.1 discovery + PKCE flow...");
    const unauthMcpRes = await fetch(cfg1.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    });
    assert.equal(unauthMcpRes.status, 401);
    const wwwAuth = unauthMcpRes.headers.get("www-authenticate") ?? "";
    const metaMatch = wwwAuth.match(/resource_metadata="([^"]+)"/);
    assert.ok(metaMatch?.[1], "Expected WWW-Authenticate resource_metadata header");

    const prmRes = await fetch(metaMatch[1]);
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, cfg1.mcpUrl);

    const asRes = await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`);
    assert.equal(asRes.status, 200);
    const asMeta = await asRes.json();
    assert.ok(asMeta.authorization_endpoint);
    assert.ok(asMeta.token_endpoint);

    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const redirectUri = "https://gemini.google.com/oauth/callback";

    const authPageRes = await fetch(
      `${asMeta.authorization_endpoint}?response_type=code&client_id=${encodeURIComponent(cfg1.deviceId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz&resource=${encodeURIComponent(cfg1.mcpUrl)}`
    );
    assert.equal(authPageRes.status, 200);

    const form = new FormData();
    form.set("decision", "allow");
    form.set("client_id", cfg1.deviceId);
    form.set("redirect_uri", redirectUri);
    form.set("state", "xyz");
    form.set("code_challenge", challenge);
    form.set("code_challenge_method", "S256");
    form.set("resource", cfg1.mcpUrl);
    form.set("device_id", cfg1.deviceId);
    form.set("password", customDevicePass);

    const authPostRes = await fetch(asMeta.authorization_endpoint, {
      method: "POST",
      body: form,
      redirect: "manual"
    });
    assert.equal(authPostRes.status, 302);
    const callbackUrl = new URL(authPostRes.headers.get("location"));
    const authCode = callbackUrl.searchParams.get("code");
    assert.ok(authCode);
    assert.equal(callbackUrl.searchParams.get("state"), "xyz");

    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: redirectUri,
        client_id: cfg1.deviceId,
        client_secret: customDevicePass,
        code_verifier: verifier
      })
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = await tokenRes.json();
    assert.ok(tokenJson.access_token.startsWith("gmcp_oauth_"));

    const oauthInit = await mcpCall(cfg1.mcpUrl, "initialize", { protocolVersion: "2025-11-25" }, tokenJson.access_token);
    assert.equal(oauthInit.status, 200);
    const oauthCross = await mcpCall(cfg2.mcpUrl, "initialize", {}, tokenJson.access_token);
    assert.equal(oauthCross.status, 401);

    console.log("5. Testing WebUI admin password change...");
    const chgPwRes = await fetch(`${BASE_URL}/api/auth/change-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ currentPassword: ADMIN_PASSWORD, newPassword: NEW_ADMIN_PASSWORD })
    });
    assert.equal(chgPwRes.status, 200);
    const oldCookie = cookieHeader;
    cookieHeader = chgPwRes.headers.get("set-cookie").split(";")[0];

    // Old session cookie should be invalidated after password change
    const oldSessionCheck = await fetch(`${BASE_URL}/api/devices`, {
      headers: { Cookie: oldCookie }
    });
    assert.equal(oldSessionCheck.status, 401);

    // Login with new password succeeds
    const relogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: NEW_ADMIN_PASSWORD })
    });
    assert.equal(relogin.status, 200);

    console.log("6. Registering workspace on Device 1 & testing MCP file/diff tools...");
    const addWsRes = await fetch(`${BASE_URL}/api/devices/${cfg1.deviceId}/workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ name: "e2e-ws", path: tempWs1, description: "Device 1 WS" })
    });
    assert.equal(addWsRes.status, 201);
    const { workspace } = await addWsRes.json();
    assert.equal(workspace.existsOnClient, true);

    const targetFile = path.join(tempWs1, "hello.ts");
    const writeRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "write_file", arguments: { path: targetFile, content: "export const v = 1;\n" } },
      customDevicePass
    );
    assert.equal(writeRes.body.result.isError, undefined);

    const editRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "edit_file", arguments: { path: targetFile, target: "1", replacement: "2" } },
      customDevicePass
    );
    assert.equal(editRes.body.result.isError, undefined);

    const readRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: targetFile } },
      customDevicePass
    );
    assert.ok(JSON.parse(readRes.body.result.content[0].text).content.includes("v = 2"));

    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    const pngFile = path.join(tempWs1, "pixel.png");
    fs.writeFileSync(pngFile, Buffer.from(pngBase64, "base64"));
    const pngRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: pngFile } },
      customDevicePass
    );
    assert.equal(pngRes.body.result.isError, undefined);
    const pngImageBlock = pngRes.body.result.content.find((b) => b.type === "image");
    assert.ok(pngImageBlock);
    assert.equal(pngImageBlock.mimeType, "image/png");
    assert.equal(pngImageBlock.data, pngBase64);

    const pdfBuf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "utf8");
    const pdfFile = path.join(tempWs1, "sample.pdf");
    fs.writeFileSync(pdfFile, pdfBuf);
    const pdfRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: pdfFile } },
      customDevicePass
    );
    assert.equal(pdfRes.body.result.isError, undefined);
    const pdfBlock = pdfRes.body.result.content.find((b) => b.type === "resource");
    assert.ok(pdfBlock);
    assert.equal(pdfBlock.resource.mimeType, "application/pdf");
    assert.equal(pdfBlock.resource.blob, pdfBuf.toString("base64"));

    const binFile = path.join(tempWs1, "raw.bin");
    fs.writeFileSync(binFile, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]));
    const binRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: binFile } },
      customDevicePass
    );
    assert.equal(binRes.body.result.isError, true);

    const grepRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "grep_search", arguments: { path: tempWs1, query: "v = 2" } },
      customDevicePass
    );
    assert.equal(JSON.parse(grepRes.body.result.content[0].text).count, 1);

    const escapeRes = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      { name: "read_file", arguments: { path: "/etc/passwd" } },
      customDevicePass
    );
    assert.equal(escapeRes.body.result.isError, true);

    const diffsRes = await fetch(`${BASE_URL}/api/devices/${cfg1.deviceId}/diffs`, {
      headers: { Cookie: cookieHeader }
    });
    const { diffs } = await diffsRes.json();
    assert.equal(diffs.length, 2);

    console.log("7. Testing AUTO & BYPASS command execution on Device 1...");
    const safeCmd = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      {
        name: "run_command",
        arguments: {
          command: "echo ok",
          cwd: tempWs1,
          risk_level: "safe",
          risk_reason: "Echo test"
        }
      },
      customDevicePass
    );
    assert.equal(JSON.parse(safeCmd.body.result.content[0].text).status, "auto_approved");

    const riskyCmd = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      {
        name: "run_command",
        arguments: {
          command: "mkdir sub && touch sub/a.txt",
          cwd: tempWs1,
          risk_level: "moderate",
          risk_reason: "Creates subdir"
        }
      },
      customDevicePass
    );
    const riskyPayload = JSON.parse(riskyCmd.body.result.content[0].text);
    assert.equal(riskyPayload.status, "APPROVAL_REQUIRED");

    const approvedCmd = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      {
        name: "run_command",
        arguments: {
          command: "mkdir sub && touch sub/a.txt",
          cwd: tempWs1,
          risk_level: "moderate",
          risk_reason: "Creates subdir",
          user_approved: true,
          approval_id: riskyPayload.approval_id
        }
      },
      customDevicePass
    );
    assert.equal(JSON.parse(approvedCmd.body.result.content[0].text).status, "user_approved");

    await fetch(`${BASE_URL}/api/devices/${cfg1.deviceId}/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookieHeader },
      body: JSON.stringify({ executionMode: "bypass" })
    });

    const bypassCmd = await mcpCall(
      cfg1.mcpUrl,
      "tools/call",
      {
        name: "run_command",
        arguments: {
          command: "mkdir sub2",
          cwd: tempWs1,
          risk_level: "moderate",
          risk_reason: "Create dir"
        }
      },
      customDevicePass
    );
    assert.equal(JSON.parse(bypassCmd.body.result.content[0].text).status, "bypassed");

    console.log("ALL MULTI-DEVICE E2E CHECKS PASSED!");
  } finally {
    killProcessTree(clientProc1);
    killProcessTree(clientProc2);
    killProcessTree(workerProc);
    await sleep(300);
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(wranglerPersist, { recursive: true, force: true });
  }
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("E2E TEST FAILED:", err);
    process.exit(1);
  });
