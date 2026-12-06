// Wallet-enabled payment-safety tests for the 1.1.0 token tools, over real MCP stdio, with NO money:
// the MCP server runs with a freshly generated throwaway key (zero balance) and DYOE_BASE_URL pointed
// at a local mock seller. Signing happens locally; nothing is broadcast; the mock never settles.
// Proves: the free tool never pays (even when it gets a 402), the paid tool signs ONLY a 402 that
// matches DYOE's pinned terms at exactly $0.02, settlement is reported three ways, and nothing retries.
import http from "node:http";
import assert from "node:assert/strict";
import { generatePrivateKey } from "viem/accounts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseCap, priceToAtomic, validateTokenArgs, strictSelector, DYOE_PAY_TO } from "../pay-guard.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x834b189A1c087d0af169A905454979952F59e8AC";
const TOKEN = "0x4200000000000000000000000000000000000006";
const SOL_MINT = "So11111111111111111111111111111111111111112";
let bad = 0;
const ok = (m) => console.log("  ✓ " + m);
const check = (cond, m) => { if (cond) ok(m); else { console.log("  ✗ " + m); bad++; } };

// ── pure unit checks ──────────────────────────────────────────────────────────────────────
console.log("pay-guard units:");
check(priceToAtomic("$0.02") === 20000n && priceToAtomic("$15") === 15000000n, "price -> atomic USDC (integer math)");
check(parseCap(undefined).usd === 0.1 && parseCap("0.5").usd === 0.5, "cap: default 0.10, explicit 0.5");
check(!parseCap("abc").ok && !parseCap("-1").ok && !parseCap("1e309").ok && !parseCap("NaN").ok, "cap: invalid values rejected, never guessed");
check(validateTokenArgs({ address: TOKEN }).ok && validateTokenArgs({ address: SOL_MINT, chain: "solana" }).ok, "valid Base and Solana addresses accepted");
check(!validateTokenArgs({ address: "0x123" }).ok && !validateTokenArgs({ address: TOKEN, chain: "eth" }).ok && !validateTokenArgs({ address: TOKEN, chain: "solana" }).ok, "bad address / chain / mismatched chain rejected");
check(DYOE_PAY_TO === PAY_TO.toLowerCase(), "pinned payTo is DYOE's revenue wallet");
let threw = false; try { strictSelector({ origin: "https://x", path: "/token/verdict", price: "$0.02" })([]); } catch { threw = true; }
check(threw, "empty accepts -> refused");
const good = { scheme: "exact", network: "base", maxAmountRequired: "20000", resource: "https://x/token/verdict", payTo: PAY_TO, asset: USDC };
const sel = strictSelector({ origin: "https://x", path: "/token/verdict", price: "$0.02" });
check(sel([good]) === good, "selector accepts DYOE's exact terms");
threw = false; try { sel([{ ...good, scheme: "upto" }]); } catch { threw = true; }
check(threw, "selector itself rejects a non-exact scheme (defense in depth)");
threw = false; try { sel([good, { ...good, resource: "https://x/token/verdict?x=1" }]); } catch { threw = true; }
check(!threw, "same terms differing only by query string -> not ambiguous");

// ── mock seller ───────────────────────────────────────────────────────────────────────────
let scenario = {};
let log = [];
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const paid = !!req.headers["x-payment"];
  log.push({ path: u.pathname, query: u.search, paid, xpayment: req.headers["x-payment"] || null });
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  const req402 = (over = {}) => ({ scheme: "exact", network: "base", maxAmountRequired: "20000", resource: origin + "/token/verdict",
    description: "mock", mimeType: "application/json", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: USDC, extra: { name: "USD Coin", version: "2" }, ...over });
  if (u.pathname === "/token/check") {
    if (scenario.free402) return send(402, { x402Version: 1, error: "pay", accepts: [req402({ resource: origin + "/token/check" })] });
    return send(200, { ok: true, verdict: "caution", one_liner: "mock", flags: ["x"] });
  }
  if (u.pathname === "/token/verdict") {
    if (!paid) return send(402, { x402Version: 1, error: "X-PAYMENT header is required", accepts: scenario.accepts ? scenario.accepts(origin, req402) : [req402()] });
    if (scenario.paidStatus && scenario.paidStatus !== 200) return send(scenario.paidStatus, { ok: false, error: "mock failure" });
    const h = scenario.settle === undefined ? { "x-payment-response": Buffer.from(JSON.stringify({ success: true, transaction: "0xmock", network: "base", payer: "0xme" })).toString("base64") }
      : scenario.settle === null ? {} : { "x-payment-response": Buffer.from(JSON.stringify(scenario.settle)).toString("base64") };
    return send(200, { ok: true, verdict: "unknown", evidence: [{ code: "sell_sim", detail: "not testable", source: "mock" }] }, h);
  }
  send(404, { error: "not found" });
});
srv.listen(0, "127.0.0.1"); await new Promise((r) => srv.once("listening", r));
const BASE = `http://127.0.0.1:${srv.address().port}`;

async function mcp(extraEnv = {}) {
  const env = { ...process.env, WALLET_PRIVATE_KEY: generatePrivateKey(), DYOE_BASE_URL: BASE, ...extraEnv };
  delete env.DYOE_MAX_PAYMENT_USD; Object.assign(env, extraEnv);
  const t = new StdioClientTransport({ command: process.execPath, args: [new URL("../index.js", import.meta.url).pathname], env, stderr: "pipe" });
  const c = new Client({ name: "dyoe-pay-test", version: "1.1.0" });
  await c.connect(t);
  return c;
}
const call = async (c, name, args) => { const r = await c.callTool({ name, arguments: args }); let o; try { o = JSON.parse(r.content[0].text); } catch { o = r.content[0].text; } return { o, isError: !!r.isError }; };
const run = async (c, sc, name, args) => { scenario = sc; log = []; return call(c, name, args); };
const signed = () => log.filter((l) => l.paid).length;

const c = await mcp();

console.log("free dyoe_check_token (wallet configured):");
let r = await run(c, {}, "dyoe_check_token", { address: TOKEN });
check(r.o.status === 200 && r.o.free === true && signed() === 0 && log.length === 1, "200, one plain request, no X-PAYMENT");
r = await run(c, { free402: true }, "dyoe_check_token", { address: TOKEN });
check(r.isError && /Refused/.test(r.o) && signed() === 0 && log.length === 1, "unexpected 402 on the free route -> refused, nothing signed, no retry");
r = await run(c, {}, "dyoe_check_token", { address: "not-an-address" });
check(r.isError && log.length === 0, "invalid address -> rejected before any request");

console.log("paid dyoe_token_verdict (wallet configured):");
r = await run(c, {}, "dyoe_token_verdict", { address: TOKEN });
const xp = log.find((l) => l.paid);
let pay = null; try { pay = JSON.parse(Buffer.from(xp.xpayment, "base64").toString()); } catch {}
const auth = pay && pay.payload && pay.payload.authorization;
check(r.o.status === 200 && r.o.settlement_status === "settled" && r.o.charged === true && signed() === 1, "valid $0.02 quote -> signed once, settled");
check(auth && auth.value === "20000" && auth.to.toLowerCase() === PAY_TO.toLowerCase() && pay.network === "base", "signed authorization = exactly 20000 atomic USDC to DYOE on base");
check(r.o.body.verdict === "unknown", "an unknown verdict is passed through as unknown, never turned safe");

const wrong = [
  ["payTo", (o, q) => [q({ payTo: "0x000000000000000000000000000000000000dEaD" })]],
  ["asset", (o, q) => [q({ asset: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb" })]],
  ["network", (o, q) => [q({ network: "base-sepolia" })]],
  ["resource", (o, q) => [q({ resource: "https://evil.example/token/verdict" })]],
  ["amount above $0.02 (still under the $0.10 global cap)", (o, q) => [q({ maxAmountRequired: "30000" })]],
  ["amount below $0.02 (not exact)", (o, q) => [q({ maxAmountRequired: "10000" })]],
  ["scheme", (o, q) => [q({ scheme: "upto" })]],
];
for (const [what, accepts] of wrong) {
  r = await run(c, { accepts }, "dyoe_token_verdict", { address: TOKEN });
  // A non-"exact" scheme is already rejected by x402's own schema parse (schemes = ["exact"] in
  // x402 1.x), one step before our selector; either way nothing may be signed.
  const msg = what === "scheme" ? /Refused before signing|Error calling/ : /Refused before signing/;
  check(r.isError && msg.test(r.o) && signed() === 0, `wrong ${what} -> refused before signing`);
}
r = await run(c, { accepts: (o, q) => [q({ payTo: "0x000000000000000000000000000000000000dEaD" }), q()] }, "dyoe_token_verdict", { address: TOKEN });
const xp2 = log.find((l) => l.paid); let p2 = null; try { p2 = JSON.parse(Buffer.from(xp2.xpayment, "base64").toString()); } catch {}
check(r.o.settlement_status === "settled" && p2 && p2.payload.authorization.to.toLowerCase() === PAY_TO.toLowerCase(), "mixed accepts [bad, good] -> only the matching option is signed");

r = await run(c, { settle: null }, "dyoe_token_verdict", { address: TOKEN });
check(r.o.settlement_status === "unknown" && r.o.charged === null && signed() === 1 && /Do not retry/.test(r.o.note), "200 without settlement header -> unknown (not 'charged'), no retry");
r = await run(c, { settle: { success: false, errorReason: "insufficient_funds" } }, "dyoe_token_verdict", { address: TOKEN });
check(r.o.settlement_status === "not_settled" && r.o.charged === false, "explicit success:false -> not_settled");
r = await run(c, { paidStatus: 500 }, "dyoe_token_verdict", { address: TOKEN });
check(r.isError && r.o.settlement_status === "not_settled" && signed() === 1 && log.length === 2, "paid request fails (500) -> one attempt only, no automatic retry");

r = await run(c, {}, "dyoe_token_verdict", { address: SOL_MINT, chain: "solana" });
check(r.o.settlement_status === "settled" && log[0].query.includes("chain=solana") && JSON.parse(Buffer.from(log.find((l) => l.paid).xpayment, "base64").toString()).network === "base", "Solana token: analysed with chain=solana, paid on Base");
r = await run(c, {}, "dyoe_token_verdict", { address: TOKEN, chain: "solana" });
check(r.isError && log.length === 0, "Base address with chain=solana -> rejected before any request");
await c.close();

console.log("spending cap:");
const low = await mcp({ DYOE_MAX_PAYMENT_USD: "0.01" });
r = await run(low, {}, "dyoe_token_verdict", { address: TOKEN });
check(r.isError && /Refused locally/.test(r.o) && log.length === 0, "cap $0.01 < $0.02 -> refused locally, no request");
await low.close();
const junk = await mcp({ DYOE_MAX_PAYMENT_USD: "abc" });
r = await run(junk, {}, "dyoe_token_verdict", { address: TOKEN });
check(r.isError && /not a number/.test(r.o) && log.length === 0, "invalid cap -> refused, no request");
r = await run(junk, {}, "dyoe_check_token", { address: TOKEN });
check(r.o.status === 200 && signed() === 0, "invalid cap does not block the free tool");
await junk.close();
const high = await mcp({ DYOE_MAX_PAYMENT_USD: "5" });
r = await run(high, { accepts: (o, q) => [q({ maxAmountRequired: "30000" })] }, "dyoe_token_verdict", { address: TOKEN });
check(r.isError && signed() === 0, "a high global cap ($5) does not loosen the exact $0.02 ceiling");
await high.close();

srv.close();
if (bad) { console.log(`❌ ${bad} failure(s)`); process.exit(1); }
console.log("✅ token tools: free never pays; paid signs only DYOE's exact $0.02 terms; settlement is three-way; no retries. $0 spent.");
process.exit(0);
