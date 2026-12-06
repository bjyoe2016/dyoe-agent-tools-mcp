#!/usr/bin/env node
// dyoe-trust-mcp: the DYOE x402 tool shelf (agents.dyoeway.org) as an MCP stdio server.
//
// One MCP tool per live paid endpoint (24), plus free routes (1.1.0: dyoe_check_token). Names, prices, descriptions and inputs come from
// catalog.json, generated from the seller's catalog.js, which the seller's test suite keeps equal
// to the live 402 challenges. The 402 is still the authority: every result reports the price the
// endpoint actually quoted.
//
// Payment model (the wallet never leaves this machine):
//   - No WALLET_PRIVATE_KEY: PREVIEW mode. Each call makes one UNPAID request and returns the x402
//     payment requirements (HTTP 402). Nothing is signed or spent.
//   - WALLET_PRIVATE_KEY set (a dedicated, low-balance Base wallet holding USDC): calls are paid via
//     x402-fetch, capped per call at DYOE_MAX_PAYMENT_USD (default 0.10). Tools priced above the cap
//     (e.g. /review at $15) are refused locally until the cap is raised deliberately.
//   - TOTAL budget: DYOE_MAX_TOTAL_USD (default 1.00) until the server restarts. Each quoted amount is
//     held before signing; failed payments are released, unclear ones count as spent.
//   - FREE routes (catalog free:true) are plain unpaid GETs even when a wallet is set. If one ever
//     answers 402, the call is refused; nothing is signed.
//   - STRICT routes (pay-guard.js, 1.1.0: /token/verdict) pay only a 402 whose scheme, network,
//     asset, payTo, resource and EXACT amount match DYOE's pinned terms, checked on the very
//     challenge being signed. Settlement is reported as settled | not_settled | unknown, and a
//     paid call is never retried automatically.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { STRICT, strictSelector, priceToAtomic, parseCap, parseTotal, createBudget, exactSelector, validateTokenArgs, settlementStatus } from "./pay-guard.js";

const PKG = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf8"));
const CATALOG = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./catalog.json", import.meta.url)), "utf8"));
const BASE = (process.env.DYOE_BASE_URL || CATALOG.origin).replace(/\/$/, "");
const KEY = process.env.WALLET_PRIVATE_KEY || "";
const CAP = parseCap(process.env.DYOE_MAX_PAYMENT_USD);
const MAX_USD = CAP.ok ? CAP.usd : 0;
const TOTAL = parseTotal(process.env.DYOE_MAX_TOTAL_USD);
const BUDGET = createBudget(TOTAL.ok ? TOTAL.usd : 0);
const usd = (s) => Number(String(s).replace(/[$,]/g, ""));

// A paying fetch per call. The selector holds the quoted amount against the total budget before
// anything is signed; onHold tells callRoute what to settle afterwards.
async function payingFetch(route, onHold) {
  const [{ wrapFetchWithPayment }, { privateKeyToAccount }] = await Promise.all([import("x402-fetch"), import("viem/accounts")]);
  const strict = STRICT.has(route.path);
  const maxValue = strict ? priceToAtomic(route.price) : BigInt(Math.round(MAX_USD * 1e6));
  const inner = strict ? strictSelector({ origin: BASE, path: route.path, price: route.price }) : exactSelector;
  return wrapFetchWithPayment(fetch, privateKeyToAccount(KEY), maxValue, BUDGET.guard(inner, maxValue, onHold));
}

export const toolName = (p) => "dyoe_" + p.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "_").toLowerCase();
const nameOf = (r) => r.tool || toolName(r.path);
const isToken = (r) => r.path === "/token/check" || r.path === "/token/verdict";

function inputSchema(query) {
  const shape = {};
  for (const [k, q] of Object.entries(query)) {
    let t = q.type === "number" ? z.number() : z.string();
    t = t.describe(`${q.description}${q.example != null ? ` (e.g. ${q.example})` : ""}`);
    shape[k] = q.required ? t : t.optional();
  }
  return shape;
}

function decode402(res, body) {
  const h = res.headers.get("payment-required");
  let v2 = null;
  if (h) { try { v2 = JSON.parse(Buffer.from(h, "base64").toString()); } catch {} }
  const accepts = (body && body.accepts) || (v2 && v2.accepts) || [];
  const a = accepts[0] || {};
  const amt = a.maxAmountRequired ?? a.amount;
  return { price_usd: amt != null ? Number(amt) / 1e6 : null, network: a.network, asset: a.asset, payTo: a.payTo, x402Version: body && body.x402Version, accepts };
}

const text = (o, isError = false) => ({ content: [{ type: "text", text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }], ...(isError ? { isError: true } : {}) });

async function callRoute(route, args) {
  if (isToken(route)) {
    const v = validateTokenArgs(args || {});
    if (!v.ok) return text(`Invalid input for ${nameOf(route)}: ${v.error}. Nothing was requested or paid.`, true);
    args = v.args;
  }
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(args || {})) if (v != null && v !== "") qs.set(k, String(v));
  const url = `${BASE}${route.path}${qs.toString() ? "?" + qs : ""}`;
  let hold = null; // atomic USDC held against the total budget for this call, once a 402 is selected
  try {
    if (route.free) {
      // Free route: plain fetch, no payment wrapper, even with a wallet configured.
      const res = await fetch(url, { headers: { accept: "application/json" } });
      const raw = await res.text();
      let body; try { body = JSON.parse(raw); } catch { body = raw; }
      if (res.status === 402) {
        return text(`Refused: ${route.path} is a free tool but answered HTTP 402 (payment required). ` +
                    "Nothing was signed or paid. Use the paid tool deliberately if you want a paid answer.", true);
      }
      return text({ status: res.status, free: true, body }, !res.ok);
    }
    const price = usd(route.price);
    if (!KEY) {
      const res = await fetch(url, { headers: { accept: "application/json" } });
      const raw = await res.text();
      let body; try { body = JSON.parse(raw); } catch { body = raw; }
      if (res.status === 402) {
        return text({
          payment_required: true, status: 402, tool: route.path, listed_price: route.price, ...decode402(res, body),
          how: "PREVIEW mode: no WALLET_PRIVATE_KEY is set, so nothing was paid. Set WALLET_PRIVATE_KEY to a dedicated, " +
               "low-balance Base wallet holding USDC to call this tool for real, or pay the 402 at the URL yourself.",
          url,
        });
      }
      return text({ status: res.status, body }, !res.ok);
    }
    if (!CAP.ok) return text(`Refused locally: ${CAP.error}. Fix it (e.g. 0.10) before any paid call.`, true);
    if (!TOTAL.ok) return text(`Refused locally: ${TOTAL.error}. Fix it (e.g. 1.00) before any paid call.`, true);
    if (price > MAX_USD) {
      return text(`Refused locally: ${route.path} costs ${route.price}, above DYOE_MAX_PAYMENT_USD=$${MAX_USD.toFixed(2)}. ` +
                  "Raise DYOE_MAX_PAYMENT_USD deliberately to allow it.", true);
    }
    if (priceToAtomic(route.price) > BUDGET.remaining()) {
      return text({ refused: true, reason: `${route.path} costs ${route.price}, more than the $${(Number(BUDGET.remaining()) / 1e6).toFixed(2)} left of DYOE_MAX_TOTAL_USD. Nothing was requested or paid. Raise DYOE_MAX_TOTAL_USD deliberately, or restart the server to start a new budget.`, budget: BUDGET.snapshot() }, true);
    }
    const strict = STRICT.has(route.path);
    // One attempt only. A paid call is never retried automatically: if the outcome is unclear, a
    // retry could pay twice. The caller sees settlement_status and decides.
    const res = await (await payingFetch(route, (amt) => { hold = amt; }))(url, { method: "GET", headers: { accept: "application/json" } });
    const raw = await res.text();
    let body; try { body = JSON.parse(raw); } catch { body = raw; }
    const pr = res.headers.get("x-payment-response");
    let settlement = null; if (pr) { try { settlement = JSON.parse(Buffer.from(pr, "base64").toString()); } catch {} }
    const settlement_status = hold == null ? "not_settled" : settlementStatus(res, settlement); // no hold = nothing was signed
    if (hold != null) { BUDGET.settle(hold, settlement_status); hold = null; }
    const budget = BUDGET.snapshot();
    if (strict) {
      const charged = settlement_status === "settled" ? true : settlement_status === "not_settled" ? false : null;
      return text({ status: res.status, charged, settlement_status, settlement, body, budget,
        ...(settlement_status === "unknown" ? { note: "Settlement could not be confirmed from the response. It is counted against DYOE_MAX_TOTAL_USD. Do not retry blindly; check the payer wallet on Base before paying again." } : {}) }, !res.ok);
    }
    return text({ status: res.status, charged: !!(settlement && settlement.success !== false), settlement_status, settlement, body, budget }, !res.ok);
  } catch (e) {
    // A payment held but not confirmed (e.g. the network failed after signing) counts as spent.
    if (hold != null) { BUDGET.settle(hold, "unknown"); hold = null; }
    const b = BUDGET.snapshot();
    return text(`Error calling ${route.path}: ${e.message || e}. Budget (DYOE_MAX_TOTAL_USD): $${b.spent_usd.toFixed(2)} spent, $${b.remaining_usd.toFixed(2)} left of $${b.total_usd.toFixed(2)}.`, true);
  }
}

export function buildServer() {
  const server = new McpServer({ name: "dyoe-trust", version: PKG.version });
  for (const r of CATALOG.routes) {
    server.registerTool(nameOf(r), {
      title: `${r.serviceName} (${r.price})`,
      description: r.free ? `${r.description} Price: free (no payment, never signs).`
        : `${r.description} Price: ${r.price} USDC on Base per call, paid via x402.`,
      inputSchema: inputSchema(r.query),
      annotations: { title: `${r.serviceName} (${r.price})`, readOnlyHint: r.path !== "/review" && r.path !== "/approve", openWorldHint: true },
    }, async (args) => callRoute(r, args));
  }
  return server;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildServer().connect(new StdioServerTransport());
  if (!CAP.ok) console.error(`dyoe-trust-mcp: ${CAP.error}. Paid calls will be refused until it is fixed.`);
  if (!TOTAL.ok) console.error(`dyoe-trust-mcp: ${TOTAL.error}. Paid calls will be refused until it is fixed.`);
  console.error(`dyoe-trust-mcp ${PKG.version} (stdio): ${CATALOG.routes.length} tools, ${BASE}${KEY ? `, paying up to $${MAX_USD.toFixed(2)}/call and $${(Number(BUDGET.total) / 1e6).toFixed(2)} in total` : " [PREVIEW: no wallet, nothing is paid]"}`);
}
