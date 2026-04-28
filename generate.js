const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");

require("dotenv").config();

const API_KEY = process.env.KIE_API_KEY;
const BASE_URL = "https://api.kie.ai";
const OUTPUT_DIR = path.join(__dirname, "outputs");
const ERROR_LOG = path.join(__dirname, "errors.log");
const POLL_INTERVAL_MS = 3000;

if (!API_KEY) {
  console.error("KIE_API_KEY manquante dans .env");
  process.exit(1);
}

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

function logError(angle, message) {
  const line = `[${new Date().toISOString()}] [${angle}] ${message}\n`;
  fs.appendFileSync(ERROR_LOG, line);
  console.error(`  ERREUR: ${message}`);
}

function request(method, urlStr, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const isHttps = url.protocol === "https:";
    const lib = isHttps ? https : http;

    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    };

    const payload = body ? JSON.stringify(body) : null;
    if (payload) {
      options.headers["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = lib.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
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

function downloadFile(imageUrl, destPath) {
  return new Promise((resolve, reject) => {
    const url = new URL(imageUrl);
    const lib = url.protocol === "https:" ? https : http;

    const file = fs.createWriteStream(destPath);
    lib
      .get(imageUrl, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          file.close();
          fs.unlinkSync(destPath);
          return downloadFile(res.headers.location, destPath)
            .then(resolve)
            .catch(reject);
        }
        res.pipe(file);
        file.on("finish", () => file.close(resolve));
      })
      .on("error", (err) => {
        fs.unlink(destPath, () => {});
        reject(err);
      });
  });
}

async function createTask(prompt) {
  const res = await request("POST", `${BASE_URL}/api/v1/jobs/createTask`, {
    model: "gpt-image-2-text-to-image",
    input: { prompt },
    aspect_ratio: "1:1",
    resolution: "1K",
  });

  if (res.status !== 200 && res.status !== 201) {
    throw new Error(
      `createTask HTTP ${res.status}: ${JSON.stringify(res.body)}`
    );
  }

  const taskId =
    res.body?.data?.taskId ||
    res.body?.taskId ||
    res.body?.data?.task_id ||
    res.body?.task_id;

  if (!taskId) {
    throw new Error(`taskId absent dans la réponse: ${JSON.stringify(res.body)}`);
  }

  return taskId;
}

async function pollUntilDone(taskId) {
  while (true) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

    const res = await request(
      "GET",
      `${BASE_URL}/api/v1/jobs/recordInfo?taskId=${taskId}`
    );

    if (res.status !== 200) {
      throw new Error(
        `recordInfo HTTP ${res.status}: ${JSON.stringify(res.body)}`
      );
    }

    const data = res.body?.data || res.body;
    const state = data?.state || data?.status;

    process.stdout.write(".");

    if (state === "success" || state === "completed" || state === "done") {
      let imageUrl =
        data?.output?.imageUrl ||
        data?.imageUrl ||
        data?.output?.image_url ||
        data?.image_url ||
        (Array.isArray(data?.output) ? data.output[0]?.url : null);

      if (!imageUrl && data?.resultJson) {
        try {
          const parsed = JSON.parse(data.resultJson);
          imageUrl =
            parsed?.resultUrls?.[0] ||
            parsed?.imageUrl ||
            parsed?.url;
        } catch {}
      }

      if (!imageUrl) {
        throw new Error(
          `Image URL absente dans: ${JSON.stringify(data)}`
        );
      }
      return imageUrl;
    }

    if (state === "failed" || state === "error") {
      throw new Error(`Tâche échouée: ${JSON.stringify(data)}`);
    }
  }
}

async function processAngle({ angle, prompt }) {
  console.log(`\n[${angle}] Création de la tâche...`);

  const taskId = await createTask(prompt);
  console.log(`[${angle}] taskId: ${taskId} — polling`);

  const imageUrl = await pollUntilDone(taskId);
  console.log(`\n[${angle}] Image prête: ${imageUrl}`);

  const destPath = path.join(OUTPUT_DIR, `${angle}.png`);
  await downloadFile(imageUrl, destPath);
  console.log(`[${angle}] Sauvegardée → ${destPath}`);
}

async function main() {
  const raw = fs.readFileSync(path.join(__dirname, "prompts.json"), "utf8");
  const { prompts } = JSON.parse(raw);

  console.log(`Génération de ${prompts.length} images avec kie.ai GPT-Image-2`);
  console.log(`Sortie : ${OUTPUT_DIR}\n`);

  for (const item of prompts) {
    try {
      await processAngle(item);
    } catch (err) {
      logError(item.angle, err.message);
    }
  }

  console.log("\nTerminé.");
}

main();
