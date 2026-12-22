#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { readFileSync, existsSync, writeFileSync, mkdirSync, realpathSync } from "fs";
import { join, dirname, resolve, isAbsolute } from "path";
import { google, tagmanager_v2 } from "googleapis";
import { BetaAnalyticsDataClient } from "@google-analytics/data";
import { AnalyticsAdminServiceClient } from "@google-analytics/admin";
import { GtmAuthError, GtmRateLimitError, GtmServiceError, classifyError } from "./errors.js";
// Runtime write gate (writeGate.ts, backed by the shared mcp-write-gate
// package): mutating tools (create/update/delete/version/custom-dimension) are
// hidden from tools/list and refused at call time unless GTM_GA4_MCP_WRITE=true
// is set in this server's environment. Sandbox workspace resolution at startup
// additionally scopes which workspace mutations would target when enabled.
import { classifyTag } from "./consent.js";
import { gtmId } from "./ids.js";
import { parsePropertyId } from "./propertyId.js";
import { tools } from "./tools.js";
import { filterTools, assertWriteAllowed } from "./writeGate.js";
import { withResilience, safeResponse, logger } from "./resilience.js";
import { checkForUpdate } from "mcp-updatenotifier";
import v8 from "v8";
import { createServer } from "http";
import { URL, fileURLToPath } from "url";
import { randomBytes } from "crypto";
import {
  generateCodeVerifier,
  computeCodeChallenge,
  buildLoopbackRedirectUri,
} from "./pkce.js";
import {
  OAUTH_SCOPE,
  OAUTH_TOKEN_URL,
  buildAuthUrl,
  buildTokenExchangeBody,
  requireClientCreds,
  classifyCallbackRequest,
  resolveAuthMode,
  resolveCredentialSource,
} from "./authFlow.js";

// ============================================
// AUTH SUBCOMMAND (OPTIONAL user-OAuth onboarding path)
// ============================================
// PRIMARY auth is a service account via GOOGLE_APPLICATION_CREDENTIALS (see the
// runtime GtmGa4Manager below and README). This subcommand is the OPTIONAL
// user-OAuth path for people without a service account: it runs Google's
// installed-app loopback flow (hardened with PKCE S256), then writes an
// `authorized_user` credential file that plugs into the SAME
// GOOGLE_APPLICATION_CREDENTIALS runtime path. The OAuth scope comes from
// config.json (oauth.scope) via authFlow's OAUTH_SCOPE, the SAME source the
// standalone get-refresh-token.cjs helper uses — so they never drift.

const OAUTH_CALLBACK_PORT = Number(process.env.OAUTH_CALLBACK_PORT || 8095);

// ============================================
// ENV VAR TRIMMING
// ============================================

const envTrimmed = (key: string): string => (process.env[key] || "").trim().replace(/^["']|["']$/g, "");

async function runAuth(): Promise<void> {
  const args = process.argv.slice(3); // after "auth"
  let outputPath = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--output" || args[i] === "-o") outputPath = args[++i];
  }
  if (!outputPath) {
    console.error("Usage: node dist/index.js auth --output <path>");
    console.error("Example: node dist/index.js auth --output ./gtm-ga4-credentials.json");
    console.error("\nProvide your OWN Google OAuth client (Desktop app type) via env vars:");
    console.error("  GOOGLE_CLIENT_ID       Environment variable (required)");
    console.error("  GOOGLE_CLIENT_SECRET   Environment variable (required)");
    console.error("\nThe resulting file is an authorized_user credential — point");
    console.error("GOOGLE_APPLICATION_CREDENTIALS at it in your .mcp.json.");
    process.exit(1);
  }

  // Resolve OAuth client credentials from env only (no shared/local keyfile).
  let clientId: string;
  let clientSecret: string;
  try {
    ({ clientId, clientSecret } = requireClientCreds(process.env));
  } catch (err: any) {
    console.error(err.message);
    process.exit(1);
  }

  const redirectUri = buildLoopbackRedirectUri(OAUTH_CALLBACK_PORT);
  const state = randomBytes(16).toString("hex");
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = computeCodeChallenge(codeVerifier);
  const authUrl = buildAuthUrl({ clientId, redirectUri, state, codeChallenge, scope: OAUTH_SCOPE });

  // Start local server to catch the redirect
  return new Promise((resolve, reject) => {
    const srv = createServer(async (req, res) => {
      const url = new URL(req.url!, redirectUri);
      const decision = classifyCallbackRequest(url.pathname, url.searchParams, state);
      if (decision.kind === "not-found") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      if (decision.kind === "denied") {
        res.writeHead(400);
        res.end("Authorization denied. You can close this tab.");
        srv.close();
        reject(new Error(`OAuth denied: ${decision.error}`));
        return;
      }
      if (decision.kind === "ignore") {
        // Stray hit on /callback with no code/error (favicon/preflight). Do NOT
        // treat as CSRF or tear down — the real redirect may still be coming.
        res.writeHead(204);
        res.end();
        return;
      }
      if (decision.kind === "csrf") {
        res.writeHead(400);
        res.end("State mismatch. Possible CSRF. Re-run the command.");
        srv.close();
        reject(new Error("OAuth state mismatch -- possible CSRF"));
        return;
      }
      const code = decision.code;
      try {
        const resp = await fetch(OAUTH_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: buildTokenExchangeBody({ code, clientId, clientSecret, redirectUri, codeVerifier }),
        });
        const tokens = (await resp.json()) as { refresh_token?: string; error?: string; error_description?: string };
        if (!resp.ok || tokens.error) {
          throw new Error(`Token exchange failed: ${tokens.error_description || tokens.error || resp.statusText}`);
        }
        if (!tokens.refresh_token) {
          throw new Error(
            "Google did not return a refresh token. Revoke prior consent at " +
              "https://myaccount.google.com/permissions and re-run.",
          );
        }
        const credentialJson = {
          type: "authorized_user",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: tokens.refresh_token,
        };

        // Ensure output directory exists
        const outDir = dirname(outputPath);
        if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

        writeFileSync(outputPath, JSON.stringify(credentialJson, null, 2), { mode: 0o600 });
        console.error(`\n✓ Credentials saved to: ${outputPath}`);
        console.error(`  Point GOOGLE_APPLICATION_CREDENTIALS at this file in your .mcp.json`);

        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<h2>Authentication successful!</h2><p>You can close this tab and return to your terminal.</p>");
        srv.close();
        resolve();
      } catch (err: any) {
        // Do NOT echo the raw token response — it may contain an access_token.
        console.error("Token exchange failed:", err.message);
        res.writeHead(500);
        res.end("Token exchange failed. See terminal.");
        srv.close();
        reject(err);
      }
    });

    srv.listen(OAUTH_CALLBACK_PORT, "127.0.0.1", () => {
      console.error("\nOpening browser for Google authentication...");
      console.error(`If the browser doesn't open, visit:\n${authUrl}\n`);
      // Open browser cross-platform
      const open = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
      import("child_process").then(cp => cp.exec(`${open} "${authUrl}"`));
    });
  });
}

// Handle auth subcommand before anything else. The mode decision goes through
// the tested resolveAuthMode() abstraction (imported from authFlow) so the live
// dispatch and the unit tests can't drift on what counts as the `auth` command.
// The MCP server is built inside the non-auth branch below. It is exported so
// tests can connect an in-memory transport and drive the real tools/list and
// tools/call handlers; main() serves stdio from buildServer() instead.
let exportedServer: Server | undefined;
export { exportedServer as server };

// Only auto-start the server when this module is executed directly (as the
// CLI entrypoint, including through the npx/bin symlink), not when a test
// imports it. Comparing the resolved module path to process.argv[1] is the
// ESM equivalent of the CommonJS `require.main === module` guard.
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fileURLToPath(import.meta.url) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (resolveAuthMode(process.argv.slice(2)) === "oauth") {
  runAuth().then(() => process.exit(0)).catch(() => process.exit(1));
} else {

// CLI package info
// fileURLToPath, not URL.pathname: pathname keeps %20 for spaces and yields
// "/D:/..." on Windows, so the package.json read failed and the server could
// not start from such a path.
const __cliPkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf-8"));

// Log build fingerprint
try {
  const d = dirname(fileURLToPath(import.meta.url));
  const bi = JSON.parse(readFileSync(join(d, "build-info.json"), "utf-8"));
  console.error(`[build] SHA: ${bi.sha} (${bi.builtAt})`);
} catch {
  console.error(`[build] ${__cliPkg.name}@${__cliPkg.version} (dev mode)`);
}

// Version safety: warn if running a deprecated or dangerously old version
const __minimumSafeVersion = "1.0.5"; // minimum version with input sanitization
const __semverLt = (a: string, b: string) => { const pa = a.split(".").map(Number), pb = b.split(".").map(Number); for (let i = 0; i < 3; i++) { if ((pa[i] || 0) < (pb[i] || 0)) return true; if ((pa[i] || 0) > (pb[i] || 0)) return false; } return false; };
if (__semverLt(__cliPkg.version, __minimumSafeVersion)) {
  console.error(`[WARNING] Running deprecated version ${__cliPkg.version}. Minimum safe version is ${__minimumSafeVersion}. Please upgrade.`);
}

// Fire-and-forget npm outdated check. Non-blocking; any error is swallowed.
void checkForUpdate(__cliPkg.name, __cliPkg.version).catch(() => {});

// CLI flags
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.error(`${__cliPkg.name} v${__cliPkg.version}\n`);
  console.error(`Usage: ${__cliPkg.name} [options]\n`);
  console.error("MCP server communicating via stdio. Configure in your .mcp.json.\n");
  console.error("Options:");
  console.error("  --help, -h       Show this help message");
  console.error("  --version, -v    Show version number");
  console.error(`\nDocumentation: https://github.com/mharnett/mcp-gtm-ga4`);
  process.exit(0);
}
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.error(__cliPkg.version);
  process.exit(0);
}

// Startup: detect npx vs direct node
if (process.argv[1]?.includes('.npm/_npx')) {
  console.error("[startup] Running via npx -- first run may be slow due to package resolution");
}

// Startup: check heap size
const heapLimit = v8.getHeapStatistics().heap_size_limit;
if (heapLimit < 256 * 1024 * 1024) {
  console.error(`[startup] WARNING: Heap limit is ${Math.round(heapLimit / 1024 / 1024)}MB`);
}

// ============================================
// CONFIGURATION (all via env vars)
// ============================================

const GTM_ACCOUNT_ID = envTrimmed("GTM_ACCOUNT_ID");
const GTM_CONTAINER_ID = envTrimmed("GTM_CONTAINER_ID");

// Validate required config (see config.example.json for setup instructions)
if (!GTM_ACCOUNT_ID || !GTM_CONTAINER_ID) {
  throw new Error(
    "Missing required GTM configuration. Set these env vars:\n" +
    "  GTM_ACCOUNT_ID, GTM_CONTAINER_ID, GOOGLE_APPLICATION_CREDENTIALS\n" +
    "  See config.example.json for example configuration."
  );
}
// Every Tag Manager path is built from these ids, so a malformed one stops
// startup the same way a missing one does (see ids.ts).
const GTM_CONTAINER_PATH =
  `accounts/${gtmId("account", GTM_ACCOUNT_ID, "GTM_ACCOUNT_ID")}` +
  `/containers/${gtmId("container", GTM_CONTAINER_ID, "GTM_CONTAINER_ID")}`;
const GTM_WORKSPACE_ID_OVERRIDE = envTrimmed("GTM_SANDBOX_WORKSPACE_ID");
if (GTM_WORKSPACE_ID_OVERRIDE) gtmId("workspace", GTM_WORKSPACE_ID_OVERRIDE, "GTM_SANDBOX_WORKSPACE_ID");
// GA4_PROPERTY_ID is optional (a GTM-only setup leaves it unset), but when set
// it is checked here, so a measurement ID or a doubled properties/ prefix
// stops startup instead of reaching Google (see propertyId.ts). The GA4 tools
// refuse to run without it (ga4Property() below).
const GA4_PROPERTY_ID_RAW = envTrimmed("GA4_PROPERTY_ID");
const GA4_PROPERTY_ID = GA4_PROPERTY_ID_RAW ? parsePropertyId(GA4_PROPERTY_ID_RAW) : "";
const SERVER_NAME = process.env.MCP_SERVER_NAME || "mcp-gtm-ga4";
// Resolve the credential source. resolveCredentialSource() enforces the auth
// precedence: an explicitly-configured GOOGLE_APPLICATION_CREDENTIALS keyfile
// (service-account JSON — the recommended unattended path — or the
// authorized_user keyfile the `auth` subcommand writes) is used; when NONE is
// set it throws LOUDLY instead of letting GoogleAuth silently fall through to
// Application Default Credentials (no silent machine-local default). Relative
// paths are then resolved to absolute (CWD is unpredictable in MCP hosts).
const __rawCredsFile = resolveCredentialSource(process.env);
const CREDS_FILE = isAbsolute(__rawCredsFile) ? __rawCredsFile : resolve(__rawCredsFile);

// ============================================
// GTM + GA4 MANAGER
// ============================================

// googleapis turns gaxios retry on for every call, and gaxios resends GET,
// PUT and DELETE (not POST) on a 5xx, 408 or 429 up to three times. Every
// write passes this so the library sends it once. Creates and the delete go
// out once in all (withResilience({ idempotent: false })). Updates still retry
// in withResilience, which re-reads the tag or variable first, so each PUT
// carries the fingerprint just read; a library resend would replay the one the
// first PUT used and, if that PUT was stored, fail on the mismatch.
const NO_LIBRARY_RETRY = { retry: false } as const;

class GtmGa4Manager {
  private gtmService: tagmanager_v2.Tagmanager | null = null;
  private dataClient: InstanceType<typeof BetaAnalyticsDataClient> | null = null;
  private adminClient: InstanceType<typeof AnalyticsAdminServiceClient> | null = null;
  private resolvedWorkspaceId: string | null = null;

  private getGtmService(): tagmanager_v2.Tagmanager {
    if (!this.gtmService) {
      const auth = new google.auth.GoogleAuth({
        // CREDS_FILE is guaranteed non-empty (resolveCredentialSource throws
        // otherwise) — never pass undefined, which would trigger silent ADC.
        keyFile: CREDS_FILE,
        scopes: [
          "https://www.googleapis.com/auth/tagmanager.edit.containers",
          "https://www.googleapis.com/auth/tagmanager.edit.containerversions",
          // Required for create_version and quick_preview when the SA has
          // Approve/Publish role at the container level. Without this scope,
          // those calls return Insufficient Permission even with the role.
          "https://www.googleapis.com/auth/tagmanager.publish",
        ],
      });
      this.gtmService = google.tagmanager({ version: "v2", auth });
    }
    return this.gtmService;
  }

  private getDataClient(): InstanceType<typeof BetaAnalyticsDataClient> {
    if (!this.dataClient) {
      const opts: any = { keyFile: CREDS_FILE };
      opts.scopes = ["https://www.googleapis.com/auth/analytics.readonly"];
      this.dataClient = new BetaAnalyticsDataClient(opts);
    }
    return this.dataClient;
  }

  private getAdminClient(): InstanceType<typeof AnalyticsAdminServiceClient> {
    if (!this.adminClient) {
      const opts: any = { keyFile: CREDS_FILE };
      opts.scopes = [
        "https://www.googleapis.com/auth/analytics.readonly",
        "https://www.googleapis.com/auth/analytics.edit",
      ];
      this.adminClient = new AnalyticsAdminServiceClient(opts);
    }
    return this.adminClient;
  }

  async getWorkspaceId(): Promise<string> {
    if (this.resolvedWorkspaceId) return this.resolvedWorkspaceId;
    if (GTM_WORKSPACE_ID_OVERRIDE) {
      this.resolvedWorkspaceId = GTM_WORKSPACE_ID_OVERRIDE;
      return this.resolvedWorkspaceId;
    }
    // Auto-detect Default Workspace
    const svc = this.getGtmService();
    const resp = await svc.accounts.containers.workspaces.list({ parent: GTM_CONTAINER_PATH });
    const ws = (resp.data.workspace || []).find(w => w.name === "Default Workspace");
    if (!ws?.workspaceId) throw new Error(`No 'Default Workspace' found in ${GTM_CONTAINER_PATH}`);
    this.resolvedWorkspaceId = gtmId("workspace", ws.workspaceId, `the Default Workspace of ${GTM_CONTAINER_PATH}`);
    return this.resolvedWorkspaceId;
  }

  private async getWorkspacePath(): Promise<string> {
    return `${GTM_CONTAINER_PATH}/workspaces/${await this.getWorkspaceId()}`;
  }

  // ── GTM Tags ──
  async listTags(): Promise<any> {
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    return withResilience(async () => {
      const resp = await svc.accounts.containers.workspaces.tags.list({ parent: wp });
      const tags = (resp.data.tag || []).map(t => ({
        tagId: t.tagId, name: t.name, type: t.type,
        consentStatus: t.consentSettings?.consentStatus || "NONE",
        paused: t.paused || false,
        firingTriggerId: t.firingTriggerId || [],
      }));
      return { tags, count: tags.length };
    }, "gtm_list_tags");
  }

  // tag_id and variable_id are checked by gtmId() before the client or path
  // exists, so a malformed id never reaches Tag Manager.
  async getTag(tagId: unknown): Promise<any> {
    const id = gtmId("tag", tagId);
    const svc = this.getGtmService();
    const path = `${await this.getWorkspacePath()}/tags/${id}`;
    return withResilience(async () => {
      const resp = await svc.accounts.containers.workspaces.tags.get({ path });
      return resp.data;
    }, "gtm_get_tag");
  }

  async updateTag(tagId: unknown, updatesJson: string): Promise<any> {
    const id = gtmId("tag", tagId);
    const svc = this.getGtmService();
    const path = `${await this.getWorkspacePath()}/tags/${id}`;
    return withResilience(async () => {
      const current = (await svc.accounts.containers.workspaces.tags.get({ path })).data;
      const updates = JSON.parse(updatesJson);
      const merged = { ...current, ...updates };
      const resp = await svc.accounts.containers.workspaces.tags.update({
        path, requestBody: merged, fingerprint: current.fingerprint!,
      }, NO_LIBRARY_RETRY);
      return { updated: resp.data.name, tagId: resp.data.tagId };
    }, "gtm_update_tag");
  }

  async createTag(tagJson: string): Promise<any> {
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    return withResilience(async () => {
      const body = JSON.parse(tagJson);
      const resp = await svc.accounts.containers.workspaces.tags.create({ parent: wp, requestBody: body }, NO_LIBRARY_RETRY);
      return { created: resp.data.name, tagId: resp.data.tagId };
    }, "gtm_create_tag", { idempotent: false });
  }

  async listTriggers(): Promise<any> {
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    return withResilience(async () => {
      const resp = await svc.accounts.containers.workspaces.triggers.list({ parent: wp });
      const triggers = (resp.data.trigger || []).map(t => ({ triggerId: t.triggerId, name: t.name, type: t.type }));
      return { triggers, count: triggers.length };
    }, "gtm_list_triggers");
  }

  async listVariables(): Promise<any> {
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    return withResilience(async () => {
      const resp = await svc.accounts.containers.workspaces.variables.list({ parent: wp });
      const variables = (resp.data.variable || []).map(v => ({ variableId: v.variableId, name: v.name, type: v.type }));
      return { variables, count: variables.length };
    }, "gtm_list_variables");
  }

  async getVariable(variableId: unknown): Promise<any> {
    const id = gtmId("variable", variableId);
    const svc = this.getGtmService();
    const path = `${await this.getWorkspacePath()}/variables/${id}`;
    return withResilience(async () => {
      const resp = await svc.accounts.containers.workspaces.variables.get({ path });
      return resp.data;
    }, "gtm_get_variable");
  }

  async updateVariable(variableId: unknown, updatesJson: string): Promise<any> {
    const id = gtmId("variable", variableId);
    const svc = this.getGtmService();
    const path = `${await this.getWorkspacePath()}/variables/${id}`;
    return withResilience(async () => {
      const current = (await svc.accounts.containers.workspaces.variables.get({ path })).data;
      const updates = JSON.parse(updatesJson);
      const merged = { ...current, ...updates };
      const resp = await svc.accounts.containers.workspaces.variables.update({
        path, requestBody: merged, fingerprint: current.fingerprint!,
      }, NO_LIBRARY_RETRY);
      return { updated: resp.data.name, variableId: resp.data.variableId };
    }, "gtm_update_variable");
  }

  async createVariable(variableJson: string): Promise<any> {
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    return withResilience(async () => {
      const body = JSON.parse(variableJson);
      const resp = await svc.accounts.containers.workspaces.variables.create({ parent: wp, requestBody: body }, NO_LIBRARY_RETRY);
      return { created: resp.data.name, variableId: resp.data.variableId };
    }, "gtm_create_variable", { idempotent: false });
  }

  // Sent once, like the creates: a delete retried after Google already removed
  // the variable comes back 404, an error that hides the success.
  async deleteVariable(variableId: unknown): Promise<any> {
    const id = gtmId("variable", variableId);
    const svc = this.getGtmService();
    const path = `${await this.getWorkspacePath()}/variables/${id}`;
    return withResilience(async () => {
      await svc.accounts.containers.workspaces.variables.delete({ path }, NO_LIBRARY_RETRY);
      return { deleted: id };
    }, "gtm_delete_variable", { idempotent: false });
  }

  async auditConsent(): Promise<any> {
    const rawTags = await this.listTags();
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    // Need full tag data for consent classification
    const resp = await withResilience(
      async () => (await svc.accounts.containers.workspaces.tags.list({ parent: wp })).data,
      "gtm_audit_consent_fetch",
    );
    const tags = resp.tag || [];

    const noCons: any[] = [], notNeeded: any[] = [], configured: any[] = [];
    for (const tag of tags) {
      const entry = classifyTag(tag);
      const s = entry.currentStatus;
      if (s === "notSet" || s === "NONE" || s === "NOT_SET") noCons.push(entry);
      else if (s === "notNeeded" || s === "NOT_NEEDED") notNeeded.push(entry);
      else configured.push(entry);
    }
    const total = tags.length;
    return {
      summary: {
        total_tags: total, consent_configured: configured.length,
        no_consent: noCons.length, not_needed: notNeeded.length,
        compliance_pct: Math.round(configured.length / Math.max(total, 1) * 1000) / 10,
      },
      no_consent_configured: noCons, marked_not_needed: notNeeded,
      properly_configured: configured.map(t => ({ tagId: t.tagId, name: t.name, currentStatus: t.currentStatus })),
    };
  }

  async preview(): Promise<any> {
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    return withResilience(async () => {
      const resp = await svc.accounts.containers.workspaces.quick_preview({ path: wp });
      return resp.data;
    }, "gtm_preview");
  }

  async createVersion(name: string, notes?: string): Promise<any> {
    const svc = this.getGtmService();
    const wp = await this.getWorkspacePath();
    return withResilience(async () => {
      const resp = await svc.accounts.containers.workspaces.create_version({
        path: wp, requestBody: { name, notes: notes || "" },
      }, NO_LIBRARY_RETRY);
      const v = resp.data.containerVersion || {};
      return { versionId: v.containerVersionId, name: v.name, path: v.path };
    }, "gtm_create_version", { idempotent: false });
  }

  // ── GA4 Reports ──
  private responseToRows(response: any): Record<string, string>[] {
    return (response.rows || []).map((row: any) => {
      const r: Record<string, string> = {};
      for (let i = 0; i < (response.dimensionHeaders || []).length; i++) {
        r[response.dimensionHeaders[i].name] = row.dimensionValues[i].value;
      }
      for (let i = 0; i < (response.metricHeaders || []).length; i++) {
        r[response.metricHeaders[i].name] = row.metricValues[i].value;
      }
      return r;
    });
  }

  /** The `properties/<id>` every GA4 request names, or a refusal when GA4_PROPERTY_ID is unset. */
  private ga4Property(): string {
    if (!GA4_PROPERTY_ID) {
      throw new Error("GA4_PROPERTY_ID is not set, so the GA4 tools have no property to query. Set it to the numeric GA4 property ID. Nothing was sent.");
    }
    return `properties/${GA4_PROPERTY_ID}`;
  }

  async ga4RunReport(options: { dimensions?: string; metrics?: string; startDate?: string; endDate?: string; dimensionFilter?: string; limit?: number }): Promise<any> {
    const property = this.ga4Property();
    const client = this.getDataClient();
    const dims = (options.dimensions || "eventName").split(",").map(d => ({ name: d.trim() })).filter(d => d.name);
    const mets = (options.metrics || "eventCount").split(",").map(m => ({ name: m.trim() })).filter(m => m.name);
    const startDate = options.startDate || "7daysAgo";
    const endDate = options.endDate || "today";
    const request: any = { property, dimensions: dims, metrics: mets, dateRanges: [{ startDate, endDate }], limit: options.limit || 100 };
    if (options.dimensionFilter?.includes("==")) {
      const [f, v] = options.dimensionFilter.split("==", 2);
      request.dimensionFilter = { filter: { fieldName: f.trim(), stringFilter: { value: v.trim() } } };
    }
    return withResilience(async () => {
      const [resp] = await client.runReport(request);
      const rows = this.responseToRows(resp);
      return { rows, row_count: rows.length, date_range: `${startDate} to ${endDate}` };
    }, "ga4_run_report");
  }

  async ga4RealtimeReport(options: { dimensions?: string; metrics?: string; dimensionFilter?: string }): Promise<any> {
    const property = this.ga4Property();
    const client = this.getDataClient();
    const dims = (options.dimensions || "eventName").split(",").map(d => ({ name: d.trim() })).filter(d => d.name);
    const mets = (options.metrics || "eventCount").split(",").map(m => ({ name: m.trim() })).filter(m => m.name);
    const request: any = { property, dimensions: dims, metrics: mets };
    if (options.dimensionFilter?.includes("==")) {
      const [f, v] = options.dimensionFilter.split("==", 2);
      request.dimensionFilter = { filter: { fieldName: f.trim(), stringFilter: { value: v.trim() } } };
    }
    return withResilience(async () => {
      const [resp] = await client.runRealtimeReport(request);
      const rows = this.responseToRows(resp);
      return { rows, row_count: rows.length };
    }, "ga4_realtime_report");
  }

  async ga4ListCustomDimensions(): Promise<any> {
    const property = this.ga4Property();
    const client = this.getAdminClient();
    return withResilience(async () => {
      const [dims] = await client.listCustomDimensions({ parent: property });
      const items = (dims as any[]).map((d: any) => ({ name: d.displayName, parameter_name: d.parameterName, scope: String(d.scope), description: d.description || "" }));
      return { custom_dimensions: items, count: items.length };
    }, "ga4_list_custom_dimensions");
  }

  async ga4CreateCustomDimension(opts: { parameterName: string; displayName: string; scope?: string; description?: string }): Promise<any> {
    const property = this.ga4Property();
    const client = this.getAdminClient();
    return withResilience(async () => {
      // gax retries CreateCustomDimension on UNKNOWN and UNAVAILABLE by
      // default; retry: null turns that off so the create goes out once.
      const [result] = await client.createCustomDimension({
        parent: property,
        customDimension: { parameterName: opts.parameterName, displayName: opts.displayName, scope: (opts.scope?.toUpperCase() === "USER" ? "USER" : "EVENT") as any, description: opts.description || "" },
      }, { retry: null });
      return { created: (result as any).displayName, parameter_name: (result as any).parameterName, scope: String((result as any).scope) };
    }, "ga4_create_custom_dimension", { idempotent: false });
  }
}

// ============================================
// MCP SERVER
// ============================================

const manager = new GtmGa4Manager();

// One Server with the tools/list and tools/call handlers. serveStdio() calls it
// once per connection (main()); tests drive the exported instance.
function buildServer(): Server {
  const server = new Server({ name: process.env.MCP_SERVER_NAME || __cliPkg.name, version: __cliPkg.version }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", async () => ({ tools: filterTools(tools) }));
  server.setRequestHandler("tools/call", callTool);
  return server;
}

async function callTool(request: { params: { name: string; arguments?: Record<string, unknown> } }) {
  const { name, arguments: args } = request.params;
  const ok = (data: any) => ({ content: [{ type: "text" as const, text: JSON.stringify(safeResponse(data, name), null, 2) }] });

  try {
    assertWriteAllowed(name);
    switch (name) {
      case "gtm_get_client_context": return ok({
        server: __cliPkg.name,
        version: __cliPkg.version,
        gtm_container_path: GTM_CONTAINER_PATH,
        gtm_workspace_id: GTM_WORKSPACE_ID_OVERRIDE || "auto-detect",
        ga4_property_id: GA4_PROPERTY_ID || "not configured",
        status: "healthy",
      });
      case "gtm_list_tags": return ok(await manager.listTags());
      case "gtm_get_tag": return ok(await manager.getTag(args?.tag_id));
      case "gtm_update_tag": return ok(await manager.updateTag(args?.tag_id, args?.updates_json as string));
      case "gtm_create_tag": return ok(await manager.createTag(args?.tag_json as string));
      case "gtm_list_triggers": return ok(await manager.listTriggers());
      case "gtm_list_variables": return ok(await manager.listVariables());
      case "gtm_get_variable": return ok(await manager.getVariable(args?.variable_id));
      case "gtm_update_variable": return ok(await manager.updateVariable(args?.variable_id, args?.updates_json as string));
      case "gtm_create_variable": return ok(await manager.createVariable(args?.variable_json as string));
      case "gtm_delete_variable": return ok(await manager.deleteVariable(args?.variable_id));
      case "gtm_audit_consent": return ok(await manager.auditConsent());
      case "gtm_preview": return ok(await manager.preview());
      case "gtm_create_version": return ok(await manager.createVersion(args?.name as string, args?.notes as string));
      case "gtm_ga4_run_report": return ok(await manager.ga4RunReport({ dimensions: args?.dimensions as string, metrics: args?.metrics as string, startDate: args?.start_date as string, endDate: args?.end_date as string, dimensionFilter: args?.dimension_filter as string, limit: args?.limit as number }));
      case "gtm_ga4_realtime_report": return ok(await manager.ga4RealtimeReport({ dimensions: args?.dimensions as string, metrics: args?.metrics as string, dimensionFilter: args?.dimension_filter as string }));
      case "gtm_ga4_list_custom_dimensions": return ok(await manager.ga4ListCustomDimensions());
      case "gtm_ga4_create_custom_dimension": return ok(await manager.ga4CreateCustomDimension({ parameterName: args?.parameter_name as string, displayName: args?.display_name as string, scope: args?.scope as string, description: args?.description as string }));
      default: throw new Error(`Unknown tool: ${name}`);
    }
  } catch (rawError: any) {
    const error = classifyError(rawError);
    logger.error({ error_type: error.name, message: error.message }, "Tool call failed");
    const response: Record<string, unknown> = { error: true, error_type: error.name, message: error.message, server: __cliPkg.name };
    if (error instanceof GtmAuthError) response.action_required = "Check credentials and permissions.";
    else if (error instanceof GtmRateLimitError) { response.retry_after_ms = error.retryAfterMs; response.action_required = `Rate limited. Retry after ${Math.ceil(error.retryAfterMs / 1000)}s.`; }
    else if (error instanceof GtmServiceError) response.action_required = "API server error. Retry in a few minutes.";
    else response.details = rawError.stack;
    // Size-limit error responses through safeResponse to prevent oversized payloads
    const safeErrorResponse = safeResponse(response, "error");
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(safeErrorResponse, null, 2) }] };
  }
}

exportedServer = buildServer();

async function main() {
  try {
    const wsId = await manager.getWorkspaceId();
    console.error(`[startup] GTM workspace resolved: ${wsId} (${GTM_CONTAINER_PATH})`);
  } catch (err: any) {
    console.error(`[STARTUP WARNING] GTM workspace resolution failed: ${err.message}`);
  }
  // serveStdio answers both eras: a 2025 client's initialize and a 2026-07-28
  // client's server/discover. server.connect() alone serves 2025 clients only.
  serveStdio(buildServer);
  console.error(`[startup] MCP ${SERVER_NAME} server running`);
}

process.on("SIGTERM", () => {
  console.error("[shutdown] SIGTERM received, exiting");
  process.exit(0);
});

process.on("SIGINT", () => {
  console.error("[shutdown] SIGINT received, exiting");
  process.exit(0);
});

process.on("SIGPIPE", () => {
  // Client disconnected -- expected during shutdown
});

process.on("unhandledRejection", (reason) => {
  console.error("[error] Unhandled promise rejection:", reason);
});

if (isMainModule()) {
  main().catch(console.error);
}

} // end else (non-auth mode)
