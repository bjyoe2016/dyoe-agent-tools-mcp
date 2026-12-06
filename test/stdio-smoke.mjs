// Free smoke test over real MCP stdio: list tools, check them against catalog.json and against the
// 23 tool names of 1.0.1, then make unpaid calls only: /approve and /token/verdict (expect the 402
// payment requirements) and the FREE /token/check (expect 200). WALLET_PRIVATE_KEY is stripped from
// the child's env so nothing can be signed or paid.
import fs from "node:fs";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The 23 tools of dyoe-trust-mcp 1.0.1. 1.1.0 must keep every one of them (backward compatibility).
const V101 = ["dyoe_verify", "dyoe_transaction", "dyoe_wallet", "dyoe_approve", "dyoe_review", "dyoe_contacts", "dyoe_intel",
  "dyoe_merchant", "dyoe_audit", "dyoe_reputation", "dyoe_credential_org", "dyoe_token", "dyoe_extract", "dyoe_metadata",
  "dyoe_crypto", "dyoe_market", "dyoe_trending", "dyoe_movers", "dyoe_fx", "dyoe_weather", "dyoe_wiki", "dyoe_destination",
  "dyoe_x402_check"];
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const catalog = JSON.parse(fs.readFileSync(new URL("../catalog.json", import.meta.url), "utf8"));
const env = { ...process.env }; delete env.WALLET_PRIVATE_KEY;
const transport = new StdioClientTransport({ command: process.execPath, args: [new URL("../index.js", import.meta.url).pathname], env, stderr: "pipe" });
const client = new Client({ name: "dyoe-smoke", version: "1.1.0" });
await client.connect(transport);

const { tools } = await client.listTools();
assert.equal(tools.length, 25, `expected 25 tools, got ${tools.length}`);
assert.equal(catalog.routes.length, 25, `catalog should list 25 routes, got ${catalog.routes.length}`);
for (const r of catalog.routes) {
  const name = r.tool || "dyoe_" + r.path.slice(1).replace(/[^a-z0-9]+/gi, "_").toLowerCase();
  const t = tools.find((x) => x.name === name);
  assert.ok(t, `missing tool ${name}`);
  assert.ok(t.description.startsWith(r.description), `${name}: description differs from catalog`);
  assert.ok(t.title.includes(r.price), `${name}: title lacks price ${r.price}`);
  const req = Object.entries(r.query).filter(([, q]) => q.required).map(([k]) => k).sort();
  assert.deepEqual((t.inputSchema.required || []).slice().sort(), req, `${name}: required inputs differ`);
}
for (const n of V101) assert.ok(tools.find((t) => t.name === n), `1.0.1 tool ${n} is missing`);
for (const n of ["dyoe_token_verdict", "dyoe_check_token"]) assert.ok(tools.find((t) => t.name === n), `${n} missing`);
assert.equal(new Set(tools.map((t) => t.name)).size, 25, "duplicate tool names");
for (const t of tools) console.log(`  ${t.name.padEnd(22)} ${t.title}`);

const res = await client.callTool({ name: "dyoe_approve", arguments: { action: "pay invoice", counterparty: "stripe.com", amount: 250 } });
const out = JSON.parse(res.content[0].text);
assert.equal(out.payment_required, true, "unpaid call should return payment_required");
assert.equal(out.status, 402);
assert.equal(out.price_usd, 0.02, `/approve should quote $0.02, got ${out.price_usd}`);
console.log(`\nunpaid dyoe_approve -> HTTP ${out.status}, payment_required, quoted $${out.price_usd} on ${out.network}, x402Version ${out.x402Version}, payTo ${out.payTo}`);

const tv = JSON.parse((await client.callTool({ name: "dyoe_token_verdict", arguments: { address: USDC } })).content[0].text);
assert.equal(tv.status, 402);
assert.equal(tv.price_usd, 0.02, `/token/verdict should quote $0.02, got ${tv.price_usd}`);
console.log(`unpaid dyoe_token_verdict -> HTTP ${tv.status}, quoted $${tv.price_usd} on ${tv.network}`);

const ct = JSON.parse((await client.callTool({ name: "dyoe_check_token", arguments: { address: USDC } })).content[0].text);
assert.equal(ct.status, 200, `free dyoe_check_token should be 200, got ${ct.status}`);
assert.equal(ct.free, true);
assert.ok(["safe", "caution", "avoid", "unknown"].includes(ct.body.verdict), `unexpected verdict ${ct.body.verdict}`);
console.log(`free dyoe_check_token -> HTTP ${ct.status}, verdict ${ct.body.verdict}`);

await client.close();
console.log("stdio smoke: ok (25 tools match catalog.json, all 23 from 1.0.1 kept; unpaid calls returned 402; free call 200; nothing paid)");
