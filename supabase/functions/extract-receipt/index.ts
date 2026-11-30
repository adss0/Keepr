// Supabase Edge Function: reads a photo of a receipt with Google Gemini and returns its details as JSON.
// The Gemini API key stays here on the server (as the GEMINI_API_KEY secret), never in the app.
// Only Keepr app users can call it: the function asks Supabase Auth to confirm the caller's sign-in
// token first. Signed-out users get an anonymous Supabase session from the app, so they can scan too. Deploy it with "Verify JWT with legacy secret" turned OFF (--no-verify-jwt), because that
// older check also lets anyone with the app's public key through.

import { GoogleGenAI } from "npm:@google/genai@^3.2.0";

/** A free-tier Gemini model. Change it here if Google retires it. */
const MODEL = "gemini-3.5-flash-lite";
const MAX_IMAGE_BASE64_LENGTH = 7_000_000; // About 5 MB of image or PDF data.
/** Scans a day per account: guest sessions (signed out) get fewer, as anyone can make one. */
const DAILY_SCANS = { guest: 20, signedIn: 100 };
const ALLOWED_MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"];

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

/** Only is_receipt is required: anything not visible on the receipt is simply left out. */
const RECEIPT_SCHEMA = {
  type: "object",
  properties: {
    is_receipt: { type: "boolean", description: "False if the image isn't a receipt or order confirmation." },
    retailer: { type: "string", description: "Shop or company name." },
    items: {
      type: "array",
      description:
        "Every product bought, in the order listed, with its own price. Leave out discounts, bags, delivery, service charges and tax lines.",
      items: {
        type: "object",
        properties: {
          name: { type: "string", description: "Product name as a shopper would say it, e.g. \"Sony WH-1000XM5 headphones\"." },
          price_pence: { type: "integer", description: "Price paid for this line, in pence." },
        },
        required: ["name"],
      },
    },
    product: {
      type: "string",
      description:
        "A short title saying what the receipt is for, under 60 characters. One item: its name as a shopper would say it, e.g. \"Sony WH-1000XM5 headphones\". Several items: what the shopping was, then the main things, e.g. \"Food shop: donuts, energy drinks and more\" or \"Phone case and charger\". Never just the first item.",
    },
    total_pence: { type: "integer", description: "Total paid, in pence. £79.99 is 7999." },
    purchase_date: { type: "string", description: "Date of purchase as YYYY-MM-DD." },
    channel: { type: "string", enum: ["in_store", "online"] },
    payment_method: { type: "string", enum: ["credit_card", "debit_card", "cash", "other"] },
    return_window_days: { type: "integer", description: "Only if the receipt states a returns period." },
    warranty_months: { type: "integer", description: "Only if the receipt states a warranty or guarantee." },
    order_number: {
      type: "string",
      description:
        "The order, receipt or transaction number the shop would ask for on a return, e.g. \"ORD-1234567\". Not a card number, barcode or VAT number.",
    },
    printed_text: {
      type: "string",
      description:
        "Every word printed on the receipt in reading order, separated by single spaces, so it can be searched later. At most 1500 characters; leave out card numbers and long codes.",
    },
  },
  required: ["is_receipt"],
};

const PROMPT = `You read photos, screenshots and PDFs of UK shop receipts and online order confirmations for Keepr, an app that tracks return and warranty deadlines.
Extract only what the image shows. Leave out any field that isn't visible or that you would have to guess.
Always fill in retailer, product, total_pence and purchase_date whenever the receipt shows them, and list every item.
Card payments marked "Visa Credit", "Mastercard Credit" or "Amex" are credit_card; "Debit", "Contactless debit" or "Visa Debit" are debit_card.
An emailed order confirmation or delivery note is "online"; a till receipt is "in_store".
Extract the details of this receipt.`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

type Caller = { token: string; projectKey: string; supabaseUrl: string; guest: boolean };

/** The caller, if the request carries the sign-in token of a real Keepr user (checked with Supabase Auth). */
async function signedInCaller(request: Request): Promise<Caller | undefined> {
  const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "");
  const projectKey = request.headers.get("apikey");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  if (!token || !projectKey || !supabaseUrl) return undefined;

  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: projectKey },
  });
  if (!response.ok) return undefined;
  const user = await response.json().catch(() => null);
  if (typeof user?.id !== "string") return undefined;
  return { token, projectKey, supabaseUrl, guest: user.is_anonymous === true };
}

/**
 * Counts this scan against the caller's daily allowance (record_scan in the database) and says whether it's
 * within it. If the scan can't be counted it isn't allowed: otherwise making the count fail would lift the limit.
 */
async function withinDailyScans(caller: Caller): Promise<boolean> {
  const response = await fetch(`${caller.supabaseUrl}/rest/v1/rpc/record_scan`, {
    method: "POST",
    headers: { Authorization: `Bearer ${caller.token}`, apikey: caller.projectKey, "Content-Type": "application/json" },
    body: "{}",
  });
  if (!response.ok) {
    throw new Error(`record_scan failed: ${response.status} ${await response.text()}`);
  }
  const scans = await response.json();
  return typeof scans === "number" && scans <= (caller.guest ? DAILY_SCANS.guest : DAILY_SCANS.signedIn);
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "Use POST" }, 405);
  const caller = await signedInCaller(request);
  if (!caller) return json({ error: "Sign in to scan receipts" }, 401);

  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) return json({ error: "Receipt scanning isn't set up on the server" }, 500);

  let image: string;
  let mediaType: string;
  try {
    const body = await request.json();
    image = String(body.image ?? "");
    mediaType = String(body.mediaType ?? "");
  } catch {
    return json({ error: "Send JSON with image and mediaType" }, 400);
  }
  if (!image || image.length > MAX_IMAGE_BASE64_LENGTH) return json({ error: "The file is missing or larger than 5 MB" }, 400);
  if (!ALLOWED_MEDIA_TYPES.includes(mediaType)) return json({ error: "Use a photo, screenshot or PDF" }, 400);

  let allowed: boolean;
  try {
    allowed = await withinDailyScans(caller);
  } catch (error) {
    console.error(error);
    return json({ error: "The scanning service had a problem. Try again." }, 503);
  }
  if (!allowed) {
    return json(
      { error: caller.guest ? "That's today's limit for scanning without an account. Sign in to scan more." : "That's today's scanning limit. Try again tomorrow." },
      429,
    );
  }

  // Image input in the Interactions API is only on v1beta; the default v1 rejects it with a 400.
  const client = new GoogleGenAI({ apiKey, apiVersion: "v1beta" });

  let outputText: string | undefined;
  try {
    const interaction = await client.interactions.create({
      model: MODEL,
      input: [
        { type: "text", text: PROMPT },
        { type: mediaType === "application/pdf" ? "document" : "image", data: image, mime_type: mediaType },
      ],
      response_format: { type: "text", mime_type: "application/json", schema: RECEIPT_SCHEMA },
    });
    outputText = interaction.output_text;
  } catch (error) {
    const status = (error as { status?: number }).status;
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`Gemini request failed (${status ?? "no status"}): ${reason}`);
    if (status === 429) return json({ error: "Too many scans right now. Try again in a minute." }, 429);
    if (status === 400 || status === 401 || status === 403) {
      // Gemini's reason is in the function's log. It's never sent to the app, as Google can quote the API key in it.
      return json({ error: "Receipt scanning isn't set up correctly on the server." }, 500);
    }
    return json({ error: "The scanning service had a problem. Try again." }, 502);
  }

  if (!outputText) return json({ error: "Couldn't read this receipt" }, 422);
  try {
    return json(JSON.parse(outputText));
  } catch {
    return json({ error: "Couldn't read this receipt" }, 422);
  }
});
