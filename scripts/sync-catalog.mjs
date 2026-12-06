// Dev-only (not published): regenerate catalog.json from the seller's catalog.js, which
// tests/catalog-consistency.test.mjs in the seller repo keeps equal to the live 402s.
// Usage: node scripts/sync-catalog.mjs /path/to/seller-repo (e.g. ../agentcash-schemas)
//
// Paid routes come only from the seller's ROUTES. FREE routes (no 402, never paid) are declared
// here because the seller catalog lists paid routes only; each carries free:true and its own tool
// name, and index.js never sends them through the paying fetch.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repo = path.resolve(process.argv[2] || "../x402-live");
const { ROUTES, ORIGIN } = await import(pathToFileURL(path.join(repo, "catalog.js")).href);

const CHAIN = { type: "string", description: "Chain the token lives on: base (default) or solana", example: "base", required: false };

// Inputs the seller handler accepts that its catalog entry does not list (verified in paid-app.js:
// GET /token/verdict reads req.query.chain, default "base").
const EXTRA_QUERY = { "/token/verdict": { chain: CHAIN } };

const FREE_ROUTES = [
  {
    path: "/token/check",
    tool: "dyoe_check_token",
    free: true,
    price: "Free",
    serviceName: "DYOE Token Check",
    description:
      "Use for a quick first screen of a token on Base or Solana before deciding whether to pay for the full verdict. " +
      "Returns safe/caution/avoid/unknown with a one-line reason and the flags found. Free: no wallet, no payment, " +
      "never signs anything. For full sourced evidence (sell simulations, tax, authorities, holder and LP concentration, " +
      "liquidity, project-site trust check, signed attestation) use dyoe_token_verdict ($0.02). Input: address (&chain=solana).",
    tags: ["token", "rug-check", "honeypot", "free"],
    query: {
      address: { type: "string", description: "Token contract address (0x… on Base, base58 mint on Solana)", example: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", required: true },
      chain: CHAIN,
    },
  },
];

const routes = ROUTES.map((r) => ({
  path: r.path, price: r.price, serviceName: r.serviceName, description: r.description, tags: r.tags,
  query: Object.fromEntries([
    ...Object.entries(r.query).map(([k, q]) => [k, { type: q.type, description: q.description, example: q.example, required: !!q.required }]),
    ...Object.entries(EXTRA_QUERY[r.path] || {}),
  ]),
}));
const all = [...routes, ...FREE_ROUTES];
fs.writeFileSync("catalog.json", JSON.stringify({ origin: ORIGIN, generatedFrom: "catalog.js (seller repo) + FREE_ROUTES (scripts/sync-catalog.mjs)", generatedAt: new Date().toISOString().slice(0, 10), routes: all }, null, 2) + "\n");
console.log(`catalog.json: ${all.length} tools (${routes.length} paid from ${repo}, ${FREE_ROUTES.length} free)`);
