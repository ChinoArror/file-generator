import { Hono } from "hono";

const app = new Hono();
const AUTH_CENTER_URL = "https://accounts.aryuki.com";
const SESSION_COOKIE = "fg_session";
const STATUS = { queued: "queued", processing: "processing", ready: "ready", failed: "failed" };
const FILE_TYPES = new Set(["txt", "md", "html", "docx", "pdf"]);
const PDF_FONT_ASSET_PATH = "/fonts/ARIALUNI.TTF";
const MIME_TYPES = {
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf"
};
let pdfFontBytesPromise = null;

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
    const session = await getSessionUser(c.req, c.env);
    if (!session) {
      return jsonError("SSO login required.", 401);
    }
    if (!isAdminUser(session, c.env)) {
      return jsonError("Admin access required.", 403);
    }
    await next();
    return;
  }

  await next();
});

app.get("/login", async (c) => {
  if (await getSessionUser(c.req, c.env)) {
    return c.redirect("/");
  }

  c.header("Cache-Control", "no-store");
  return c.html(renderLoginPage(getBaseUrl(c.env, c.req.url), c.env.APP_ID || "file-generator"));
});

app.get("/sso-callback", async (c) => {
  if (await getSessionUser(c.req, c.env)) {
    return c.redirect("/");
  }

  c.header("Cache-Control", "no-store");
  return c.html(renderSsoCallbackPage());
});

app.post("/api/sso-callback", async (c) => {
  let token;
  try {
    const body = await c.req.json();
    token = typeof body?.token === "string" ? body.token.trim() : "";
  } catch (error) {
    return jsonError(`Invalid request body: ${error instanceof Error ? error.message : "Unable to parse JSON."}`, 400);
  }

  if (!token) {
    return jsonError("Missing token.", 400);
  }

  let payload;
  try {
    payload = decodeJwtPayload(token);
  } catch (error) {
    return jsonError(`Invalid JWT payload: ${error instanceof Error ? error.message : "Unable to decode token."}`, 400);
  }

  let verification;
  try {
    verification = await verifySsoToken(c.env, token);
  } catch (error) {
    return jsonError(`SSO verification failed: ${error instanceof Error ? error.message : "Unknown verification error."}`, 401);
  }

  const user = normalizeVerifiedUser(payload, verification, c.env);

  try {
    await ensureUsersTable(c.env.DB);
    await ensureGeneratedFilesUserColumns(c.env.DB);
    await ensureApiKeysColumns(c.env.DB);
    await upsertUser(c.env.DB, user, token);
  } catch (error) {
    return jsonError(`Database error: ${error instanceof Error ? error.message : "Unable to store user."}`, 500);
  }

  c.header("Set-Cookie", buildSessionCookie(await createSessionToken(user, c.env), c.env));
  return c.json({
    ok: true,
    token,
    appId: c.env.APP_ID || "file-generator",
    callbackUrl: buildCallbackUrl(c.env, c.req.url),
    user
  });
});

app.get("/signout", async (c) => {
  c.header("Set-Cookie", clearSessionCookie());
  c.header("Cache-Control", "no-store");
  return c.redirect(buildAuthCenterLogoutUrl(c.env, c.req.url));
});

app.post("/api/signout", async (c) => {
  c.header("Set-Cookie", clearSessionCookie());
  return c.json({ ok: true, redirectUrl: buildAuthCenterLogoutUrl(c.env, c.req.url) });
});

app.get("/healthz", (c) => c.json({ ok: true, service: "file-generator" }));

app.get("/api/me", async (c) => {
  const session = await getSessionUser(c.req, c.env);
  if (!session) {
    return jsonError("Not signed in.", 401);
  }

  return c.json({
    ok: true,
    appId: c.env.APP_ID || "file-generator",
    callbackUrl: buildCallbackUrl(c.env, c.req.url),
    user: session
  });
});

app.get("/", async (c) => {
  const session = await getSessionUser(c.req, c.env);
  if (!session) {
    return c.redirect("/login");
  }

  c.header("Cache-Control", "no-store");
  return c.html(renderDashboardPage(getBaseUrl(c.env, c.req.url), c.env.APP_ID || "file-generator", session));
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
  const session = await requireAdminSession(c);
  const body = await readJson(c, {});
  const label = typeof body?.label === "string" && body.label.trim() ? body.label.trim() : "Generated key";
  const rawKey = createApiKey();
  const createdAt = Date.now();
  const id = crypto.randomUUID();

  await c.env.DB.prepare(
    "INSERT INTO api_keys (id, label, key_prefix, key_hash, status, created_at, last_used_at, created_by_uuid) VALUES (?, ?, ?, ?, 'active', ?, NULL, ?)"
  )
    .bind(id, label, rawKey.slice(0, 14), await sha256Hex(rawKey), createdAt, session.uuid)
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
    const body = await readJson(c);
    const input = validateGenerateRequest(body);
    const actor = await requireGenerationActor(c, body);
    const uuid = crypto.randomUUID();
    const createdAt = Date.now();
    const requestMode = shouldUseAsyncMode(c.env, input.source, input.fileType, input.asyncRequested)
      ? "async"
      : "sync";

    await checkQuotaOrThrow(c.env, actor.uuid);

    await createJob(c.env, {
      uuid,
      userUuid: actor.uuid,
      source: input.source,
      fileType: input.fileType,
      status: requestMode === "async" ? STATUS.queued : STATUS.processing,
      requestMode,
      createdAt
    });

    if (requestMode === "async") {
      await c.env.FILE_GENERATION_QUEUE.send({
        uuid,
        userUuid: actor.uuid,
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
      userUuid: actor.uuid,
      source: input.source,
      fileType: input.fileType,
      createdAt,
      requestMode
    }, c.executionCtx.waitUntil.bind(c.executionCtx));

    return c.json({
      ok: true,
      uuid,
      userUuid: actor.uuid,
      type: input.fileType,
      status: STATUS.ready,
      queued: false,
      url: buildFileUrl(getBaseUrl(c.env, c.req.url), uuid, input.fileType),
      content: result.generatedText,
      totalTokens: result.totalTokens
    });
  } catch (error) {
    console.error("Generate request failed:", error);
    return jsonError(error instanceof Error ? error.message : "Generation failed.", 500);
  }
});

app.post("/api/generate/stream", async (c) => {
  try {
    assertGeminiConfigured(c.env);
    const body = await readJson(c);
    const input = validateGenerateRequest(body);
    const actor = await requireGenerationActor(c, body);
    const uuid = crypto.randomUUID();
    const createdAt = Date.now();
    const root = getBaseUrl(c.env, c.req.url);
    const queued = shouldUseAsyncMode(c.env, input.source, input.fileType, input.asyncRequested);

    await checkQuotaOrThrow(c.env, actor.uuid);

    await createJob(c.env, {
      uuid,
      userUuid: actor.uuid,
      source: input.source,
      fileType: input.fileType,
      status: queued ? STATUS.queued : STATUS.processing,
      requestMode: queued ? "async" : "stream",
      createdAt
    });

    if (queued) {
      await c.env.FILE_GENERATION_QUEUE.send({
        uuid,
        userUuid: actor.uuid,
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
              const result = await streamWithGemini(c.env, input.source, input.fileType, (delta) => {
                if (delta) {
                  send("chunk", { delta });
                }
              });
              const generatedText = result.generatedText;
              send("status", { ok: true, uuid, stage: "saving" });
              await saveGeneratedFile(c.env, {
                uuid,
                userUuid: actor.uuid,
                source: input.source,
                fileType: input.fileType,
                generatedText,
                totalTokens: result.totalTokens,
                createdAt,
                requestMode: "stream"
              });
              c.executionCtx.waitUntil(consumeQuota(c.env, actor.uuid, result.totalTokens));
              send("complete", {
                ok: true,
                uuid,
                userUuid: actor.uuid,
                type: input.fileType,
                status: STATUS.ready,
                url: buildFileUrl(root, uuid, input.fileType),
                content: generatedText,
                totalTokens: result.totalTokens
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
  const session = await getSessionUser(c.req, c.env);
  const apiKeyAllowed = session ? false : await hasValidApiKey(c.req, c.env, c.executionCtx);
  if (!session && !apiKeyAllowed) {
    return jsonError("Unauthorized. Use SSO session or x-api-key.", 401);
  }

  const row = await c.env.DB.prepare(
    "SELECT uuid, user_uuid, file_type, status, request_mode, generated_text, r2_key, error_message, total_tokens, created_at, updated_at FROM generated_files WHERE uuid = ?"
  )
    .bind(c.req.param("uuid"))
    .first();

  if (!row) {
    return jsonError("File record not found.", 404);
  }

  if (session && !session.is_admin && row.user_uuid && row.user_uuid !== session.uuid) {
    return jsonError("Forbidden.", 403);
  }

  const root = getBaseUrl(c.env, c.req.url);
  return c.json({
    ok: true,
    uuid: row.uuid,
    userUuid: row.user_uuid || null,
    type: row.file_type,
    status: row.status,
    mode: row.request_mode,
    content: row.generated_text || null,
    error: row.error_message || null,
    totalTokens: row.total_tokens || 0,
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

app.notFound((c) => {
  if (c.env.ASSETS && typeof c.env.ASSETS.fetch === "function") {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text("Not found.", 404);
});
app.onError((error, c) => {
  console.error("Unhandled application error:", error);
  return c.json({ ok: false, error: "Internal Server Error" }, 500);
});

async function queue(batch, env, ctx) {
  for (const message of batch.messages) {
    try {
      await processJob(env, message.body, ctx?.waitUntil ? ctx.waitUntil.bind(ctx) : null);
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

async function processJob(env, payload, waitUntilFn = null) {
  await env.DB.prepare("UPDATE generated_files SET status = ?, error_message = NULL, updated_at = ? WHERE uuid = ?")
    .bind(STATUS.processing, Date.now(), payload.uuid)
    .run();

  await checkQuotaOrThrow(env, payload.userUuid);
  const result = await generateWithGemini(env, payload.source, payload.fileType);
  await saveGeneratedFile(env, { ...payload, generatedText: result.generatedText, totalTokens: result.totalTokens });

  if (waitUntilFn) {
    waitUntilFn(consumeQuota(env, payload.userUuid, result.totalTokens));
  } else {
    await consumeQuota(env, payload.userUuid, result.totalTokens);
  }

  return result;
}

async function createJob(env, job) {
  await env.DB.prepare(
    "INSERT INTO generated_files (uuid, user_uuid, prompt_source, file_type, status, request_mode, generated_text, r2_key, error_message, total_tokens, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)"
  )
    .bind(job.uuid, job.userUuid, job.source, job.fileType, job.status, job.requestMode, job.createdAt, job.createdAt)
    .run();
}

async function saveGeneratedFile(env, job) {
  const file = await buildFileArtifact(env, job.fileType, job.generatedText);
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
      "UPDATE generated_files SET status = ?, request_mode = ?, generated_text = ?, r2_key = ?, total_tokens = ?, error_message = NULL, updated_at = ? WHERE uuid = ?"
    )
      .bind(STATUS.ready, job.requestMode, buildPreview(job.generatedText), r2Key, job.totalTokens || 0, Date.now(), job.uuid)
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

  const data = await response.json();
  const text = extractGeminiText(data);
  if (!text) {
    throw new Error("Gemini returned an empty response.");
  }

  return {
    generatedText: sanitizeGeneratedText(text, fileType),
    totalTokens: extractGeminiTokenCount(data)
  };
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
    await onDelta(fallback.generatedText);
    return fallback;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let snapshot = "";
  let fullText = "";
  let totalTokens = 0;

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
      totalTokens = totalTokens || extractGeminiTokenCount(parsed);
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

  if (!fullText) {
    return generateWithGemini(env, source, fileType);
  }

  return {
    generatedText: sanitizeGeneratedText(fullText, fileType),
    totalTokens
  };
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

function extractGeminiTokenCount(data) {
  return Number(data?.usageMetadata?.totalTokenCount || 0);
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

async function buildFileArtifact(env, fileType, text) {
  if (fileType === "txt" || fileType === "md" || fileType === "html") {
    return { body: new TextEncoder().encode(text), contentType: MIME_TYPES[fileType] };
  }

  if (fileType === "docx") {
    return { body: await buildDocxBuffer(text), contentType: MIME_TYPES.docx };
  }

  if (fileType === "pdf") {
    return { body: await buildPdfBuffer(env, text), contentType: MIME_TYPES.pdf };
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

async function buildPdfBuffer(env, text) {
  const [{ PDFDocument, rgb }, { default: fontkit }] = await Promise.all([
    import("pdf-lib"),
    import("@pdf-lib/fontkit")
  ]);
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const fontBytes = await loadPdfFontBytes(env);
  const normal = await pdf.embedFont(fontBytes, { subset: true });
  const bold = normal;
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
  const words = tokenizePdfText(text);
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = `${current}${word}`;
    if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
      current = candidate;
    } else {
      if (current.trim()) lines.push(current.trimEnd());
      current = word;
    }
  }

  if (current.trim()) lines.push(current.trimEnd());
  return lines.length ? lines : [text];
}

function tokenizePdfText(text) {
  const tokens = [];
  for (const segment of text.match(/\s+|[^\s]+/g) || []) {
    if (/^\s+$/.test(segment)) {
      tokens.push(segment);
      continue;
    }

    if (/[\u3040-\u30ff\u3400-\u9fff]/u.test(segment)) {
      tokens.push(...Array.from(segment));
      continue;
    }

    tokens.push(segment);
  }
  return tokens.length ? tokens : Array.from(text);
}

async function loadPdfFontBytes(env) {
  if (!env.ASSETS || typeof env.ASSETS.fetch !== "function") {
    throw new Error("ASSETS binding is required for PDF font loading.");
  }

  if (!pdfFontBytesPromise) {
    pdfFontBytesPromise = (async () => {
      const response = await env.ASSETS.fetch(new Request(`https://assets.local${PDF_FONT_ASSET_PATH}`));
      if (!response.ok) {
        throw new Error(`Unable to load PDF font asset (${response.status}).`);
      }
      return new Uint8Array(await response.arrayBuffer());
    })().catch((error) => {
      pdfFontBytesPromise = null;
      throw error;
    });
  }

  return pdfFontBytesPromise;
}

async function getSessionUser(req, env) {
  const token = readCookie(readHeader(req, "cookie"), SESSION_COOKIE);
  if (!token) return null;

  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  if ((await signValue(payload, env)) !== signature) return null;

  try {
    const data = JSON.parse(decodeBase64Url(payload));
    if (typeof data?.exp !== "number" || data.exp <= Date.now()) {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

async function createSessionToken(user, env) {
  const ttlHours = Number(env.SESSION_TTL_HOURS || 24);
  const payload = encodeBase64Url(
    JSON.stringify({
      uuid: user.uuid,
      user_id: user.user_id,
      name: user.name,
      username: user.username,
      timestamp: user.timestamp,
      token_issued_at: user.token_issued_at,
      token_expires_at: user.token_expires_at,
      is_admin: !!user.is_admin,
      exp: Date.now() + ttlHours * 60 * 60 * 1000
    })
  );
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

  const row = await env.DB.prepare("SELECT id, created_by_uuid FROM api_keys WHERE key_hash = ? AND status = 'active' LIMIT 1")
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

async function requireAdminSession(c) {
  const session = await getSessionUser(c.req, c.env);
  if (!session) {
    throw new Error("SSO login required.");
  }
  if (!isAdminUser(session, c.env)) {
    throw new Error("Admin access required.");
  }
  return session;
}

function isAdminUser(user, env) {
  return Boolean(user?.is_admin) || String(user?.username || "") === String(env.ADMIN_USERNAME || "admin");
}

async function requireGenerationActor(c, body) {
  const session = await getSessionUser(c.req, c.env);
  if (session) {
    return {
      uuid: session.uuid,
      name: session.name,
      username: session.username,
      is_admin: !!session.is_admin,
      via: "session"
    };
  }

  const apiKey = await hasValidApiKey(c.req, c.env, c.executionCtx);
  if (!apiKey) {
    throw new Error("Unauthorized. Use SSO session or x-api-key.");
  }

  const userUuid = String(body?.user_uuid || body?.userUuid || c.req.header("x-user-uuid") || "").trim();
  if (!userUuid) {
    throw new Error("user_uuid is required when calling with x-api-key.");
  }

  return {
    uuid: userUuid,
    name: "API caller",
    username: "api-key",
    is_admin: false,
    via: "api-key"
  };
}

function buildCallbackUrl(env, requestUrl) {
  return `${getBaseUrl(env, requestUrl)}/sso-callback`;
}

function buildAuthCenterLogoutUrl(env, requestUrl) {
  return `${AUTH_CENTER_URL}/logout?redirect=${encodeURIComponent(`${getBaseUrl(env, requestUrl)}/login`)}`;
}

function decodeJwtPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length < 2) {
    throw new Error("Token is not a valid JWT.");
  }

  const payload = JSON.parse(decodeBase64Url(parts[1]));
  return payload;
}

async function verifySsoToken(env, token) {
  const response = await fetch(`${AUTH_CENTER_URL}/api/verify?app_id=${encodeURIComponent(env.APP_ID || "file-generator")}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`
    },
    signal: AbortSignal.timeout(6000)
  });

  if (!response.ok) {
    let detail = "";
    try {
      const data = await response.json();
      detail = data?.error || data?.message || "";
    } catch {
      detail = await response.text();
    }
    throw new Error(detail || `HTTP ${response.status}`);
  }

  return response.json();
}

function normalizeVerifiedUser(payload, verification, env) {
  const verifiedUser = verification?.user || verification || {};
  const timestampSeconds = Number(payload?.iat || payload?.timestamp || Math.floor(Date.now() / 1000));
  const expiresSeconds = Number(payload?.exp || 0);
  const username = verifiedUser.username || payload?.username || "";

  return {
    uuid: verifiedUser.uuid || payload?.uuid || "",
    user_id: Number(verifiedUser.user_id || payload?.user_id || 0),
    name: verifiedUser.name || payload?.name || username || "Unknown User",
    username,
    timestamp: timestampSeconds,
    token_issued_at: timestampSeconds ? timestampSeconds * 1000 : Date.now(),
    token_expires_at: expiresSeconds ? expiresSeconds * 1000 : null,
    is_admin: Boolean(verifiedUser.is_admin || payload?.is_admin || username === String(env.ADMIN_USERNAME || "admin"))
  };
}

async function ensureUsersTable(db) {
  await db.prepare(
    "CREATE TABLE IF NOT EXISTS users (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT," +
      "uuid TEXT NOT NULL UNIQUE," +
      "user_id INTEGER," +
      "name TEXT," +
      "username TEXT," +
      "token TEXT," +
      "timestamp INTEGER," +
      "token_issued_at INTEGER," +
      "token_expires_at INTEGER," +
      "is_admin INTEGER NOT NULL DEFAULT 0," +
      "first_seen INTEGER NOT NULL," +
      "last_seen INTEGER NOT NULL" +
    ")"
  ).run();
}

async function ensureGeneratedFilesUserColumns(db) {
  const columns = await db.prepare("PRAGMA table_info(generated_files)").all();
  const names = new Set((columns.results || []).map((column) => column.name));

  if (!names.has("user_uuid")) {
    await db.prepare("ALTER TABLE generated_files ADD COLUMN user_uuid TEXT").run();
  }
  if (!names.has("total_tokens")) {
    await db.prepare("ALTER TABLE generated_files ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0").run();
  }
}

async function ensureApiKeysColumns(db) {
  const columns = await db.prepare("PRAGMA table_info(api_keys)").all();
  const names = new Set((columns.results || []).map((column) => column.name));

  if (!names.has("created_by_uuid")) {
    await db.prepare("ALTER TABLE api_keys ADD COLUMN created_by_uuid TEXT").run();
  }
}

async function upsertUser(db, user, token) {
  const now = Date.now();
  await db.prepare(
    "INSERT INTO users (uuid, user_id, name, username, token, timestamp, token_issued_at, token_expires_at, is_admin, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(uuid) DO UPDATE SET user_id = excluded.user_id, name = excluded.name, username = excluded.username, token = excluded.token, timestamp = excluded.timestamp, token_issued_at = excluded.token_issued_at, token_expires_at = excluded.token_expires_at, is_admin = excluded.is_admin, last_seen = excluded.last_seen"
  )
    .bind(
      user.uuid,
      user.user_id,
      user.name,
      user.username,
      token,
      user.timestamp,
      user.token_issued_at,
      user.token_expires_at,
      user.is_admin ? 1 : 0,
      now,
      now
    )
    .run();
}

async function checkQuotaOrThrow(env, uuid) {
  if (!uuid) {
    throw new Error("Missing user uuid for quota check.");
  }
  if (!env.SSO_SECRET) {
    throw new Error("Missing SSO_SECRET for quota enforcement.");
  }

  const response = await fetch(
    `${AUTH_CENTER_URL}/api/quota/check?uuid=${encodeURIComponent(uuid)}&app_id=${encodeURIComponent(env.APP_ID || "file-generator")}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${env.SSO_SECRET}`
      },
      signal: AbortSignal.timeout(6000)
    }
  );

  if (response.status === 429) {
    throw new Error("Quota exceeded. Please try again later.");
  }

  if (response.status === 403) {
    let detail = "";
    try {
      const data = await response.json();
      detail = data?.error || data?.message || "";
    } catch {
      detail = await response.text();
    }
    throw new Error(detail || "This user is not authorized for the current app quota.");
  }

  if (!response.ok) {
    throw new Error(`Quota check failed with HTTP ${response.status}.`);
  }

  return response.json();
}

async function consumeQuota(env, uuid, tokens) {
  if (!uuid || !tokens) {
    return;
  }
  if (!env.SSO_SECRET) {
    console.warn("Skipping quota consume because SSO_SECRET is missing.");
    return;
  }

  const response = await fetch(`${AUTH_CENTER_URL}/api/quota/consume`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.SSO_SECRET}`
    },
    body: JSON.stringify({
      uuid,
      app_id: env.APP_ID || "file-generator",
      tokens
    }),
    signal: AbortSignal.timeout(6000)
  });

  if (!response.ok) {
    const detail = await response.text();
    console.error("Quota consume failed:", detail || response.status);
  }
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
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key, X-User-UUID",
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

// Legacy inline pages replaced below.

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function serializeForScript(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

function renderSsoCallbackPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SSO Callback</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at top left,rgba(94,126,255,.22),transparent 28%),linear-gradient(135deg,#fff,#efe9ff);font-family:"Avenir Next","Segoe UI",sans-serif;color:#2b2554}
    .card{width:min(440px,92vw);padding:28px;border-radius:28px;background:rgba(255,255,255,.88);border:1px solid rgba(95,73,166,.12);box-shadow:0 24px 80px rgba(67,57,124,.12)}
    h1{margin:0 0 8px;font-family:Georgia,serif;font-size:30px}
    .muted{color:#6b648e;line-height:1.7}
    .error{margin-top:12px;color:#9a3058;white-space:pre-wrap}
  </style>
</head>
<body>
  <main class="card">
    <h1>Signing you in...</h1>
    <p class="muted" id="status">Verifying your Auth Center token and preparing this subapp.</p>
    <div class="error" id="error"></div>
  </main>
  <script>
    const statusNode = document.getElementById("status");
    const errorNode = document.getElementById("error");
    (async () => {
      const params = new URLSearchParams(location.search);
      const token = params.get("token");
      if (!token) {
        statusNode.textContent = "Missing token.";
        errorNode.textContent = "The callback URL did not contain a token.";
        return;
      }
      try {
        const response = await fetch("/api/sso-callback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token })
        });
        const result = await response.json().catch(() => ({ ok: false, error: "Callback failed." }));
        if (!response.ok || !result.ok) {
          throw new Error(result.error || "Callback failed.");
        }
        localStorage.setItem("fg_auth", JSON.stringify({
          token: result.token,
          uuid: result.user.uuid,
          name: result.user.name,
          username: result.user.username,
          user_id: result.user.user_id,
          timestamp: result.user.timestamp,
          is_admin: !!result.user.is_admin,
          appId: result.appId,
          callbackUrl: result.callbackUrl
        }));
        location.href = "/";
      } catch (error) {
        statusNode.textContent = "Sign-in failed.";
        errorNode.textContent = error instanceof Error ? error.message : "Unable to complete SSO callback.";
      }
    })();
  </script>
</body>
</html>`;
}

function renderLoginPage(root, appId) {
  const callbackUrl = `${root}/sso-callback`;
  const loginUrl = `${AUTH_CENTER_URL}/?client_id=${encodeURIComponent(appId)}&redirect=${encodeURIComponent(callbackUrl)}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Auth Center Login</title>
  <style>
    :root{--blue:#3d72ff;--violet:#6d4cff;--brown:#8f6547;--ink:#1f2340;--line:rgba(70,78,136,.14)}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(circle at top left,rgba(61,114,255,.22),transparent 22%),radial-gradient(circle at 85% 18%,rgba(109,76,255,.18),transparent 24%),radial-gradient(circle at bottom right,rgba(143,101,71,.18),transparent 26%),linear-gradient(135deg,#ffffff 0%,#eef4ff 45%,#f9f2ff 100%);font-family:"Avenir Next","Segoe UI",sans-serif;color:var(--ink);overflow:hidden}
    .shell{position:relative;width:min(760px,100%);padding:18px}
    .halo,.halo-two{position:absolute;border-radius:999px;filter:blur(12px);pointer-events:none}
    .halo{inset:auto auto 6% -2%;width:190px;height:190px;background:rgba(61,114,255,.14)}
    .halo-two{inset:0 -3% auto auto;width:240px;height:240px;background:rgba(143,101,71,.10)}
    .card{position:relative;padding:54px 42px;border-radius:36px;background:linear-gradient(180deg,rgba(255,255,255,.9),rgba(255,255,255,.82));border:1px solid var(--line);box-shadow:0 30px 100px rgba(41,57,120,.12),inset 0 1px 0 rgba(255,255,255,.9);backdrop-filter:blur(18px);transition:transform .28s ease,box-shadow .28s ease,border-color .28s ease}
    .card:hover{transform:translateY(-6px);box-shadow:0 42px 120px rgba(41,57,120,.18),inset 0 1px 0 rgba(255,255,255,.95);border-color:rgba(61,114,255,.24)}
    .crest{display:inline-flex;align-items:center;gap:10px;padding:10px 16px;border-radius:999px;background:rgba(255,255,255,.75);border:1px solid rgba(61,114,255,.12);color:var(--brown);font-size:12px;letter-spacing:.18em;text-transform:uppercase}
    .crest::before{content:"";width:10px;height:10px;border-radius:999px;background:linear-gradient(135deg,var(--blue),var(--violet));box-shadow:0 0 0 6px rgba(61,114,255,.08)}
    h1{margin:24px 0 14px;font-family:Georgia,serif;font-size:clamp(42px,8vw,72px);line-height:.96;letter-spacing:-.04em}
    .lead{max-width:560px;margin:0 0 30px;color:#5f678f;font-size:18px;line-height:1.7}
    .button{display:inline-flex;align-items:center;justify-content:center;gap:12px;width:100%;padding:18px 24px;border:none;border-radius:999px;background:linear-gradient(135deg,var(--blue),var(--violet) 62%,#8b6aff);color:#fff;font:inherit;font-size:16px;font-weight:800;letter-spacing:.01em;cursor:pointer;transition:transform .18s ease,box-shadow .18s ease,filter .18s ease,background-position .18s ease;box-shadow:0 18px 42px rgba(79,95,210,.28);text-decoration:none}
    .button:hover{transform:translateY(-3px) scale(1.012);filter:saturate(1.08);box-shadow:0 26px 52px rgba(79,95,210,.34)}
    .button::after{content:"→";font-size:18px;line-height:1}
    .frame{position:absolute;inset:14px;border-radius:28px;border:1px solid rgba(255,255,255,.5);pointer-events:none}
    @media (max-width:720px){.shell{padding:8px}.card{padding:38px 24px;border-radius:28px}h1{font-size:clamp(34px,11vw,56px)}.lead{font-size:16px}}
  </style>
</head>
<body>
  <main class="shell">
    <div class="halo"></div>
    <div class="halo-two"></div>
    <section class="card">
      <div class="frame"></div>
      <div class="crest">Aryuki Secure Access</div>
      <h1>Unified login for your AI workspace.</h1>
      <p class="lead">Authenticate with Aryuki Auth Center to enter this document generation subapp with centralized identity, permissions, and usage control.</p>
      <a class="button" href="${escapeHtml(loginUrl)}">Login With Aryuki Auth Center</a>
    </section>
  </main>
  <script>localStorage.removeItem("fg_auth");</script>
</body>
</html>`;
}

function renderDashboardPage(root, appId, session) {
  const callbackUrl = `${root}/sso-callback`;
  const safeSession = serializeForScript(session);
  const escName = escapeHtml(session.name);
  const escUsername = escapeHtml(session.username);
  const escUuid = escapeHtml(session.uuid);
  const escUserId = escapeHtml(session.user_id || "");
  const escAdmin = session.is_admin ? "Yes" : "No";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>AI File Generator</title>
  <style>
    :root{--blue:#4b78ff;--purple:#6a49d9;--brown:#8b5f44;--line:rgba(82,88,142,.12);--text:#1f2340;--muted:#6d7294;--card:rgba(255,255,255,.9)}
    *{box-sizing:border-box}
    body{margin:0;padding:20px;background:radial-gradient(circle at top left,rgba(75,120,255,.18),transparent 24%),radial-gradient(circle at bottom right,rgba(139,95,68,.14),transparent 28%),linear-gradient(135deg,#fff,#f4efff 50%,#fffaf7);font-family:"Avenir Next","Segoe UI",sans-serif;color:var(--text)}
    .layout{width:min(1240px,100%);margin:0 auto;display:grid;gap:18px}
    .panel{background:var(--card);border:1px solid var(--line);border-radius:28px;padding:22px;box-shadow:0 28px 80px rgba(53,64,129,.10);transition:transform .22s ease,box-shadow .22s ease}
    .panel:hover{transform:translateY(-3px);box-shadow:0 34px 90px rgba(53,64,129,.14)}
    .hero{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;flex-wrap:wrap}
    .eyebrow{font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:var(--brown)}
    h1,h2{font-family:Georgia,serif}
    h1{margin:10px 0 8px;font-size:clamp(34px,5vw,50px);line-height:1.02}
    h2{margin:0 0 14px;font-size:28px}
    .muted,.meta{color:var(--muted);line-height:1.7}
    .grid{display:grid;grid-template-columns:1.4fr .95fr;gap:18px}
    .stack{display:grid;gap:18px}
    .info-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-top:16px}
    .stat{padding:14px 16px;border-radius:18px;background:linear-gradient(180deg,#fff,#f7f4ff);border:1px solid var(--line)}
    .stat strong{display:block;font-size:13px;color:var(--brown);margin-bottom:6px}
    .chat-shell{position:relative;margin-bottom:14px}
    .chat{min-height:460px;max-height:660px;overflow:auto;display:flex;flex-direction:column;gap:14px;padding:0 4px 0 0;scroll-behavior:smooth}
    .bubble{max-width:94%;padding:14px 16px;border:1px solid var(--line);border-radius:22px;background:#eef3ff;line-height:1.7;transition:transform .18s ease,box-shadow .18s ease}
    .bubble:hover{transform:translateY(-2px);box-shadow:0 10px 28px rgba(75,120,255,.12)}
    .bubble.user{align-self:flex-end;background:#f5ece5}
    .bubble strong{display:block;margin-bottom:6px;color:var(--purple);font-size:13px}
    .markdown h1,.markdown h2,.markdown h3{margin:.35em 0 .5em}
    .markdown p{margin:.55em 0}
    .markdown ul{margin:.5em 0;padding-left:1.2em}
    .markdown pre,.markdown code,code{background:rgba(40,50,100,.06);border-radius:10px}
    .markdown code,code{padding:2px 6px}
    .markdown pre{padding:12px;overflow:auto}
    textarea,input,select,button{font:inherit}
    textarea{width:100%;min-height:180px;padding:16px;border-radius:20px;border:1px solid var(--line);background:#fff;transition:border-color .18s ease,box-shadow .18s ease}
    textarea:hover,input:hover,select:hover{border-color:rgba(75,120,255,.36)}
    textarea:focus,input:focus,select:focus{outline:none;border-color:rgba(75,120,255,.55);box-shadow:0 0 0 4px rgba(75,120,255,.10)}
    input,select{width:100%;padding:12px 14px;border-radius:14px;border:1px solid var(--line);background:#fff}
    label{display:inline-flex;gap:8px;align-items:center;color:var(--muted)}
    .choice{position:relative;display:inline-flex;align-items:center;gap:10px;padding:11px 14px;border-radius:16px;border:1px solid var(--line);background:linear-gradient(180deg,#fff,#f8f6ff);cursor:pointer;transition:border-color .18s ease,transform .18s ease,box-shadow .18s ease}
    .choice:hover{transform:translateY(-1px);border-color:rgba(75,120,255,.3);box-shadow:0 8px 24px rgba(75,120,255,.08)}
    .choice input{width:18px;height:18px;margin:0;accent-color:var(--purple)}
    .choice span{font-size:14px;color:var(--muted)}
    .row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
    .grow{flex:1 1 220px}
    .primary,.ghost,.download{padding:12px 16px;border-radius:999px;cursor:pointer;transition:transform .16s ease,box-shadow .16s ease}
    .primary:hover,.ghost:hover,.download:hover{transform:translateY(-2px)}
    .primary{border:none;background:linear-gradient(135deg,var(--blue),var(--purple));color:#fff;font-weight:700;box-shadow:0 14px 28px rgba(90,77,210,.24)}
    .ghost{border:1px solid var(--line);background:#fff}
    .download{display:inline-flex;margin-top:10px;background:#1f2e6a;color:#fff;text-decoration:none}
    .key{padding:14px;border-radius:18px;border:1px solid var(--line);background:linear-gradient(180deg,#fff,#faf7ff)}
    .flash{padding:12px 14px;border-radius:16px;background:rgba(75,120,255,.08);border:1px solid rgba(75,120,255,.15);white-space:pre-wrap}
    .scroll-jump{position:absolute;right:18px;bottom:18px;width:48px;height:48px;border:none;border-radius:999px;background:linear-gradient(135deg,var(--blue),var(--purple));color:#fff;box-shadow:0 16px 30px rgba(90,77,210,.26);font-size:24px;font-weight:700;z-index:4}
    .scroll-jump:hover{transform:translateY(-2px)}
    .hidden{display:none}
    @media(max-width:960px){.grid{grid-template-columns:1fr}}
  </style>
</head>
<body>
  <main class="layout">
    <section class="panel hero">
      <div>
        <div class="eyebrow">Auth-Centered SubApp</div>
        <h1>Generate documents with SSO and quota control.</h1>
        <p class="muted">Every Gemini generation is tied to an Auth Center <code>uuid</code>, checked against quota before execution, and reported back after completion.</p>
      </div>
      <button class="ghost" id="logout-button" type="button">Sign out everywhere</button>
    </section>
    <section class="grid">
      <section class="panel">
        <div class="chat-shell">
          <div class="chat" id="chat">
            <div class="bubble">
              <strong>AI Agent</strong>
              <div class="markdown"><p>Ask for a document and I will generate it through Gemini with Auth Center quota enforcement.</p></div>
            </div>
          </div>
          <button class="scroll-jump hidden" id="scroll-jump" type="button" aria-label="Scroll to latest">↓</button>
        </div>
        <form id="generator-form">
          <textarea id="source" placeholder="Describe the document you want, or paste notes, outlines, or requirements."></textarea>
          <div class="row">
            <select id="type" class="grow">
              <option value="md">Markdown (.md)</option>
              <option value="txt">Text (.txt)</option>
              <option value="html">HTML (.html)</option>
              <option value="docx">Word (.docx)</option>
              <option value="pdf">PDF (.pdf)</option>
            </select>
            <label class="choice"><input id="stream" type="checkbox" checked><span>Stream response</span></label>
            <label class="choice"><input id="force-async" type="checkbox"><span>Async queue</span></label>
            <button class="primary" id="submit-button" type="submit">Generate</button>
          </div>
        </form>
      </section>
      <aside class="stack">
        <section class="panel">
          <h2>Profile</h2>
          <div class="info-grid">
            <div class="stat"><strong>name</strong><div>${escName}</div></div>
            <div class="stat"><strong>user_id</strong><div>${escUserId}</div></div>
            <div class="stat"><strong>uuid</strong><div><code>${escUuid}</code></div></div>
            <div class="stat"><strong>admin</strong><div>${escAdmin}</div></div>
          </div>
        </section>
        <section class="panel">
          <h2>API Keys</h2>
          <p class="meta">Only admin users can create or revoke API keys for other apps.</p>
          <form id="key-form" class="row">
            <input id="key-label" class="grow" type="text" placeholder="Label, e.g. Docs Portal">
            <button class="primary" type="submit">Create key</button>
          </form>
          <div id="new-key-box" class="flash hidden"></div>
          <div id="key-list" class="stack"></div>
        </section>
      </aside>
    </section>
  </main>
  <script>
    const currentUser = ${safeSession};
    const chat = document.getElementById("chat");
    const form = document.getElementById("generator-form");
    const source = document.getElementById("source");
    const type = document.getElementById("type");
    const stream = document.getElementById("stream");
    const forceAsync = document.getElementById("force-async");
    const submit = document.getElementById("submit-button");
    const keyForm = document.getElementById("key-form");
    const keyLabel = document.getElementById("key-label");
    const keyList = document.getElementById("key-list");
    const newKeyBox = document.getElementById("new-key-box");
    const logoutButton = document.getElementById("logout-button");
    const scrollJump = document.getElementById("scroll-jump");

    function esc(value) {
      return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
    }

    function inlineMarkdown(value) {
      return value
        .replace(/\\*\\*(.+?)\\*\\*/g, "<strong>$1</strong>")
        .replace(/\x60([^\x60]+)\x60/g, "<code>$1</code>");
    }

    function markdownToHtml(text) {
      const safe = esc(text);
      return safe.split(/\\n{2,}/).map((block) => {
        if (/^###\\s+/.test(block)) return "<h3>" + inlineMarkdown(block.replace(/^###\\s+/, "")) + "</h3>";
        if (/^##\\s+/.test(block)) return "<h2>" + inlineMarkdown(block.replace(/^##\\s+/, "")) + "</h2>";
        if (/^#\\s+/.test(block)) return "<h1>" + inlineMarkdown(block.replace(/^#\\s+/, "")) + "</h1>";
        if (/^(?:-\\s+.+\\n?)+$/.test(block)) {
          return "<ul>" + block.split(/\\n/).filter(Boolean).map((line) => "<li>" + inlineMarkdown(line.replace(/^-\\s+/, "")) + "</li>").join("") + "</ul>";
        }
        return "<p>" + inlineMarkdown(block).replace(/\\n/g, "<br>") + "</p>";
      }).join("");
    }

    function isNearBottom() {
      return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 88;
    }

    function syncScrollJump() {
      if (isNearBottom()) {
        scrollJump.classList.add("hidden");
      }
    }

    function updateChatViewport(force = false) {
      if (force || isNearBottom()) {
        requestAnimationFrame(() => {
          chat.scrollTop = chat.scrollHeight;
          scrollJump.classList.add("hidden");
        });
        return;
      }

      scrollJump.classList.remove("hidden");
    }

    function addBubble(role, title, content, useMarkdown = false, forceScroll = false) {
      const shouldStick = forceScroll || isNearBottom();
      const node = document.createElement("div");
      node.className = "bubble" + (role === "user" ? " user" : "");
      const body = useMarkdown ? markdownToHtml(content) : "<p>" + esc(content) + "</p>";
      node.innerHTML = "<strong>" + esc(title) + "</strong><div class=\\"markdown\\">" + body + "</div>";
      chat.appendChild(node);
      updateChatViewport(shouldStick);
      return node;
    }

    function setBubble(node, content, extra = "", useMarkdown = false, forceScroll = false) {
      const shouldStick = forceScroll || isNearBottom();
      const body = useMarkdown ? markdownToHtml(content) : "<p>" + esc(content) + "</p>";
      node.innerHTML = "<strong>AI Agent</strong><div class=\\"markdown\\">" + body + "</div>" + extra;
      updateChatViewport(shouldStick);
    }

    async function failFrom(response) {
      const data = await response.json().catch(() => ({ error: "Request failed." }));
      throw new Error(data.error || "Request failed.");
    }

    function renderKeyList(items) {
      if (!items.length) {
        keyList.innerHTML = '<div class="key">No API keys yet.</div>';
        return;
      }

      keyList.innerHTML = items.map((item) => {
        const revoke = item.status === "active"
          ? '<button class="ghost" data-revoke="' + esc(item.id) + '" style="margin-top:10px">Revoke</button>'
          : "";

        return '<div class="key">' +
          '<div><strong>' + esc(item.label) + '</strong></div>' +
          '<div class="meta">Prefix: <code>' + esc(item.key_prefix) + '</code></div>' +
          '<div class="meta">Status: ' + esc(item.status) + '</div>' +
          '<div class="meta">Created: ' + new Date(item.created_at).toLocaleString() + '</div>' +
          '<div class="meta">Last used: ' + (item.last_used_at ? new Date(item.last_used_at).toLocaleString() : "Never") + '</div>' +
          revoke +
          '</div>';
      }).join("");
    }

    async function loadKeys() {
      if (!currentUser.is_admin) {
        keyForm.classList.add("hidden");
        keyList.innerHTML = '<div class="key">Admin session required for API key management.</div>';
        return;
      }

      const response = await fetch("/api/admin/keys");
      if (!response.ok) {
        keyList.innerHTML = '<div class="key">Unable to load keys.</div>';
        return;
      }

      const data = await response.json();
      renderKeyList(data.keys || []);
    }

    async function revokeKey(id) {
      const response = await fetch("/api/admin/keys/" + encodeURIComponent(id) + "/revoke", { method: "POST" });
      if (!response.ok) {
        await failFrom(response);
      }
      await loadKeys();
    }

    async function pollJob(jobUuid, node) {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const response = await fetch("/api/status/" + encodeURIComponent(jobUuid));
        if (!response.ok) {
          continue;
        }

        const data = await response.json();
        if (data.status === "ready") {
          setBubble(
            node,
            data.content || "Your file is ready.",
            '<div class="meta">Job UUID: ' + esc(data.uuid) + ' | User UUID: ' + esc(data.userUuid || "") + ' | Tokens: ' + esc(data.totalTokens || 0) + '</div><a class="download" href="' + encodeURI(data.url) + '" target="_blank" rel="noreferrer">Open file</a>',
            true
          );
          return;
        }

        if (data.status === "failed") {
          setBubble(node, data.error || "Async job failed.");
          return;
        }

        setBubble(node, "Job queued. Current status: " + data.status);
      }

      setBubble(node, "Polling timed out. Check the status endpoint later.");
    }

    async function readSse(response, handlers) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;

        buffer += decoder.decode(chunk.value, { stream: true });
        let match;
        while ((match = buffer.match(/\\r?\\n\\r?\\n/))) {
          const raw = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const lines = raw.split(/\\r?\\n/);
          let eventName = "message";
          const data = [];

          for (const line of lines) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }

          if (!data.length) continue;
          const payload = JSON.parse(data.join("\\n"));
          if (handlers[eventName]) {
            await handlers[eventName](payload);
          }
        }
      }
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = source.value.trim();
      const fileType = type.value;
      const useStream = stream.checked && !forceAsync.checked;
      const useAsync = forceAsync.checked;

      if (!text) {
        addBubble("assistant", "AI Agent", "Please enter source content first.", false, true);
        return;
      }

      addBubble("user", "You", text, true, true);
      source.value = "";
      const pending = addBubble("assistant", "AI Agent", "Preparing Gemini request and checking quota...", false, true);
      submit.disabled = true;
      submit.textContent = "Working...";

      try {
        if (useStream) {
          const response = await fetch("/api/generate/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source: text, type: fileType, async: useAsync })
          });

          if (!response.ok) {
            await failFrom(response);
          }

          let streamed = "";
          await readSse(response, {
            meta: async () => setBubble(pending, "Quota approved. Starting stream for user " + currentUser.uuid),
            chunk: async (payload) => {
              streamed += payload.delta || "";
              setBubble(pending, streamed, "", true);
            },
            status: async () => setBubble(pending, streamed + "\\n\\nSaving generated file...", "", true),
            queued: async (payload) => {
              setBubble(pending, "Large job queued.\\nJob UUID: " + payload.uuid);
              await pollJob(payload.uuid, pending);
            },
            complete: async (payload) => {
              setBubble(
                pending,
                payload.content || streamed || "Your file is ready.",
                '<div class="meta">Job UUID: ' + esc(payload.uuid) + ' | User UUID: ' + esc(payload.userUuid || currentUser.uuid) + ' | Tokens: ' + esc(payload.totalTokens || 0) + '</div><a class="download" href="' + encodeURI(payload.url) + '" target="_blank" rel="noreferrer">Open file</a>',
                true
              );
            },
            error: async (payload) => {
              throw new Error(payload.error || "Streaming failed.");
            }
          });
        } else {
          const response = await fetch("/api/generate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ source: text, type: fileType, async: useAsync })
          });
          const data = await response.json().catch(() => ({ ok: false, error: "Request failed." }));

          if (!response.ok || !data.ok) {
            throw new Error(data.error || "Request failed.");
          }

          if (data.queued) {
            setBubble(pending, "Large job queued.\\nJob UUID: " + data.uuid);
            await pollJob(data.uuid, pending);
          } else {
            setBubble(
              pending,
              data.content || "Your file is ready.",
              '<div class="meta">Job UUID: ' + esc(data.uuid) + ' | User UUID: ' + esc(data.userUuid || currentUser.uuid) + ' | Tokens: ' + esc(data.totalTokens || 0) + '</div><a class="download" href="' + encodeURI(data.url) + '" target="_blank" rel="noreferrer">Open file</a>',
              true
            );
          }
        }
      } catch (error) {
        setBubble(pending, error instanceof Error ? error.message : "Generation failed.");
      } finally {
        submit.disabled = false;
        submit.textContent = "Generate";
      }
    });

    keyForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!currentUser.is_admin) return;

      const response = await fetch("/api/admin/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: keyLabel.value })
      });

      if (!response.ok) {
        await failFrom(response);
      }

      const data = await response.json();
      newKeyBox.classList.remove("hidden");
      newKeyBox.textContent = "Copy this API key now. It will not be shown again.\\n\\n" + data.rawKey;
      keyLabel.value = "";
      await loadKeys();
    });

    keyList.addEventListener("click", async (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const id = target.getAttribute("data-revoke");
      if (id) {
        await revokeKey(id);
      }
    });

    logoutButton.addEventListener("click", async () => {
      localStorage.removeItem("fg_auth");
      try {
        const response = await fetch("/api/signout", { method: "POST" });
        const data = await response.json().catch(() => ({}));
        location.href = data.redirectUrl || "/signout";
      } catch {
        location.href = "/signout";
      }
    });

    loadKeys().catch(() => {
      keyList.innerHTML = '<div class="key">Unable to initialize API key management.</div>';
    });

    chat.addEventListener("scroll", syncScrollJump);
    scrollJump.addEventListener("click", () => {
      chat.scrollTo({ top: chat.scrollHeight, behavior: "smooth" });
      scrollJump.classList.add("hidden");
    });
  </script>
</body>
</html>`;
}

export default {
  fetch: app.fetch,
  queue
};
