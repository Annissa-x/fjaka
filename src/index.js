// FJAKA Worker: serves the static site from ./public and adds two small
// Stripe endpoints for the $49 supporter membership.
//
//   POST /api/checkout        -> creates a Stripe Checkout Session, returns its URL
//   POST /api/stripe-webhook  -> Stripe tells us a payment went through
//
// Secrets (set in Cloudflare, never in this file):
//   STRIPE_SECRET_KEY      restricted key (rk_...) or secret key from Stripe
//   STRIPE_WEBHOOK_SECRET  signing secret (whsec_...) of the webhook endpoint
// Plain settings (wrangler.jsonc "vars"):
//   MEMBERSHIP_INTERVAL    "once" | "year" | "month"
//   MEMBERSHIP_CURRENCY    "usd" | "eur" | ...
//   MEMBERSHIP_AMOUNT      price in the smallest unit, e.g. 4900 = 49.00
//   STRIPE_TAX_ENABLED     "true" only once Stripe Tax has an active registration

import Stripe from "stripe";

const API_VERSION = "2026-11-18.endive";

function stripeClient(env) {
  return new Stripe(env.STRIPE_SECRET_KEY, {
    apiVersion: API_VERSION,
    httpClient: Stripe.createFetchHttpClient(),
  });
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const clean = (v, max = 200) => String(v ?? "").trim().slice(0, max);

// The membership price is created once in Stripe and found again by its lookup key,
// so changing the interval or currency in wrangler.jsonc just makes (or reuses) the matching price.
const PRODUCT = {
  name: "FJAKA neighbour: name a tree on our land, plus monthly letters",
  description:
    "Name one of the trees on our land, and get a handwritten letter from FJAKA every month by post, plus priority access to our first hub.",
};

async function membershipPrice(stripe, env) {
  const interval = env.MEMBERSHIP_INTERVAL || "once";
  const currency = (env.MEMBERSHIP_CURRENCY || "usd").toLowerCase();
  const amount = Number(env.MEMBERSHIP_AMOUNT || 4900);
  const lookupKey = `fjaka_membership_${interval}_${currency}_${amount}`;

  const found = await stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1, expand: ["data.product"] });
  if (found.data.length) {
    const price = found.data[0];
    // Keep the product's name and description in step with what the site offers.
    if (price.product?.name !== PRODUCT.name || price.product?.description !== PRODUCT.description) {
      await stripe.products.update(price.product.id, PRODUCT);
    }
    return { price, recurring: interval !== "once" };
  }

  const products = await stripe.products.search({ query: "metadata['fjaka']:'membership'", limit: 1 });
  const product =
    products.data[0] ||
    (await stripe.products.create({
      ...PRODUCT,
      metadata: { fjaka: "membership" },
    }));

  const price = await stripe.prices.create({
    product: product.id,
    currency,
    unit_amount: amount,
    lookup_key: lookupKey,
    tax_behavior: "exclusive",
    ...(interval !== "once" && { recurring: { interval } }),
  });
  return { price, recurring: interval !== "once" };
}

// The form's country box is free text ("Spain", "UK", "es"), Stripe wants a two-letter code.
const COUNTRY_ALIASES = { usa: "US", "united states of america": "US", america: "US", uk: "GB", england: "GB", scotland: "GB", wales: "GB", "great britain": "GB", taiwan: "TW", "republic of china": "TW", holland: "NL", korea: "KR", "south korea": "KR", uae: "AE", espana: "ES", "españa": "ES", deutschland: "DE", "hong kong sar": "HK", "hong kong": "HK", macau: "MO", macao: "MO", russia: "RU", vietnam: "VN", "czech republic": "CZ", turkey: "TR", "ivory coast": "CI" };
let COUNTRY_NAMES;
function countryCode(input) {
  const t = clean(input, 100).toLowerCase().replace(/\./g, "");
  if (!t) return "";
  if (/^[a-z]{2}$/.test(t) && SHIP_COUNTRIES.includes(t.toUpperCase())) return t.toUpperCase();
  if (COUNTRY_ALIASES[t]) return COUNTRY_ALIASES[t];
  if (!COUNTRY_NAMES) {
    COUNTRY_NAMES = {};
    const dn = new Intl.DisplayNames(["en"], { type: "region" });
    for (const c of SHIP_COUNTRIES) {
      try {
        const n = dn.of(c);
        if (n && n !== c) COUNTRY_NAMES[n.toLowerCase()] = c;
      } catch {}
    }
  }
  return COUNTRY_NAMES[t] || "";
}

function randomLetters(n) {
  const a = "abcdefghijklmnopqrstuvwxyz";
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => a[x % 26]).join("");
}

async function createCheckout(request, env) {
  if (!env.STRIPE_SECRET_KEY) return json({ error: "Payments aren't switched on yet." }, 503);

  let f;
  try {
    f = await request.json();
  } catch {
    return json({ error: "Bad request" }, 400);
  }
  const first = clean(f.first, 80);
  const last = clean(f.last, 80);
  const email = clean(f.email, 200);
  if (!first || !last || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || f.ok !== true) {
    return json({ error: "Please fill in your name and email, and tick the box to commit." }, 400);
  }
  const phone = clean([f.cc, f.phone].filter(Boolean).join(" "), 40);

  // The tree the new neighbour names (1 to 10) and its name. Optional until the tree picker is live.
  const treeNum = Number(f.tree);
  const tree = Number.isInteger(treeNum) && treeNum >= 1 && treeNum <= 10 ? String(treeNum) : "";
  const treeName = clean(f.tree_name, 40).replace(/[\u0000-\u001f]/g, "");
  if (f.tree != null && f.tree !== "" && !tree) return json({ error: "Please pick one of the trees." }, 400);
  const treeMeta = { ...(tree && { tree }), ...(treeName && { tree_name: treeName }) };

  const stripe = stripeClient(env);
  const { price, recurring } = await membershipPrice(stripe, env);
  const origin = new URL(request.url).origin;

  // One Stripe customer per sign-up holds the details from the form,
  // so the member list (with postal addresses) lives in the Stripe Dashboard.
  // Postal address from the form, passed to Stripe so Checkout shows it already filled in.
  const country = countryCode(f.country);
  const address = {
    line1: clean(f.address1, 200),
    line2: clean(f.address2, 200),
    city: clean(f.city, 100),
    postal_code: clean(f.postcode, 20),
    state: clean(f.region, 100),
    country,
  };
  const hasAddress = Boolean(address.line1 && country);

  const customer = await stripe.customers.create({
    name: `${first} ${last}`,
    email,
    ...(phone && { phone }),
    ...(hasAddress && { address, shipping: { name: `${first} ${last}`, address } }),
    metadata: {
      committed_to_move: "yes",
      ...treeMeta,
      source: "fjaka.city join form",
      ...(!hasAddress && clean(f.country) && { country_typed: clean(f.country, 100) }),
    },
  });

  const session = await stripe.checkout.sessions.create({
    mode: recurring ? "subscription" : "payment",
    customer: customer.id,
    customer_update: { name: "auto", address: "auto", shipping: "auto" },
    line_items: [{ price: price.id, quantity: 1 }],
    billing_address_collection: "required",
    shipping_address_collection: { allowed_countries: SHIP_COUNTRIES },
    automatic_tax: { enabled: env.STRIPE_TAX_ENABLED === "true" },
    ...(recurring ? {} : { invoice_creation: { enabled: true } }),
    metadata: { fjaka: "membership", committed_to_move: "yes", ...treeMeta },
    integration_identifier: `fjaka_join_${randomLetters(8)}`,
    success_url: `${origin}/?joined={CHECKOUT_SESSION_ID}#join`,
    cancel_url: `${origin}/#join`,
  });

  return json({ url: session.url });
}

async function webhook(request, env) {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) return new Response("Not configured", { status: 503 });
  const stripe = stripeClient(env);
  const body = await request.text();
  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      body,
      request.headers.get("stripe-signature"),
      env.STRIPE_WEBHOOK_SECRET,
      undefined,
      Stripe.createSubtleCryptoProvider(),
    );
  } catch {
    return new Response("Bad signature", { status: 400 });
  }

  // A member is "paid" once the checkout completes with payment_status "paid"
  // (cards are instant; slower methods arrive later as async_payment_succeeded).
  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const s = event.data.object;
    if (s.metadata?.fjaka === "membership" && s.payment_status === "paid" && s.customer) {
      await stripe.customers.update(s.customer, {
        metadata: { member: "yes", member_since: new Date(event.created * 1000).toISOString().slice(0, 10) },
      });
    }
  }
  if (event.type === "customer.subscription.deleted") {
    const sub = event.data.object;
    await stripe.customers.update(sub.customer, { metadata: { member: "ended" } });
  }
  return new Response("ok");
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/api/checkout") {
      try {
        return await createCheckout(request, env);
      } catch (e) {
        console.error("checkout failed", e?.message);
        return json({ error: "Something went wrong starting the payment. Please try again." }, 500);
      }
    }
    if (request.method === "POST" && pathname === "/api/stripe-webhook") return webhook(request, env);
    return env.ASSETS.fetch(request);
  },
};

// Countries Stripe Checkout may ship letters to. Excludes sanctioned regions Stripe can't serve.
const SHIP_COUNTRIES = (
  "AC AD AE AF AG AI AL AM AO AQ AR AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
  "CA CD CF CG CH CI CK CL CM CN CO CR CV CW CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FO FR GA GB GD GE " +
  "GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IS IT JE JM JO JP KE KG KH KI KM " +
  "KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MK ML MM MN MO MQ MR MS MT MU MV MW MX MY MZ NA " +
  "NC NE NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PY QA RE RO RS RU RW SA SB SC SE SG SH SI SJ " +
  "SK SL SM SN SO SR SS ST SV SX SZ TA TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VN " +
  "VU WF WS XK YE YT ZA ZM ZW ZZ"
).split(" ");
