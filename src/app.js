import { Hono } from "hono";

const app = new Hono();
const SESSION_COOKIE = "fg_session";
const STATUS = { queued: "queued", processing: "processing", ready: "ready", failed: "failed" };
const FILE_TYPES = new Set(["txt", "md", "html", "docx", "pdf"]);
const MIME_TYPES = {
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf"
};

app.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: buildCorsHeaders(c.env) });
  }
  await next();
  for (const [key, value] of Object.entries(buildCorsHeaders(c.env))) {
    c.res.headers.set(key, value);
  }
});

app.use("/api/*", async (c, next) => {
  const path = new URL(c.req.url).pathname;

  if (path.startsWith("/api/admin/")) {
    if (!(await hasValidSession(c.req, c.env))) {
      return jsonError("Dashboard login required.", 401);
    }
    await next();
    return;
  }

  if (path.startsWith("/api/generate") || path.startsWith("/api/status")) {
    const allowed =
      (await hasValidSession(c.req, c.env)) || (await hasValidApiKey(c.req, c.env, c.executionCtx));

    if (!allowed) {
      return jsonError("Unauthorized. Use a session or x-api-key.", 401);
    }
  }

  await next();
});

app.get("/login", async (c) => {
  if (await hasValidSession(c.req, c.env)) {
    return c.redirect("/");
  }

  return c.html(renderLoginPage());
});

app.post("/auth/login", async (c) => {
  const body = await readJson(c);
  const password = typeof body?.password === "string" ? body.password : "";

  if (password !== (c.env.LOGIN_PASSWORD || "Qwerasdf")) {
    return jsonError("Incorrect password.", 401);
  }

  c.header("Set-Cookie", buildSessionCookie(await createSessionToken(c.env), c.env));
  return c.json({ ok: true });
});

app.post("/auth/logout", (c) => {
  c.header("Set-Cookie", clearSessionCookie());
  return c.json({ ok: true });
});

app.get("/healthz", (c) => c.json({ ok: true, service: "file-generator" }));

app.get("/", async (c) => {
  if (!(await hasValidSession(c.req, c.env))) {
    return c.redirect("/login");
  }

  return c.html(renderDashboardPage(getBaseUrl(c.env, c.req.url)));
});

app.get("/api/admin/keys", async (c) => {
  const rows = await c.env.DB.prepare(
    "SELECT id, label, key_prefix, status, created_at, last_used_at FROM api_keys ORDER BY created_at DESC"
  ).all();

  return c.json({
    ok: true,
    keys: rows.results || []
  });
});

app.post("/api/admin/keys", async (c) => {
  const body = await readJson(c, {});
  const label = typeof body?.label === "string" && body.label.trim() ? body.label.trim() : "Generated key";
  const rawKey = createApiKey();
  const createdAt = Date.now();
  const id = crypto.randomUUID();

  await c.env.DB.prepare(
    "INSERT INTO api_keys (id, label, key_prefix, key_hash, status, created_at, last_used_at) VALUES (?, ?, ?, ?, 'active', ?, NULL)"
  )
    .bind(id, label, rawKey.slice(0, 14), await sha256Hex(rawKey), createdAt)
    .run();

  return c.json({
    ok: true,
    rawKey,
    key: {
      id,
      label,
      status: "active",
      createdAt
    }
  });
});

app.post("/api/admin/keys/:id/revoke", async (c) => {
  await c.env.DB.prepare("UPDATE api_keys SET status = 'revoked' WHERE id = ?")
    .bind(c.req.param("id"))
    .run();

  return c.json({ ok: true });
});

app.post("/api/generate", async (c) => {
  try {
    assertGeminiConfigured(c.env);
    const input = validateGenerateRequest(await readJson(c));
    const uuid = crypto.randomUUID();
    const createdAt = Date.now();
    const requestMode = shouldUseAsyncMode(c.env, input.source, input.fileType, input.asyncRequested)
      ? "async"
      : "sync";

    await createJob(c.env, {
      uuid,
      source: input.source,
      fileType: input.fileType,
      status: requestMode === "async" ? STATUS.queued : STATUS.processing,
      requestMode,
      createdAt
    });

    if (requestMode === "async") {
      await c.env.FILE_GENERATION_QUEUE.send({
        uuid,
        source: input.source,
        fileType: input.fileType,
        createdAt,
        requestMode
      });

      return c.json(
        {
          ok: true,
          uuid,
          type: input.fileType,
          status: STATUS.queued,
          queued: true,
          statusUrl: `${getBaseUrl(c.env, c.req.url)}/api/status/${uuid}`
        },
        202
      );
    }

    const result = await processJob(c.env, {
      uuid,
      source: input.source,
      fileType: input.fileType,
      createdAt,
      requestMode
    });

    return c.json({
      ok: true,
      uuid,
      type: input.fileType,
      status: STATUS.ready,
      queued: false,
      url: buildFileUrl(getBaseUrl(c.env, c.req.url), uuid, input.fileType),
      content: result.generatedText
    });
  } catch (error) {
    console.error("Generate request failed:", error);
    return jsonError(error instanceof Error ? error.message : "Generation failed.", 500);
  }
});

app.post("/api/generate/stream", async (c) => {
  try {
    assertGeminiConfigured(c.env);
    const input = validateGenerateRequest(await readJson(c));
    const uuid = crypto.randomUUID();
    const createdAt = Date.now();
    const root = getBaseUrl(c.env, c.req.url);
    const queued = shouldUseAsyncMode(c.env, input.source, input.fileType, input.asyncRequested);

    await createJob(c.env, {
      uuid,
      source: input.source,
      fileType: input.fileType,
      status: queued ? STATUS.queued : STATUS.processing,
      requestMode: queued ? "async" : "stream",
      createdAt
    });

    if (queued) {
      await c.env.FILE_GENERATION_QUEUE.send({
        uuid,
        source: input.source,
        fileType: input.fileType,
        createdAt,
        requestMode: "async"
      });

      return new Response(
        toSse("queued", {
          ok: true,
          uuid,
          type: input.fileType,
          status: STATUS.queued,
          statusUrl: `${root}/api/status/${uuid}`
        }),
        {
          status: 202,
          headers: buildSseHeaders(c.env)
        }
      );
    }

    const stream = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        const send = (event, data) => controller.enqueue(encoder.encode(toSse(event, data)));

        c.executionCtx.waitUntil(
          (async () => {
            try {
              send("meta", { ok: true, uuid, type: input.fileType, status: STATUS.processing });
              const generatedText = await streamWithGemini(c.env, input.source, input.fileType, (delta) => {
                if (delta) {
                  send("chunk", { delta });
                }
              });
              send("status", { ok: true, uuid, stage: "saving" });
              await saveGeneratedFile(c.env, {
                uuid,
                source: input.source,
                fileType: input.fileType,
                generatedText,
                createdAt,
                requestMode: "stream"
              });
              send("complete", {
                ok: true,
                uuid,
                type: input.fileType,
                status: STATUS.ready,
                url: buildFileUrl(root, uuid, input.fileType),
                content: generatedText
              });
            } catch (error) {
              await markJobFailed(c.env, uuid, error instanceof Error ? error.message : "Streaming failed.");
              send("error", {
                ok: false,
                uuid,
                error: error instanceof Error ? error.message : "Streaming failed."
              });
            } finally {
              controller.close();
            }
          })()
        );
      }
    });

    return new Response(stream, { headers: buildSseHeaders(c.env) });
  } catch (error) {
    console.error("Stream request failed:", error);
    return jsonError(error instanceof Error ? error.message : "Failed to start streaming.", 500);
  }
});

app.get("/api/status/:uuid", async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT uuid, file_type, status, request_mode, generated_text, r2_key, error_message, created_at, updated_at FROM generated_files WHERE uuid = ?"
  )
    .bind(c.req.param("uuid"))
    .first();

  if (!row) {
    return jsonError("File record not found.", 404);
  }

  const root = getBaseUrl(c.env, c.req.url);
  return c.json({
    ok: true,
    uuid: row.uuid,
    type: row.file_type,
    status: row.status,
    mode: row.request_mode,
    content: row.generated_text || null,
    error: row.error_message || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    url: row.status === STATUS.ready && row.r2_key ? buildFileUrl(root, row.uuid, row.file_type) : null
  });
});

app.get("/files/:name", async (c) => {
  const uuid = String(c.req.param("name")).split(".")[0];
  const row = await c.env.DB.prepare(
    "SELECT uuid, file_type, r2_key, status FROM generated_files WHERE uuid = ?"
  )
    .bind(uuid)
    .first();

  if (!row || row.status !== STATUS.ready || !row.r2_key) {
    return c.text("File not found.", 404);
  }

  const object = await c.env.FILES_BUCKET.get(row.r2_key);
  if (!object) {
    return c.text("Stored file is missing.", 404);
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=3600");
  headers.set("Content-Type", headers.get("Content-Type") || MIME_TYPES[row.file_type] || "application/octet-stream");

  if (!headers.has("Content-Disposition")) {
    headers.set("Content-Disposition", buildContentDisposition(row.file_type, `${row.uuid}.${row.file_type}`));
  }

  return new Response(object.body, { headers });
});

app.get("/favicon.ico", (c) => c.body(null, 204));

app.notFound((c) => c.text("Not found.", 404));
app.onError((error, c) => {
  console.error("Unhandled application error:", error);
  return c.json({ ok: false, error: "Internal Server Error" }, 500);
});

async function queue(batch, env) {
  for (const message of batch.messages) {
    try {
      await processJob(env, message.body);
      message.ack();
    } catch (error) {
      console.error("Queue job failed:", error);
      if (message.body?.uuid) {
        await markJobFailed(env, message.body.uuid, error instanceof Error ? error.message : "Queue job failed.");
      }
      message.ack();
    }
  }
}

async function processJob(env, payload) {
  await env.DB.prepare("UPDATE generated_files SET status = ?, error_message = NULL, updated_at = ? WHERE uuid = ?")
    .bind(STATUS.processing, Date.now(), payload.uuid)
    .run();

  const generatedText = await generateWithGemini(env, payload.source, payload.fileType);
  await saveGeneratedFile(env, { ...payload, generatedText });
  return { generatedText };
}

async function createJob(env, job) {
  await env.DB.prepare(
    "INSERT INTO generated_files (uuid, prompt_source, file_type, status, request_mode, generated_text, r2_key, error_message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)"
  )
    .bind(job.uuid, job.source, job.fileType, job.status, job.requestMode, job.createdAt, job.createdAt)
    .run();
}

async function saveGeneratedFile(env, job) {
  const file = await buildFileArtifact(job.fileType, job.generatedText);
  const r2Key = buildR2Key(job.uuid, job.fileType, job.createdAt);

  try {
    await env.FILES_BUCKET.put(r2Key, file.body, {
      httpMetadata: {
        contentType: file.contentType,
        contentDisposition: buildContentDisposition(job.fileType, `${job.uuid}.${job.fileType}`)
      },
      customMetadata: {
        uuid: job.uuid,
        fileType: job.fileType
      }
    });

    await env.DB.prepare(
      "UPDATE generated_files SET status = ?, request_mode = ?, generated_text = ?, r2_key = ?, error_message = NULL, updated_at = ? WHERE uuid = ?"
    )
      .bind(STATUS.ready, job.requestMode, buildPreview(job.generatedText), r2Key, Date.now(), job.uuid)
      .run();
  } catch (error) {
    await env.FILES_BUCKET.delete(r2Key).catch(() => {});
    throw error;
  }
}

async function markJobFailed(env, uuid, message) {
  await env.DB.prepare("UPDATE generated_files SET status = ?, error_message = ?, updated_at = ? WHERE uuid = ?")
    .bind(STATUS.failed, message, Date.now(), uuid)
    .run();
}

function validateGenerateRequest(body) {
  const source = typeof body?.source === "string" ? body.source.trim() : "";
  const fileType = typeof body?.type === "string" ? body.type.toLowerCase().replace(/^\./, "").trim() : "";

  if (!source) {
    throw new Error("`source` is required.");
  }

  if (!FILE_TYPES.has(fileType)) {
    throw new Error("Unsupported `type`. Use txt, md, html, docx, or pdf.");
  }

  return {
    source,
    fileType,
    asyncRequested: body?.async === true
  };
}

function shouldUseAsyncMode(env, source, fileType, asyncRequested) {
  if (asyncRequested) {
    return true;
  }

  const threshold = Number(env.ASYNC_SOURCE_THRESHOLD || 9000);
  return source.length >= threshold || ((fileType === "docx" || fileType === "pdf") && source.length >= Math.floor(threshold / 2));
}

function assertGeminiConfigured(env) {
  if (!env.GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY secret.");
  }
}

async function generateWithGemini(env, source, fileType) {
  const model = env.GEMINI_MODEL || "gemini-3.1-pro-preview";
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": env.GEMINI_API_KEY
    },
    body: JSON.stringify(buildGeminiRequestBody(buildGeminiPrompt(source, fileType)))
  });

  if (!response.ok) {
    throw new Error(`Gemini API error (${response.status}): ${await response.text()}`);
  }

  const text = extractGeminiText(await response.json());
  if (!text) {
    throw new Error("Gemini returned an empty response.");
  }

  return sanitizeGeneratedText(text, fileType);
}

async function streamWithGemini(env, source, fileType, onDelta) {
  const model = env.GEMINI_MODEL || "gemini-3.1-pro-preview";
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": env.GEMINI_API_KEY
    },
    body: JSON.stringify(buildGeminiRequestBody(buildGeminiPrompt(source, fileType)))
  });

  if (!response.ok || !response.body) {
    const fallback = await generateWithGemini(env, source, fileType);
    await onDelta(fallback);
    return fallback;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let snapshot = "";
  let fullText = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }

    buffer += decoder.decode(value, { stream: true });
    let separator;
    while ((separator = buffer.match(/\r?\n\r?\n/))) {
      const raw = buffer.slice(0, separator.index);
      buffer = buffer.slice(separator.index + separator[0].length);

      const payload = raw
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");

      if (!payload || payload === "[DONE]") {
        continue;
      }

      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }

      const current = extractGeminiText(parsed);
      if (!current) {
        continue;
      }

      const delta = current.startsWith(snapshot) ? current.slice(snapshot.length) : current;
      snapshot = current.startsWith(snapshot) ? current : `${snapshot}${current}`;

      if (delta) {
        fullText += delta;
        await onDelta(delta);
      }
    }
  }

  return sanitizeGeneratedText(fullText || (await generateWithGemini(env, source, fileType)), fileType);
}

function buildGeminiPrompt(source, fileType) {
  return [
    "You are a professional document generation assistant.",
    `Target file type: ${fileType}.`,
    buildFormatInstruction(fileType),
    "Rewrite, organize, expand where helpful, and produce polished output.",
    "Return only the document content. No markdown fences or commentary.",
    "",
    "Source material:",
    source
  ].join("\n");
}

function buildGeminiRequestBody(prompt) {
  return {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.7,
      topP: 0.9
    }
  };
}

function buildFormatInstruction(fileType) {
  if (fileType === "txt") return "Produce plain UTF-8 text with readable headings and spacing.";
  if (fileType === "md") return "Produce clean Markdown with headings, lists, and short paragraphs.";
  if (fileType === "html") return "Produce a complete standalone HTML document.";
  if (fileType === "docx") return "Produce structured prose that can be converted into a basic DOCX.";
  if (fileType === "pdf") return "Produce structured prose that can be rendered into a simple PDF.";
  return "Produce polished document text.";
}

function extractGeminiText(data) {
  return (data?.candidates || [])
    .flatMap((candidate) => candidate?.content?.parts || [])
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("")
    .trim();
}

function sanitizeGeneratedText(text, fileType) {
  const cleaned = text.replace(/^```[\w-]*\s*/i, "").replace(/\s*```$/, "").trim();
  if (fileType !== "html") {
    return cleaned;
  }

  return /^\s*<!doctype html/i.test(cleaned) || /^\s*<html[\s>]/i.test(cleaned)
    ? cleaned
    : `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Generated File</title></head><body>${cleaned}</body></html>`;
}

async function buildFileArtifact(fileType, text) {
  if (fileType === "txt" || fileType === "md" || fileType === "html") {
    return { body: new TextEncoder().encode(text), contentType: MIME_TYPES[fileType] };
  }

  if (fileType === "docx") {
    return { body: await buildDocxBuffer(text), contentType: MIME_TYPES.docx };
  }

  if (fileType === "pdf") {
    return { body: await buildPdfBuffer(text), contentType: MIME_TYPES.pdf };
  }

  throw new Error(`Unsupported file type: ${fileType}`);
}

async function buildDocxBuffer(text) {
  const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import("docx");
  const children = text.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return new Paragraph({ children: [new TextRun("")] });
    if (trimmed.startsWith("### ")) return new Paragraph({ heading: HeadingLevel.HEADING_3, children: [new TextRun(trimmed.slice(4))] });
    if (trimmed.startsWith("## ")) return new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun(trimmed.slice(3))] });
    if (trimmed.startsWith("# ")) return new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun(trimmed.slice(2))] });
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) return new Paragraph({ bullet: { level: 0 }, children: [new TextRun(trimmed.slice(2))] });
    return new Paragraph({ children: [new TextRun(trimmed)] });
  });

  const document = new Document({ sections: [{ properties: {}, children }] });
  const blob = await Packer.toBlob(document);
  return blob.arrayBuffer();
}

async function buildPdfBuffer(text) {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const pdf = await PDFDocument.create();
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const width = 595;
  const height = 842;
  const margin = 50;
  const maxWidth = width - margin * 2;
  let page = pdf.addPage([width, height]);
  let y = height - margin;

  const nextPage = () => {
    page = pdf.addPage([width, height]);
    y = height - margin;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) {
      y -= 10;
      continue;
    }

    let font = normal;
    let fontSize = 12;
    if (line.startsWith("# ")) {
      font = bold;
      fontSize = 20;
      line = line.slice(2);
    } else if (line.startsWith("## ")) {
      font = bold;
      fontSize = 16;
      line = line.slice(3);
    } else if (line.startsWith("### ")) {
      font = bold;
      fontSize = 14;
      line = line.slice(4);
    }

    const lines = wrapPdfText(line, font, fontSize, maxWidth);
    if (y - lines.length * (fontSize + 4) < margin) {
      nextPage();
    }

    for (const item of lines) {
      page.drawText(item, { x: margin, y, size: fontSize, font, color: rgb(0.12, 0.12, 0.16) });
      y -= fontSize + 4;
    }
    y -= 4;
  }

  return pdf.save();
}

function wrapPdfText(text, font, fontSize, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }

  if (current) lines.push(current);
  return lines.length ? lines : [text];
}

async function hasValidSession(req, env) {
  const token = readCookie(readHeader(req, "cookie"), SESSION_COOKIE);
  if (!token) return false;

  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  if ((await signValue(payload, env)) !== signature) return false;

  try {
    const data = JSON.parse(decodeBase64Url(payload));
    return typeof data?.exp === "number" && data.exp > Date.now();
  } catch {
    return false;
  }
}

async function createSessionToken(env) {
  const ttlHours = Number(env.SESSION_TTL_HOURS || 24);
  const payload = encodeBase64Url(JSON.stringify({ iat: Date.now(), exp: Date.now() + ttlHours * 60 * 60 * 1000 }));
  return `${payload}.${await signValue(payload, env)}`;
}

async function signValue(value, env) {
  const secret = env.SESSION_SECRET || `fallback:${env.GEMINI_API_KEY || env.LOGIN_PASSWORD || "Qwerasdf"}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return encodeBytes(new Uint8Array(signature));
}

function buildSessionCookie(token, env) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${Number(env.SESSION_TTL_HOURS || 24) * 3600}`;
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`;
}

async function hasValidApiKey(req, env, executionCtx) {
  const rawKey = readApiKey(req);
  if (!rawKey) return false;

  const row = await env.DB.prepare("SELECT id FROM api_keys WHERE key_hash = ? AND status = 'active' LIMIT 1")
    .bind(await sha256Hex(rawKey))
    .first();

  if (!row) return false;
  if (executionCtx) {
    executionCtx.waitUntil(env.DB.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
  }
  return true;
}

function readApiKey(req) {
  const explicit = req.header("x-api-key");
  if (explicit) return explicit.trim();
  const authorization = req.header("authorization") || "";
  return authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : "";
}

function createApiKey() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `fg_${encodeBytes(bytes)}`;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readJson(c, fallback = null) {
  try {
    return await c.req.json();
  } catch {
    if (fallback !== null) return fallback;
    throw new Error("Request body must be valid JSON.");
  }
}

function buildCorsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.CORS_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
    "Access-Control-Max-Age": "86400"
  };
}

function buildSseHeaders(env) {
  return {
    ...buildCorsHeaders(env),
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive"
  };
}

function jsonError(message, status) {
  return new Response(JSON.stringify({ ok: false, error: message }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

function toSse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function readCookie(header, name) {
  const match = String(header || "")
    .split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`));

  return match ? match.slice(name.length + 1) : "";
}

function readHeader(req, name) {
  if (typeof req?.header === "function") {
    return req.header(name) || "";
  }

  if (req?.raw?.headers) {
    return req.raw.headers.get(name) || "";
  }

  if (req?.headers) {
    return req.headers.get(name) || "";
  }

  return "";
}

function encodeBase64Url(value) {
  return encodeBytes(new TextEncoder().encode(value));
}

function encodeBytes(bytes) {
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4 || 4)) % 4);
  return atob(padded);
}

function buildPreview(text) {
  return text.length > 12000 ? `${text.slice(0, 12000)}\n\n[Preview truncated]` : text;
}

function buildR2Key(uuid, fileType, createdAt) {
  const date = new Date(createdAt);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `generated/${year}/${month}/${uuid}.${fileType}`;
}

function buildContentDisposition(fileType, filename) {
  return `${fileType === "docx" ? "attachment" : "inline"}; filename="${filename}"`;
}

function buildFileUrl(root, uuid, fileType) {
  return `${root}/files/${uuid}.${fileType}`;
}

function getBaseUrl(env, requestUrl) {
  return env.PUBLIC_BASE_URL || new URL(requestUrl).origin;
}

function renderLoginPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Login</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:linear-gradient(135deg,#f8f1e7,#eadac6);font-family:"Avenir Next","Segoe UI",sans-serif;color:#2d2015}.card{width:min(420px,92vw);background:rgba(255,251,245,.94);border:1px solid rgba(92,64,40,.12);border-radius:28px;padding:28px;box-shadow:0 24px 80px rgba(61,39,18,.14)}h1{margin:10px 0 8px;font-family:Georgia,serif;font-size:34px}.muted{color:#6c5948;line-height:1.6}input,button{width:100%;padding:14px 16px;border-radius:16px;font:inherit}input{border:1px solid rgba(92,64,40,.14);margin:14px 0 10px}button{border:none;background:linear-gradient(135deg,#c35e33,#7f3418);color:#fff;font-weight:700;cursor:pointer}.error{color:#9f2f2f;min-height:20px;margin-top:10px}</style></head><body><main class="card"><div class="muted">gen.aryuki.com</div><h1>Enter the dashboard.</h1><p class="muted">Use the default password <code>Qwerasdf</code> unless you override <code>LOGIN_PASSWORD</code>.</p><form id="login-form"><input id="password" type="password" placeholder="Password" autocomplete="current-password"><button type="submit">Sign in</button><div class="error" id="error"></div></form></main><script>const f=document.getElementById("login-form"),p=document.getElementById("password"),e=document.getElementById("error");f.addEventListener("submit",async(a)=>{a.preventDefault();e.textContent="";const r=await fetch("/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({password:p.value})});const j=await r.json().catch(()=>({ok:false,error:"Login failed."}));if(!r.ok||!j.ok){e.textContent=j.error||"Login failed.";return}location.href="/"});</script></body></html>`;
}

function renderDashboardPage(root) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AI File Generator</title><style>:root{--line:rgba(89,61,38,.12);--text:#2b2016;--muted:#6f5d4d;--accent:#c35e33;--accent2:#7f3418;--user:#f2d8b7;--assistant:#fff4e6}*{box-sizing:border-box}body{margin:0;padding:18px;background:linear-gradient(135deg,#f8f1e6,#ebddca);font-family:"Avenir Next","Segoe UI",sans-serif;color:var(--text)}.wrap{width:min(1180px,100%);margin:0 auto;display:grid;gap:18px}.panel{background:rgba(255,251,245,.93);border:1px solid var(--line);border-radius:26px;padding:20px;box-shadow:0 20px 70px rgba(65,40,18,.12)}.hero{display:flex;justify-content:space-between;gap:18px;align-items:flex-start;flex-wrap:wrap}h1{margin:8px 0;font-family:Georgia,serif;font-size:clamp(30px,4.6vw,46px)}p,.meta{color:var(--muted);line-height:1.6}.grid{display:grid;grid-template-columns:1.35fr .95fr;gap:18px}.chat{min-height:420px;max-height:620px;overflow:auto;display:flex;flex-direction:column;gap:12px;margin-bottom:14px}.bubble{max-width:92%;padding:14px 16px;border:1px solid var(--line);border-radius:20px;white-space:pre-wrap;line-height:1.65;background:var(--assistant)}.bubble.user{align-self:flex-end;background:var(--user)}.bubble strong{display:block;margin-bottom:6px;color:var(--accent2);font-size:13px}textarea,input,select,button{font:inherit}textarea{width:100%;min-height:170px;padding:15px;border-radius:18px;border:1px solid var(--line);background:#fffaf2}input,select{width:100%;padding:12px 14px;border-radius:14px;border:1px solid var(--line);background:#fff}.row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}.grow{flex:1 1 220px}.primary,.ghost{padding:11px 16px;border-radius:999px;cursor:pointer}.primary{border:none;background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;font-weight:700}.ghost{border:1px solid var(--line);background:#fff}.keys{display:grid;gap:10px;margin-top:14px}.key{border:1px solid var(--line);border-radius:16px;padding:14px;background:#fffaf2}.download{display:inline-flex;margin-top:10px;padding:10px 14px;border-radius:999px;background:#20160f;color:#fff;text-decoration:none}.flash{margin-top:12px;padding:12px 14px;border-radius:16px;background:rgba(51,156,93,.08);border:1px solid rgba(45,137,84,.15);color:#205a39;white-space:pre-wrap}.hidden{display:none}@media(max-width:920px){.grid{grid-template-columns:1fr}}</style></head><body><main class="wrap"><section class="panel hero"><div><div class="meta">gen.aryuki.com</div><h1>Generate files, stream output, issue API keys.</h1><p>Dashboard users can create access keys for other web apps. External apps call <code>${root}/api/generate</code> or <code>${root}/api/generate/stream</code> with <code>x-api-key</code>.</p></div><button class="ghost" id="logout-button" type="button">Log out</button></section><section class="grid"><section class="panel"><h2>Generator</h2><p class="meta">Small requests stream Gemini output in real time. Large requests are queued and exposed through the status API.</p><div class="chat" id="chat"><div class="bubble"><strong>Generator</strong>Enter source text, choose a format, and submit. Use the async checkbox to force Cloudflare Queue processing.</div></div><form id="generator-form"><textarea id="source" placeholder="Paste your source text, brief, meeting notes, or requirements here."></textarea><div class="row"><select id="type" class="grow"><option value="md">Markdown (.md)</option><option value="txt">Text (.txt)</option><option value="html">HTML (.html)</option><option value="docx">Word (.docx)</option><option value="pdf">PDF (.pdf)</option></select><label><input id="stream" type="checkbox" checked> Stream</label><label><input id="force-async" type="checkbox"> Async queue</label><button class="primary" id="submit-button" type="submit">Generate</button></div></form></section><aside class="panel"><h2>API Keys</h2><p class="meta">Keys are shown only once at creation time. Use them in <code>x-api-key</code> or as a Bearer token.</p><form id="key-form"><div class="row"><input id="key-label" class="grow" type="text" placeholder="Label, e.g. CMS integration"><button class="primary" type="submit">Create key</button></div></form><div id="new-key-box" class="flash hidden"></div><div class="keys" id="key-list"></div><p class="meta">Status endpoint: <code>${root}/api/status/:uuid</code></p></aside></section></main><script>const chat=document.getElementById("chat"),form=document.getElementById("generator-form"),source=document.getElementById("source"),type=document.getElementById("type"),stream=document.getElementById("stream"),forceAsync=document.getElementById("force-async"),submit=document.getElementById("submit-button"),keyForm=document.getElementById("key-form"),keyLabel=document.getElementById("key-label"),keyList=document.getElementById("key-list"),newKeyBox=document.getElementById("new-key-box"),logoutButton=document.getElementById("logout-button");const esc=(v)=>String(v).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");function bubble(role,title,content){const n=document.createElement("div");n.className="bubble"+(role==="user"?" user":"");n.innerHTML="<strong>"+esc(title)+"</strong>"+esc(content);chat.appendChild(n);chat.scrollTop=chat.scrollHeight;return n}function updateBubble(node,content,extra){node.innerHTML="<strong>Generator</strong>"+esc(content)+(extra||"");chat.scrollTop=chat.scrollHeight}async function bad(res){const j=await res.json().catch(()=>({error:"Request failed."}));throw new Error(j.error||"Request failed.")}async function loadKeys(){const res=await fetch("/api/admin/keys");if(!res.ok)return;const j=await res.json();const items=j.keys||[];keyList.innerHTML=items.length?items.map((k)=>'<div class="key"><div><strong>'+esc(k.label)+'</strong></div><div class="meta">Prefix: <code>'+esc(k.key_prefix)+'</code></div><div class="meta">Status: '+esc(k.status)+'</div><div class="meta">Created: '+new Date(k.created_at).toLocaleString()+'</div><div class="meta">Last used: '+(k.last_used_at?new Date(k.last_used_at).toLocaleString():"Never")+'</div>'+(k.status==="active"?'<button class="ghost" data-revoke="'+esc(k.id)+'" style="margin-top:10px">Revoke</button>':'')+'</div>').join(""):'<div class="key">No API keys yet.</div>'}async function revokeKey(id){const res=await fetch("/api/admin/keys/"+encodeURIComponent(id)+"/revoke",{method:"POST"});if(!res.ok)await bad(res);await loadKeys()}async function poll(uuid,node){for(let i=0;i<120;i+=1){await new Promise((r)=>setTimeout(r,2000));const res=await fetch("/api/status/"+encodeURIComponent(uuid));if(!res.ok)continue;const j=await res.json();if(j.status==="ready"){updateBubble(node,j.content||"Your file is ready.",'<div class="meta">UUID: '+esc(j.uuid)+' | Type: '+esc(j.type)+'</div><a class="download" href="'+encodeURI(j.url)+'" target="_blank" rel="noreferrer">Open file</a>');return}if(j.status==="failed"){updateBubble(node,j.error||"Async job failed.");return}updateBubble(node,"Job queued. UUID: "+j.uuid+"\\nCurrent status: "+j.status)}updateBubble(node,"Polling timed out. Check the status endpoint later.")}async function readSse(res,handlers){const reader=res.body.getReader(),decoder=new TextDecoder();let buffer="";while(true){const {value,done}=await reader.read();if(done)break;buffer+=decoder.decode(value,{stream:true});let m;while((m=buffer.match(/\\r?\\n\\r?\\n/))){const raw=buffer.slice(0,m.index);buffer=buffer.slice(m.index+m[0].length);const lines=raw.split(/\\r?\\n/);let eventName="message";const data=[];for(const line of lines){if(line.startsWith("event:"))eventName=line.slice(6).trim();else if(line.startsWith("data:"))data.push(line.slice(5).trimStart())}if(!data.length)continue;const payload=JSON.parse(data.join("\\n"));if(handlers[eventName])await handlers[eventName](payload)}}}form.addEventListener("submit",async(e)=>{e.preventDefault();const text=source.value.trim();const fileType=type.value;const doStream=stream.checked&&!forceAsync.checked;const doAsync=forceAsync.checked;if(!text){bubble("assistant","Generator","Please enter source content first.");return}bubble("user","Request",text+"\\n\\nType: "+fileType+(doAsync?"\\nMode: async":doStream?"\\nMode: stream":"\\nMode: sync"));const pending=bubble("assistant","Generator","Working...");submit.disabled=true;submit.textContent="Working...";try{if(doStream){const res=await fetch("/api/generate/stream",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({source:text,type:fileType,async:doAsync})});if(!res.ok)await bad(res);let streamed="";await readSse(res,{meta:async(p)=>updateBubble(pending,"Streaming... UUID: "+p.uuid),chunk:async(p)=>{streamed+=p.delta||"";updateBubble(pending,streamed||"Streaming...")},status:async()=>updateBubble(pending,streamed+"\\n\\nSaving file..."),queued:async(p)=>{updateBubble(pending,"Large job queued. UUID: "+p.uuid+"\\nPolling status...");await poll(p.uuid,pending)},complete:async(p)=>updateBubble(pending,p.content||streamed||"Your file is ready.",'<div class="meta">UUID: '+esc(p.uuid)+' | Type: '+esc(p.type)+'</div><a class="download" href="'+encodeURI(p.url)+'" target="_blank" rel="noreferrer">Open file</a>'),error:async(p)=>{throw new Error(p.error||"Streaming failed.")}})}else{const res=await fetch("/api/generate",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({source:text,type:fileType,async:doAsync})});const j=await res.json().catch(()=>({ok:false,error:"Request failed."}));if(!res.ok||!j.ok)throw new Error(j.error||"Request failed.");if(j.queued){updateBubble(pending,"Large job queued. UUID: "+j.uuid+"\\nPolling status...");await poll(j.uuid,pending)}else updateBubble(pending,j.content||"Your file is ready.",'<div class="meta">UUID: '+esc(j.uuid)+' | Type: '+esc(j.type)+'</div><a class="download" href="'+encodeURI(j.url)+'" target="_blank" rel="noreferrer">Open file</a>')}}catch(err){updateBubble(pending,err instanceof Error?err.message:"Generation failed.")}finally{submit.disabled=false;submit.textContent="Generate"}});keyForm.addEventListener("submit",async(e)=>{e.preventDefault();const res=await fetch("/api/admin/keys",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({label:keyLabel.value})});if(!res.ok)await bad(res);const j=await res.json();newKeyBox.classList.remove("hidden");newKeyBox.textContent="Copy this API key now. It will not be shown again.\\n\\n"+j.rawKey;keyLabel.value="";await loadKeys()});keyList.addEventListener("click",async(e)=>{const t=e.target;if(!(t instanceof HTMLElement))return;const id=t.getAttribute("data-revoke");if(id)await revokeKey(id)});logoutButton.addEventListener("click",async()=>{await fetch("/auth/logout",{method:"POST"});location.href="/login"});loadKeys();</script></body></html>`;
}

export default {
  fetch: app.fetch,
  queue
};
