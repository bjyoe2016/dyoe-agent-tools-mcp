// pay-guard.js: payment safety for every paid route (1.1.0: /token/verdict only; 1.1.1: all).
//
// The check runs at the signing boundary. x402-fetch passes the accepts[] of the very 402 it is
// about to pay to `paymentRequirementsSelector`, and signs whatever that selector returns. So the
// requirement validated here is exactly the one that gets signed. There is no separate preliminary
// quote that a second 402 could swap. Throwing here aborts before anything is signed.

// Pinned seller terms, read from the live unpaid 402 on 2026-12-05 (not inferred):
//   x402Version 1, scheme "exact", network "base", asset = Base USDC,
//   payTo = DYOE's revenue wallet, resource = <origin><path> (no query string).
export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const DYOE_PAY_TO = "0x834b189a1c087d0af169a905454979952f59e8ac";
// Kept for compatibility. Since 1.1.1 index.js applies strictSelector to every paid route.
export const STRICT = new Set(["/token/verdict"]);

const lc = (s) => String(s || "").toLowerCase();

// "$0.02" -> 20000n (USDC has 6 decimals). Integer math only; rejects anything malformed.
export function priceToAtomic(price) {
  const m = /^\$?(\d+)(?:\.(\d{1,6}))?$/.exec(String(price).trim());
  if (!m) throw new Error(`bad price ${price}`);
  return BigInt(m[1]) * 1000000n + BigInt((m[2] || "").padEnd(6, "0"));
}

// DYOE_MAX_PAYMENT_USD: unset -> 0.10. Set but not a finite number >= 0 -> error (never guess a cap).
export function parseCap(raw) {
  if (raw == null || String(raw).trim() === "") return { ok: true, usd: 0.1 };
  const s = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return { ok: false, error: `DYOE_MAX_PAYMENT_USD="${s}" is not a number >= 0` };
  const usd = Number(s);
  return Number.isFinite(usd) ? { ok: true, usd } : { ok: false, error: `DYOE_MAX_PAYMENT_USD="${s}" is not finite` };
}

// DYOE_MAX_TOTAL_USD: the most this server may spend in total before it restarts. Unset -> 1.00.
// Set but not a finite number >= 0 -> error, and every paid call is refused (never guess a budget).
export function parseTotal(raw) {
  if (raw == null || String(raw).trim() === "") return { ok: true, usd: 1 };
  const s = String(raw).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return { ok: false, error: `DYOE_MAX_TOTAL_USD="${s}" is not a number >= 0` };
  const usd = Number(s);
  return Number.isFinite(usd) ? { ok: true, usd } : { ok: false, error: `DYOE_MAX_TOTAL_USD="${s}" is not finite` };
}

const fmtUsd = (atomic) => "$" + (Number(atomic) / 1e6).toFixed(2);

// The total spending budget. Amounts are atomic USDC (BigInt), so there is no float drift.
// A payment is HELD the moment its 402 is selected, before signing, so concurrent calls cannot
// together overshoot. After the call: not_settled releases the hold; settled and unknown keep it
// as spent (an unclear outcome counts as spent, never as free).
export function createBudget(totalUsd) {
  const total = BigInt(Math.round(totalUsd * 1e6));
  let spent = 0n, held = 0n;
  const remaining = () => total - spent - held;
  return {
    total,
    remaining,
    snapshot: () => ({ total_usd: Number(total) / 1e6, spent_usd: Number(spent) / 1e6, held_usd: Number(held) / 1e6, remaining_usd: Number(remaining()) / 1e6 }),
    // Wrap an x402-fetch selector: refuse before signing if the chosen 402 is over the per-call
    // cap or would exceed the remaining budget; otherwise hold its amount and report it via onHold.
    guard(inner, maxValue, onHold) {
      return (accepts, network, scheme) => {
        const a = inner(accepts, network, scheme);
        const amt = BigInt(a.maxAmountRequired);
        if (amt > maxValue) throw new Error(`Refused before signing: the 402 asks ${fmtUsd(amt)}, above the per-call cap of ${fmtUsd(maxValue)}`);
        if (amt > remaining()) throw new Error(`Refused before signing: ${fmtUsd(amt)} would exceed DYOE_MAX_TOTAL_USD (${fmtUsd(spent + held)} used of ${fmtUsd(total)}, ${fmtUsd(remaining())} left)`);
        held += amt;
        onHold(amt);
        return a;
      };
    },
    settle(amt, outcome) {
      held -= amt;
      if (outcome !== "not_settled") spent += amt;
    },
  };
}

// Plain selector (no longer used by index.js since 1.1.1; kept for the budget unit test).
export function exactSelector(accepts, network) {
  const nets = Array.isArray(network) ? network : network ? [network] : null;
  const a = (Array.isArray(accepts) ? accepts : []).find((x) => x.scheme === "exact" && (!nets || nets.includes(x.network)));
  if (!a) throw new Error("Refused before signing: no exact-scheme payment option on this wallet's network");
  return a;
}

const EVM = /^0x[0-9a-fA-F]{40}$/;
const SOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/; // base58, Solana pubkey length

// Validate token-tool input locally, before any request is made (free or paid).
export function validateTokenArgs(args) {
  const chain = args.chain == null || args.chain === "" ? "base" : lc(args.chain).trim();
  const address = String(args.address || "").trim();
  if (chain !== "base" && chain !== "solana") return { ok: false, error: `unsupported chain "${args.chain}": use base or solana` };
  if (!address) return { ok: false, error: "address is required" };
  if (chain === "base" && !EVM.test(address)) return { ok: false, error: `"${address}" is not a Base token address (0x + 40 hex)` };
  if (chain === "solana" && !SOL.test(address)) return { ok: false, error: `"${address}" is not a Solana mint address (base58)` };
  return { ok: true, args: { address, chain } };
}

// Build the selector x402-fetch calls with the 402 it is about to pay. Accept only a requirement
// that matches every pinned term AND costs exactly the listed price; otherwise throw (no signing).
export function strictSelector({ origin, path, price }) {
  const want = priceToAtomic(price);
  const resource = origin.replace(/\/$/, "") + path;
  return (accepts) => {
    const list = Array.isArray(accepts) ? accepts : [];
    const why = [];
    const ok = list.filter((a) => {
      const bad = [];
      if (a.scheme !== "exact") bad.push(`scheme ${a.scheme}`);
      if (a.network !== "base") bad.push(`network ${a.network}`);
      if (lc(a.asset) !== BASE_USDC) bad.push(`asset ${a.asset}`);
      if (lc(a.payTo) !== DYOE_PAY_TO) bad.push(`payTo ${a.payTo}`);
      if (String(a.resource || "").split("?")[0] !== resource) bad.push(`resource ${a.resource}`);
      let amt = null; try { amt = BigInt(a.maxAmountRequired); } catch { bad.push(`amount ${a.maxAmountRequired}`); }
      if (amt != null && amt !== want) bad.push(`amount ${amt} != ${want}`);
      if (bad.length) why.push(bad.join(", "));
      return bad.length === 0;
    });
    if (ok.length === 0) throw new Error(`Refused before signing: no payment option matches DYOE's terms for ${path} (${why.join(" | ") || "no options"})`);
    // Several options are only acceptable if they are the same terms (they all passed the pins
    // above, so this guards a future field we don't pin from making the choice ambiguous).
    const key = (a) => JSON.stringify([a.scheme, a.network, lc(a.asset), lc(a.payTo), String(a.maxAmountRequired), String(a.resource).split("?")[0]]);
    if (new Set(ok.map(key)).size > 1) throw new Error(`Refused before signing: ambiguous payment options for ${path}`);
    return ok[0];
  };
}

// Settlement as a three-way fact, never a guess: settled | not_settled | unknown.
export function settlementStatus(res, settlement) {
  if (settlement && settlement.success === true) return "settled";
  if (settlement && settlement.success === false) return "not_settled";
  if (!res.ok) return "not_settled"; // DYOE never settles a non-2xx answer
  return "unknown";
}
