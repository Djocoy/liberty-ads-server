const express = require("express");
const cors = require("cors");
const https = require("https");
const http = require("http");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.KIE_API_KEY;
const KIE_BASE = "https://api.kie.ai";
const POLL_MS = 3000;

app.use(cors());
app.use(express.json());

// ─── HTTP helpers ────────────────────────────────────────────────────────────

function httpRequest(method, urlStr, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === "https:" ? https : http;
    const payload = body ? JSON.stringify(body) : null;

    const options = {
      hostname: url.hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...extraHeaders,
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    };

    const req = lib.request(options, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });

    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function kieRequest(method, path, body = null) {
  return httpRequest(method, `${KIE_BASE}${path}`, body, {
    Authorization: `Bearer ${API_KEY}`,
  });
}

// ─── Shopify ──────────────────────────────────────────────────────────────────

async function fetchShopifyProduct(productUrl) {
  const url = new URL(productUrl);
  const parts = url.pathname.replace(/\/$/, "").split("/");
  const idx = parts.lastIndexOf("products");
  if (idx === -1) throw new Error("URL Shopify invalide (pas de /products/)");

  let handle = parts[idx + 1];
  if (!handle) throw new Error("Handle produit manquant dans l'URL");
  handle = handle.replace(/\.json$/, "");

  const jsonUrl = `${url.protocol}//${url.hostname}/products/${handle}.json`;
  const res = await httpRequest("GET", jsonUrl);

  if (res.status !== 200) {
    throw new Error(`Shopify ${res.status} pour ${jsonUrl}`);
  }
  if (!res.body?.product) throw new Error("Réponse Shopify invalide");
  const product = res.body.product;
  product._firstImageUrl =
    product.images?.[0]?.src ||
    product.variants?.[0]?.featured_image?.src ||
    null;
  return product;
}

function stripHtml(html) {
  return (html || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

// ─── Prompt builder ───────────────────────────────────────────────────────────

const ANGLE_BUILDERS = {
  douleur: ({ title, desc }) =>
    `A frustrated person overwhelmed by the problem that "${title}" solves — ${desc ? desc.slice(0, 80) : "everyday struggle"}, dark moody lighting, realistic photo, Meta ad visual, 1:1 format`,

  preuve_sociale: ({ title, vendor }) =>
    `Satisfied customers celebrating results achieved with "${title}"${vendor ? ` by ${vendor}` : ""}, authentic lifestyle testimonial photo, warm bright lighting, Meta ad visual`,

  curiosite: ({ title }) =>
    `A mysterious glowing spotlight revealing "${title}", floating question marks, dark background with neon accents, curiosity-inducing Meta ad visual, 1:1`,

  urgence: ({ title }) =>
    `Bold red countdown timer, LAST CHANCE banner, product "${title}" highlighted, urgent red-orange palette, high-contrast Meta ad style`,

  benefice: ({ title, desc }) =>
    `A confident smiling person enjoying the key benefit of "${title}" — ${desc ? desc.slice(0, 80) : "freedom and success"}, vibrant lifestyle photo, sunny bright setting, Meta ad visual`,

  peur: ({ title }) =>
    `A worried person missing out on "${title}", dark creeping shadows, fear-of-loss visual metaphor, dramatic lighting, realistic Meta ad style`,

  identitaire: ({ title, vendor }) =>
    `A proud modern person who uses "${title}"${vendor ? ` from ${vendor}` : ""}, confident posture, premium urban background, identity and belonging visual, Meta ad`,

  comparaison: ({ title }) =>
    `Split screen: left — stressed person without "${title}" in grey setting; right — happy liberated person after using it. Before/after contrast, Meta ad style`,

  educatif: ({ title }) =>
    `Clean infographic showing 3 simple steps to use "${title}", flat design with checkmarks and icons, blue and white colour scheme, educational Meta ad visual`,

  story: ({ title, desc }) =>
    `Cinematic storytelling photo: a person's transformation journey thanks to "${title}" — ${desc ? desc.slice(0, 80) : "life-changing moment"}, golden hour light, emotional Meta ad visual`,
};

function buildPrompt(product, angle) {
  const ctx = {
    title: product.title || "this product",
    vendor: product.vendor || "",
    desc: stripHtml(product.body_html).slice(0, 120),
    type: product.product_type || "",
  };

  const builder = ANGLE_BUILDERS[angle];
  if (!builder) throw new Error(`Angle inconnu: ${angle}`);
  return builder(ctx);
}

// ─── kie.ai helpers ───────────────────────────────────────────────────────────

async function createTask(prompt, productImageUrl = null) {
  const input = { prompt };
  if (productImageUrl) input.input_urls = [productImageUrl];

  const res = await kieRequest("POST", "/api/v1/jobs/createTask", {
    model: "gpt-image-2-text-to-image",
    input,
    aspect_ratio: "1:1",
    resolution: "1K",
  });

  if (res.body?.code !== 200) {
    throw new Error(`createTask: ${res.body?.msg || res.status}`);
  }

  const taskId = res.body?.data?.taskId || res.body?.data?.task_id;
  if (!taskId) throw new Error("taskId absent dans la réponse kie.ai");
  return taskId;
}

async function pollUntilDone(taskId) {
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));

    const res = await kieRequest(
      "GET",
      `/api/v1/jobs/recordInfo?taskId=${taskId}`
    );

    if (res.status !== 200) {
      throw new Error(`recordInfo HTTP ${res.status}`);
    }

    const data = res.body?.data || res.body;
    const state = data?.state || data?.status;

    if (state === "failed" || state === "error") {
      throw new Error(`Tâche kie.ai échouée: ${data?.failMsg || state}`);
    }

    if (state === "success" || state === "completed" || state === "done") {
      let imageUrl =
        data?.output?.imageUrl ||
        data?.imageUrl ||
        data?.output?.image_url ||
        data?.image_url;

      if (!imageUrl && data?.resultJson) {
        try {
          const parsed = JSON.parse(data.resultJson);
          imageUrl = parsed?.resultUrls?.[0] || parsed?.imageUrl || parsed?.url;
        } catch {}
      }

      if (!imageUrl) throw new Error("Image URL introuvable dans la réponse");
      return imageUrl;
    }
  }
}

async function generateImage(product, angle) {
  const prompt = buildPrompt(product, angle);
  const taskId = await createTask(prompt, product._firstImageUrl);
  const imageUrl = await pollUntilDone(taskId);
  return { angle, prompt, imageUrl };
}

// ─── Routes ───────────────────────────────────────────────────────────────────

app.get("/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.post("/generate", async (req, res) => {
  const { product_url, angles } = req.body;

  if (!product_url) {
    return res.status(400).json({ error: "product_url requis" });
  }
  if (!Array.isArray(angles) || angles.length === 0) {
    return res.status(400).json({ error: "angles doit être un tableau non vide" });
  }

  const validAngles = Object.keys(ANGLE_BUILDERS);
  const invalid = angles.filter((a) => !validAngles.includes(a));
  if (invalid.length) {
    return res.status(400).json({
      error: `Angles invalides: ${invalid.join(", ")}`,
      valid: validAngles,
    });
  }

  let product;
  try {
    product = await fetchShopifyProduct(product_url);
  } catch (err) {
    return res.status(400).json({ error: `Shopify: ${err.message}` });
  }

  const settled = await Promise.allSettled(
    angles.map((angle) => generateImage(product, angle))
  );

  const results = [];
  const errors = [];

  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      results.push(outcome.value);
    } else {
      errors.push(outcome.reason?.message || String(outcome.reason));
    }
  }

  res.json({
    product: {
      title: product.title,
      handle: product.handle,
      image: product._firstImageUrl,
    },
    results,
    ...(errors.length ? { errors } : {}),
  });
});

// ─── Start ────────────────────────────────────────────────────────────────────

if (!API_KEY) {
  console.error("KIE_API_KEY manquante dans .env");
  process.exit(1);
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
