// Total spending budget (DYOE_MAX_TOTAL_USD) over real MCP stdio, with NO money: a throwaway key
// (zero balance) and a local mock seller that never broadcasts. Proves the budget is enforced before
// signing, a failed payment is released, an unclear one counts as spent, concurrent calls cannot
// overshoot, an invalid budget refuses every paid call, and each paid result reports the budget.
import http from "node:http";
import { generatePrivateKey } from "viem/accounts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createBudget, parseTotal, exactSelector } from "../pay-guard.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x834b189A1c087d0af169A905454979952F59e8AC";
const TOKEN = "0x4200000000000000000000000000000000000006";
let bad = 0;
const check = (cond, m) => { console.log(`  ${cond ? "✓" : "✗"} ${m}`); if (!cond) bad++; };

console.log("budget units:");
check(parseTotal(undefined).usd === 1 && parseTotal("2.5").usd === 2.5 && parseTotal("0").usd === 0, "total: default 1.00, explicit 2.5, zero allowed");
check(!parseTotal("abc").ok && !parseTotal("-1").ok && !parseTotal("1e309").ok, "total: invalid values rejected, never guessed");
const b = createBudget(0.05);
const q = (amt) => [{ scheme: "exact", network: "base", maxAmountRequired: String(amt) }];
let held = null;
const g = b.guard(exactSelector, 100000n, (a) => { held = a; });
g(q(20000)); b.settle(held, "settled");
g(q(20000)); b.settle(held, "not_settled");
check(b.snapshot().spent_usd === 0.02 && b.snapshot().remaining_usd === 0.03, "settled is spent, not_settled is released");
let threw = false; try { g(q(40000)); } catch (e) { threw = /exceed DYOE_MAX_TOTAL_USD/.test(e.message); }
check(threw && b.snapshot().held_usd === 0, "over the remaining budget -> refused before signing, nothing held");
threw = false; try { g(q(200000)); } catch (e) { threw = /per-call cap/.test(e.message); }
check(threw, "over the per-call cap -> refused before signing");

// ── mock seller: /token/verdict ($0.02) and /verify ($0.01). Since 1.1.1 both are strict; scenario.tamper
// rewrites /verify's 402 (payTo, asset, network, amount) to prove the older tools refuse it before signing.
let scenario = {};
let log = [];
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const paid = !!req.headers["x-payment"];
  log.push({ path: u.pathname, paid });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  const req402 = (path, amt) => ({ scheme: "exact", network: "base", maxAmountRequired: amt, resource: origin + path, description: "mock",
    mimeType: "application/json", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: USDC, extra: { name: "USD Coin", version: "2" } });
  const price = { "/token/verdict": "20000", "/verify": "10000" }[u.pathname];
  if (!price) return send(404, { error: "not found" });
  if (!paid) return send(402, { x402Version: 1, error: "X-PAYMENT header is required", accepts: [{ ...req402(u.pathname, price), ...(u.pathname === "/verify" ? scenario.tamper || {} : {}) }] });
  const settle = scenario.settle === undefined ? { success: true, transaction: "0xmock", network: "base" } : scenario.settle;
  const h = settle === null ? {} : { "x-payment-response": Buffer.from(JSON.stringify(settle)).toString("base64") };
  setTimeout(() => send(200, { ok: true }, h), scenario.delay || 0);
});
srv.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
const BASE = `http://127.0.0.1:${srv.address().port}`;

async function mcp(extraEnv) {
  const env = { ...process.env, WALLET_PRIVATE_KEY: generatePrivateKey(), DYOE_BASE_URL: BASE };
  delete env.DYOE_MAX_PAYMENT_USD; delete env.DYOE_MAX_TOTAL_USD; Object.assign(env, extraEnv);
  const t = new StdioClientTransport({ command: process.execPath, args: [new URL("../index.js", import.meta.url).pathname], env, stderr: "pipe" });
  const c = new Client({ name: "dyoe-budget-test", version: "1.1.0" });
  await c.connect(t);
  return c;
}
const call = async (c, name, args) => { const r = await c.callTool({ name, arguments: args }); let o; try { o = JSON.parse(r.content[0].text); } catch { o = r.content[0].text; } return { o, isError: !!r.isError }; };
const run = async (c, sc, name, args) => { scenario = sc; log = []; return call(c, name, args); };
const signed = () => log.filter((l) => l.paid).length;
const tv = (c, sc = {}) => run(c, sc, "dyoe_token_verdict", { address: TOKEN });

console.log("total budget over MCP:");
let c = await mcp({ DYOE_MAX_TOTAL_USD: "0.05" });
let r = await tv(c);
check(r.o.settlement_status === "settled" && r.o.budget && r.o.budget.spent_usd === 0.02 && r.o.budget.remaining_usd === 0.03, "paid result reports the budget (spent 0.02, 0.03 left)");
r = await tv(c);
check(r.o.budget.spent_usd === 0.04, "second call: spent 0.04");
r = await tv(c);
check(r.isError && r.o.refused === true && log.length === 0 && r.o.budget.remaining_usd === 0.01, "third call ($0.02 > $0.01 left) -> refused locally, no request");
r = await run(c, {}, "dyoe_check_token", { address: TOKEN });
check(log.every((l) => !l.paid), "an exhausted budget leaves the free tool unaffected (nothing signed)");
await c.close();

c = await mcp({ DYOE_MAX_TOTAL_USD: "0.04" });
r = await tv(c, { settle: { success: false, errorReason: "insufficient_funds" } });
check(r.o.settlement_status === "not_settled" && r.o.budget.spent_usd === 0, "not_settled -> released, nothing counted");
r = await tv(c); r = await tv(c);
check(r.o.budget.spent_usd === 0.04 && signed() === 1, "the released amount is usable again (two settled calls fit)");
await c.close();

c = await mcp({ DYOE_MAX_TOTAL_USD: "0.03" });
r = await tv(c, { settle: null });
check(r.o.settlement_status === "unknown" && r.o.budget.spent_usd === 0.02 && /counted against DYOE_MAX_TOTAL_USD/.test(r.o.note), "unknown settlement -> counted as spent, and the result says so");
r = await tv(c);
check(r.isError && r.o.refused === true && log.length === 0, "so the next $0.02 call is refused");
await c.close();

c = await mcp({ DYOE_MAX_TOTAL_USD: "0.03" });
scenario = { delay: 150 }; log = [];
const rs = await Promise.all([1, 2, 3].map(() => call(c, "dyoe_token_verdict", { address: TOKEN })));
check(signed() === 1 && rs.filter((x) => x.o && x.o.settlement_status === "settled").length === 1, "three concurrent $0.02 calls under a $0.03 budget -> exactly one signed");
check(rs.filter((x) => x.isError).every((x) => /exceed DYOE_MAX_TOTAL_USD|refused/.test(typeof x.o === "string" ? x.o : JSON.stringify(x.o))), "the other two are refused before signing");
await c.close();

c = await mcp({ DYOE_MAX_TOTAL_USD: "0.02", DYOE_MAX_PAYMENT_USD: "0.10" });
r = await run(c, {}, "dyoe_verify", { target: "example.com" });
check(r.o.settlement_status === "settled" && r.o.budget.spent_usd === 0.01, "older paid tool (/verify) pays the honest 402 and draws $0.01 from the budget");
r = await run(c, {}, "dyoe_verify", { target: "example.com" });
r = await run(c, {}, "dyoe_verify", { target: "example.com" });
check(r.isError && log.length === 0, "and is refused once the budget is used");
await c.close();

console.log("1.1.1: older paid tools verify recipient, asset, network and amount before signing:");
c = await mcp({ DYOE_MAX_TOTAL_USD: "1.00", DYOE_MAX_PAYMENT_USD: "0.10" });
const tampers = [
  [{ payTo: "0x000000000000000000000000000000000000dEaD" }, "payTo"],
  [{ asset: "0x4200000000000000000000000000000000000006" }, "asset"],
  [{ network: "base-sepolia" }, "network"],
  [{ maxAmountRequired: "50000" }, "amount"],
  [{ resource: "http://evil.example/verify" }, "resource"],
];
for (const [tamper, field] of tampers) {
  r = await run(c, { tamper }, "dyoe_verify", { target: "example.com" });
  const msg = typeof r.o === "string" ? r.o : JSON.stringify(r.o);
  check(r.isError && signed() === 0 && /Refused before signing/.test(msg) && msg.includes(field), `/verify 402 with a wrong ${field} -> refused before signing, nothing paid`);
}
r = await run(c, {}, "dyoe_verify", { target: "example.com" });
check(r.o.budget && r.o.budget.spent_usd === 0.01, "refused attempts held nothing: the budget only shows the one honest payment");
await c.close();

c = await mcp({ DYOE_MAX_TOTAL_USD: "abc" });
r = await tv(c);
check(r.isError && /DYOE_MAX_TOTAL_USD="abc" is not a number/.test(r.o) && log.length === 0, "invalid budget -> every paid call refused, no request");
r = await run(c, {}, "dyoe_check_token", { address: TOKEN });
check(log.every((l) => !l.paid), "invalid budget does not block the free tool");
await c.close();

srv.close();
if (bad) { console.log(`❌ ${bad} failure(s)`); process.exit(1); }
console.log("✅ total budget: enforced before signing, failed payments released, unclear ones counted, no concurrent overshoot. $0 spent.");
process.exit(0);
