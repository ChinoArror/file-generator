import { Hono } from "hono";

const app = new Hono();
const AUTH_CENTER_URL = "https://accounts.aryuki.com";
const SESSION_COOKIE = "fg_session";
const STATUS = { queued: "queued", processing: "processing", ready: "ready", failed: "failed" };
const FILE_TYPES = new Set(["txt", "md", "html", "docx", "pdf"]);
const PDF_FONT_ASSET_PATH = "/fonts/NotoSansSC-VF.ttf";
const PAGE_SIZES = {
  none: { label: "None", pdf: null, docx: null },
  a4: { label: "A4", pdf: { width: 595.28, height: 841.89 }, docx: { width: 11906, height: 16838 } },
  letter: { label: "Letter", pdf: { width: 612, height: 792 }, docx: { width: 12240, height: 15840 } },
  legal: { label: "Legal", pdf: { width: 612, height: 1008 }, docx: { width: 12240, height: 20160 } }
};
const PAGE_BASED_FILE_TYPES = new Set(["pdf", "docx"]);
const MIME_TYPES = {
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf"
};
let pdfFontBytesPromise = null;
const emojiImageCache = new Map();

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

  c.header("Set-Cookie", buildSessionCookie(await createSessionToken(user, c.env), c.env, user));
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

  await ensureGeneratedFilesUserColumns(c.env.DB);
  c.header("Cache-Control", "no-store");
  return c.html(renderDashboardPage(getBaseUrl(c.env, c.req.url), c.env.APP_ID || "file-generator", session));
});

app.get("/history", async (c) => {
  const session = await getSessionUser(c.req, c.env);
  if (!session) {
    return c.redirect("/login");
  }

  await ensureGeneratedFilesUserColumns(c.env.DB);
  const root = getBaseUrl(c.env, c.req.url);
  const query = session.is_admin
    ? "SELECT uuid, user_uuid, prompt_source, file_type, file_name, summary_text, status, request_mode, request_options, generated_text, r2_key, total_tokens, created_at, updated_at FROM generated_files ORDER BY created_at DESC LIMIT 120"
    : "SELECT uuid, user_uuid, prompt_source, file_type, file_name, summary_text, status, request_mode, request_options, generated_text, r2_key, total_tokens, created_at, updated_at FROM generated_files WHERE user_uuid = ? ORDER BY created_at DESC LIMIT 120";
  const statement = c.env.DB.prepare(query);
  const result = session.is_admin ? await statement.all() : await statement.bind(session.uuid).all();

  c.header("Cache-Control", "no-store");
  return c.html(renderHistoryPage(root, session, result.results || []));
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
  await c.env.DB.prepare("DELETE FROM api_keys WHERE id = ?")
    .bind(c.req.param("id"))
    .run();

  return c.json({ ok: true });
});

app.post("/api/admin/keys/:id/rotate", async (c) => {
  const session = await requireAdminSession(c);
  const existing = await c.env.DB.prepare("SELECT id, label FROM api_keys WHERE id = ? LIMIT 1")
    .bind(c.req.param("id"))
    .first();

  if (!existing) {
    return jsonError("API key not found.", 404);
  }

  const rawKey = createApiKey();
  const rotatedAt = Date.now();

  await c.env.DB.prepare(
    "UPDATE api_keys SET key_prefix = ?, key_hash = ?, status = 'active', created_at = ?, last_used_at = NULL, created_by_uuid = ? WHERE id = ?"
  )
    .bind(rawKey.slice(0, 14), await sha256Hex(rawKey), rotatedAt, session.uuid, existing.id)
    .run();

  return c.json({
    ok: true,
    rawKey,
    key: {
      id: existing.id,
      label: existing.label,
      status: "active",
      createdAt: rotatedAt
    }
  });
});

app.post("/api/generate", async (c) => {
  try {
    await ensureGeneratedFilesUserColumns(c.env.DB);
    const body = await readJson(c);
    const input = validateGenerateRequest(body);
    if (!input.withoutAgent) {
      assertGeminiConfigured(c.env);
    }
    const actor = await requireGenerationActor(c, body);
    const uuid = crypto.randomUUID();
    const createdAt = Date.now();
    const requestMode = shouldUseAsyncMode(c.env, input.source, input.fileType, input.asyncRequested)
      ? "async"
      : "sync";

    if (!input.withoutAgent) {
      await checkQuotaOrThrow(c.env, actor.uuid);
    }

    await createJob(c.env, {
      uuid,
      userUuid: actor.uuid,
      source: input.source,
      fileType: input.fileType,
      options: input.options,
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
        options: input.options,
        createdAt,
        requestMode
      });

      return c.json(
        {
          ok: true,
          uuid,
          type: input.fileType,
          fileName: `${uuid}.${input.fileType}`,
          summary: clampSummaryText(input.source),
          status: STATUS.queued,
          queued: true,
          options: { ...input.options, async: true },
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
      options: input.options,
      createdAt,
      requestMode
    }, c.executionCtx.waitUntil.bind(c.executionCtx));

    return c.json({
      ok: true,
      uuid,
      userUuid: actor.uuid,
      type: input.fileType,
      fileName: `${uuid}.${input.fileType}`,
      summary: result.summaryText || clampSummaryText(input.source),
      status: STATUS.ready,
      queued: false,
      url: buildFileUrl(getBaseUrl(c.env, c.req.url), uuid, input.fileType),
      downloadUrl: buildDownloadUrl(getBaseUrl(c.env, c.req.url), uuid, input.fileType),
      options: { ...input.options, async: false },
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
    await ensureGeneratedFilesUserColumns(c.env.DB);
    const body = await readJson(c);
    const input = validateGenerateRequest(body);
    if (!input.withoutAgent) {
      assertGeminiConfigured(c.env);
    }
    const actor = await requireGenerationActor(c, body);
    const uuid = crypto.randomUUID();
    const createdAt = Date.now();
    const root = getBaseUrl(c.env, c.req.url);
    const queued = shouldUseAsyncMode(c.env, input.source, input.fileType, input.asyncRequested);

    if (!input.withoutAgent) {
      await checkQuotaOrThrow(c.env, actor.uuid);
    }

    await createJob(c.env, {
      uuid,
      userUuid: actor.uuid,
      source: input.source,
      fileType: input.fileType,
      options: input.options,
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
        options: input.options,
        createdAt,
        requestMode: "async"
      });

      return new Response(
        toSse("queued", {
          ok: true,
          uuid,
          type: input.fileType,
          fileName: `${uuid}.${input.fileType}`,
          summary: clampSummaryText(input.source),
          status: STATUS.queued,
          options: { ...input.options, async: true },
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
              const result = await generateContentWithStreaming(c.env, input, (delta) => {
                if (delta) {
                  send("chunk", { delta });
                }
              });
              const generatedText = result.generatedText;
              send("status", { ok: true, uuid, stage: "saving" });
              const summaryText = await saveGeneratedFile(c.env, {
                uuid,
                userUuid: actor.uuid,
                source: input.source,
                fileType: input.fileType,
                options: input.options,
                generatedText,
                totalTokens: result.totalTokens,
                createdAt,
                requestMode: "stream"
              });
              if (!input.withoutAgent && result.totalTokens) {
                c.executionCtx.waitUntil(consumeQuota(c.env, actor.uuid, result.totalTokens));
              }
              send("complete", {
                ok: true,
                uuid,
                userUuid: actor.uuid,
                type: input.fileType,
                fileName: `${uuid}.${input.fileType}`,
                summary: summaryText || clampSummaryText(input.source),
                status: STATUS.ready,
                url: buildFileUrl(root, uuid, input.fileType),
                downloadUrl: buildDownloadUrl(root, uuid, input.fileType),
                options: { ...input.options, async: false },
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
  await ensureGeneratedFilesUserColumns(c.env.DB);
  const session = await getSessionUser(c.req, c.env);
  const apiKeyAllowed = session ? false : await hasValidApiKey(c.req, c.env, c.executionCtx);
  if (!session && !apiKeyAllowed) {
    return jsonError("Unauthorized. Use SSO session or x-api-key.", 401);
  }

  const row = await c.env.DB.prepare(
    "SELECT uuid, user_uuid, file_type, file_name, summary_text, status, request_mode, request_options, generated_text, r2_key, error_message, total_tokens, created_at, updated_at FROM generated_files WHERE uuid = ?"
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
    fileName: row.file_name || `${row.uuid}.${row.file_type}`,
    summary: row.summary_text || null,
    status: row.status,
    mode: row.request_mode,
    options: parseStoredOptions(row.request_options),
    content: row.generated_text || null,
    error: row.error_message || null,
    totalTokens: row.total_tokens || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    url: row.status === STATUS.ready && row.r2_key ? buildFileUrl(root, row.uuid, row.file_type) : null,
    downloadUrl: row.status === STATUS.ready && row.r2_key ? buildDownloadUrl(root, row.uuid, row.file_type) : null
  });
});

app.get("/files/:name", async (c) => {
  await ensureGeneratedFilesUserColumns(c.env.DB);
  const uuid = String(c.req.param("name")).split(".")[0];
  const row = await c.env.DB.prepare(
    "SELECT uuid, file_type, file_name, generated_text, r2_key, status FROM generated_files WHERE uuid = ?"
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
  headers.set(
    "Content-Disposition",
    buildContentDisposition(row.file_type, row.file_name || `${row.uuid}.${row.file_type}`, c.req.query("download") === "1")
  );

  return new Response(object.body, { headers });
});

app.get("/preview/:name", async (c) => {
  await ensureGeneratedFilesUserColumns(c.env.DB);
  const uuid = String(c.req.param("name")).split(".")[0];
  const row = await c.env.DB.prepare(
    "SELECT uuid, file_type, file_name, generated_text, r2_key, status FROM generated_files WHERE uuid = ?"
  )
    .bind(uuid)
    .first();

  if (!row || row.status !== STATUS.ready) {
    return c.text("Preview not available.", 404);
  }

  if (row.file_type === "docx") {
    return c.html(renderGeneratedPreviewPage(row.file_name || `${row.uuid}.${row.file_type}`, row.generated_text || "Preview unavailable.", row.file_type));
  }

  const object = row.r2_key ? await c.env.FILES_BUCKET.get(row.r2_key) : null;
  if (!object) {
    return c.text("Stored file is missing.", 404);
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("Cache-Control", "public, max-age=3600");
  headers.set("Content-Type", headers.get("Content-Type") || MIME_TYPES[row.file_type] || "application/octet-stream");
  headers.set("Content-Disposition", buildContentDisposition(row.file_type, row.file_name || `${row.uuid}.${row.file_type}`, false));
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

  if (!payload.options?.withoutAgent) {
    await checkQuotaOrThrow(env, payload.userUuid);
  }
  const result = await generateContent(env, payload);
  const summaryText = await saveGeneratedFile(env, { ...payload, generatedText: result.generatedText, totalTokens: result.totalTokens });

  if (!payload.options?.withoutAgent && result.totalTokens && waitUntilFn) {
    waitUntilFn(consumeQuota(env, payload.userUuid, result.totalTokens));
  } else if (!payload.options?.withoutAgent && result.totalTokens) {
    await consumeQuota(env, payload.userUuid, result.totalTokens);
  }

  return { ...result, summaryText };
}

async function createJob(env, job) {
  await env.DB.prepare(
    "INSERT INTO generated_files (uuid, user_uuid, prompt_source, file_type, file_name, summary_text, status, request_mode, request_options, generated_text, r2_key, error_message, total_tokens, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, 0, ?, ?)"
  )
    .bind(
      job.uuid,
      job.userUuid,
      job.source,
      job.fileType,
      `${job.uuid}.${job.fileType}`,
      job.status,
      job.requestMode,
      JSON.stringify({ ...(job.options || {}), async: job.requestMode === "async" }),
      job.createdAt,
      job.createdAt
    )
    .run();
}

async function saveGeneratedFile(env, job) {
  const file = await buildFileArtifact(env, job.fileType, job.generatedText, job.options || {});
  const r2Key = buildR2Key(job.uuid, job.fileType, job.createdAt);
  const summaryText = await buildHistorySummary(env, job.source, job.generatedText);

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
      "UPDATE generated_files SET status = ?, file_name = ?, summary_text = ?, request_mode = ?, request_options = ?, generated_text = ?, r2_key = ?, total_tokens = ?, error_message = NULL, updated_at = ? WHERE uuid = ?"
    )
      .bind(
        STATUS.ready,
        `${job.uuid}.${job.fileType}`,
        summaryText,
        job.requestMode,
        JSON.stringify({ ...(job.options || {}), async: job.requestMode === "async" }),
        buildPreview(job.generatedText),
        r2Key,
        job.totalTokens || 0,
        Date.now(),
        job.uuid
      )
      .run();
    return summaryText;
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
  const withoutAgent = body?.withoutAgent === true;
  const keepMarkdown = body?.keepMarkdown === true;

  if (!source) {
    throw new Error("`source` is required.");
  }

  if (!FILE_TYPES.has(fileType)) {
    throw new Error("Unsupported `type`. Use txt, md, html, docx, or pdf.");
  }

  const pageBased = PAGE_BASED_FILE_TYPES.has(fileType);
  const rawPageSize = typeof body?.pageSize === "string" ? body.pageSize.toLowerCase().trim() : "";
  const pageSize = pageBased ? (PAGE_SIZES[rawPageSize] ? rawPageSize : "a4") : "none";
  const pageCount = Number(body?.pageCount ?? (pageBased ? 1 : 0));

  if (!Number.isInteger(pageCount) || pageCount < 0) {
    throw new Error("`pageCount` must be a non-negative integer.");
  }

  if (pageBased && pageCount < 1) {
    throw new Error("Paged formats require `pageCount` of at least 1.");
  }

  if (!pageBased && (pageSize !== "none" || pageCount !== 0)) {
    throw new Error("Non-paged formats must use pageSize `none` and pageCount `0`.");
  }

  return {
    source,
    fileType,
    withoutAgent,
    keepMarkdown,
    options: {
      withoutAgent,
      keepMarkdown,
      pageSize,
      pageCount
    },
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

async function generateContent(env, input) {
  if (input.options?.withoutAgent) {
    return {
      generatedText: sanitizeGeneratedText(input.source, input.fileType),
      totalTokens: 0
    };
  }

  return generateWithGemini(env, input.source, input.fileType, input.options);
}

async function generateContentWithStreaming(env, input, onDelta) {
  if (input.options?.withoutAgent) {
    return {
      generatedText: sanitizeGeneratedText(input.source, input.fileType),
      totalTokens: 0
    };
  }

  return streamWithGemini(env, input.source, input.fileType, input.options, onDelta);
}

async function generateWithGemini(env, source, fileType, options = {}) {
  const model = env.GEMINI_MODEL || "gemini-3.1-pro-preview";
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": env.GEMINI_API_KEY
    },
    body: JSON.stringify(buildGeminiRequestBody(buildGeminiPrompt(source, fileType, options)))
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

async function streamWithGemini(env, source, fileType, options = {}, onDelta) {
  const model = env.GEMINI_MODEL || "gemini-3.1-pro-preview";
  const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": env.GEMINI_API_KEY
    },
    body: JSON.stringify(buildGeminiRequestBody(buildGeminiPrompt(source, fileType, options)))
  });

  if (!response.ok || !response.body) {
    const fallback = await generateWithGemini(env, source, fileType, options);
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
    return generateWithGemini(env, source, fileType, options);
  }

  return {
    generatedText: sanitizeGeneratedText(fullText, fileType),
    totalTokens
  };
}

async function buildHistorySummary(env, source, generatedText) {
  const fallback = fallbackHistorySummary(source, generatedText);
  if (!env.GEMINI_API_KEY) {
    return fallback;
  }

  try {
    const model = env.MODEL_FLASH || "gemini-3-flash-preview";
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY
      },
      body: JSON.stringify(buildGeminiRequestBody([
        "Summarize the file request in 12 Chinese characters or fewer.",
        "Return only the short summary with no punctuation if possible.",
        "Focus on the document topic, not the file type.",
        "",
        "Prompt:",
        source,
        "",
        "Generated preview:",
        buildPreview(generatedText || "")
      ].join("\n")))
    });

    if (!response.ok) {
      return fallback;
    }

    const data = await response.json();
    const text = extractGeminiText(data).replace(/\s+/g, " ").trim();
    return clampSummaryText(text || fallback);
  } catch {
    return fallback;
  }
}

function fallbackHistorySummary(source, generatedText) {
  const basis = String(source || generatedText || "")
    .replace(/[#>*`~_\-\n\r]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!basis) {
    return "未命名文件";
  }
  return clampSummaryText(basis);
}

function clampSummaryText(value) {
  return Array.from(String(value || "").trim()).slice(0, 12).join("") || "未命名文件";
}

function buildGeminiPrompt(source, fileType, options = {}) {
  return [
    "You are a professional document generation assistant.",
    `Target file type: ${fileType}.`,
    buildFormatInstruction(fileType),
    buildMarkdownInstruction(options.keepMarkdown),
    buildPaginationInstruction(fileType, options),
    "Rewrite, organize, expand where helpful, and produce polished output.",
    "Return only the document content. No markdown fences or commentary.",
    "",
    "Source material:",
    source
  ].filter(Boolean).join("\n");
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

function buildMarkdownInstruction(keepMarkdown) {
  if (!keepMarkdown) {
    return "";
  }

  return [
    "Preserve the semantic hierarchy from the source Markdown exactly where possible.",
    "Keep heading levels, lists, emphasis, and paragraph structure coherent.",
    "Do not invent extra Markdown syntax beyond what is needed for structure."
  ].join(" ");
}

function buildPaginationInstruction(fileType, options) {
  if (!PAGE_BASED_FILE_TYPES.has(fileType)) {
    return "";
  }

  return `Target page size: ${options.pageSize}. The rendered document must fit exactly ${options.pageCount} page(s). Keep content density appropriate for that final page count.`;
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

async function buildFileArtifact(env, fileType, text, options = {}) {
  if (fileType === "txt" || fileType === "md" || fileType === "html") {
    const rendered = renderTextArtifact(text, fileType, options);
    return { body: new TextEncoder().encode(rendered), contentType: MIME_TYPES[fileType] };
  }

  if (fileType === "docx") {
    return { body: await buildDocxBuffer(text, options), contentType: MIME_TYPES.docx };
  }

  if (fileType === "pdf") {
    return { body: await buildPdfBuffer(env, text, options), contentType: MIME_TYPES.pdf };
  }

  throw new Error(`Unsupported file type: ${fileType}`);
}

function tokenizePdfText(text) {
  const tokens = [];
  for (const segment of text.match(/\s+|[^\s]+/g) || []) {
    if (/^\s+$/.test(segment)) {
      tokens.push(segment);
      continue;
    }

    if (/[\u3040-\u30ff\u3400-\u9fff]/u.test(segment) || containsEmoji(segment)) {
      tokens.push(...splitDisplayUnits(segment));
      continue;
    }

    tokens.push(segment);
  }
  return tokens.length ? tokens : Array.from(text);
}

function splitDisplayUnits(text) {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return Array.from(segmenter.segment(text), (item) => item.segment);
  }
  return Array.from(text);
}

function containsEmoji(text) {
  return /\p{Extended_Pictographic}/u.test(text);
}

function isEmojiUnit(value) {
  return /\p{Extended_Pictographic}/u.test(value);
}

function splitEmojiAwareSegments(text) {
  const segments = [];

  for (const unit of splitDisplayUnits(text)) {
    const isEmoji = isEmojiUnit(unit);
    const previous = segments[segments.length - 1];

    if (previous && previous.isEmoji === isEmoji) {
      previous.text += unit;
      continue;
    }

    segments.push({ text: unit, isEmoji });
  }

  return segments;
}

async function loadEmojiImage(pdf, emoji) {
  const assetUrl = getTwemojiAssetUrl(emoji);
  if (!assetUrl) {
    return null;
  }

  if (!emojiImageCache.has(assetUrl)) {
    emojiImageCache.set(assetUrl, (async () => {
      const response = await fetch(assetUrl);
      if (!response.ok) {
        throw new Error(`Unable to load emoji asset (${response.status})`);
      }
      return new Uint8Array(await response.arrayBuffer());
    })().catch((error) => {
      emojiImageCache.delete(assetUrl);
      throw error;
    }));
  }

  try {
    const bytes = await emojiImageCache.get(assetUrl);
    return pdf.embedPng(bytes);
  } catch {
    return null;
  }
}

function getTwemojiAssetUrl(emoji) {
  const codepoints = [];
  for (const symbol of Array.from(emoji)) {
    const codepoint = symbol.codePointAt(0);
    if (!codepoint) {
      continue;
    }
    codepoints.push(codepoint.toString(16).toLowerCase());
  }

  if (!codepoints.length) {
    return null;
  }

  return `https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/${codepoints.join("-")}.png`;
}

function renderTextArtifact(text, fileType, options = {}) {
  if (fileType === "html") {
    if (options.keepMarkdown) {
      return renderHtmlFromBlocks(parseMarkdownBlocks(text), { title: "Generated HTML" });
    }

    if (options.withoutAgent && !looksLikeHtml(text)) {
      return renderHtmlFromPlainText(text);
    }

    return sanitizeGeneratedText(text, "html");
  }

  if (options.keepMarkdown) {
    return renderPlainTextFromBlocks(parseMarkdownBlocks(text));
  }

  return text;
}

async function buildDocxBuffer(text, options = {}) {
  const { Document, Packer, Paragraph, PageBreak, TextRun } = await import("docx");
  const blocks = buildRenderBlocks(text, options);
  const pageSpec = getPageSpec(options.pageSize);

  if (!PAGE_BASED_FILE_TYPES.has("docx") || options.pageCount < 1 || pageSpec.key === "none") {
    const fallbackChildren = buildDocxParagraphsFromBlocks(blocks, 1, Paragraph, PageBreak, TextRun);
    const fallbackDocument = new Document({
      sections: [{
        properties: {
          page: {
            margin: {
              top: 1080,
              right: 1440,
              bottom: 1080,
              left: 1440
            }
          }
        },
        children: fallbackChildren
      }]
    });
    const fallbackBlob = await Packer.toBlob(fallbackDocument);
    return fallbackBlob.arrayBuffer();
  }

  const pagination = buildPaginatedLayout(blocks, pageSpec, options.pageCount);
  const children = buildDocxParagraphsFromPages(pagination.pages, pagination.scale, Paragraph, PageBreak, TextRun);
  const document = new Document({
    sections: [{
      properties: {
        page: {
          size: {
            width: pageSpec.docx.width,
            height: pageSpec.docx.height
          },
          margin: {
            top: 1080,
            right: 1440,
            bottom: 1080,
            left: 1440
          }
        }
      },
      children
    }]
  });
  const blob = await Packer.toBlob(document);
  return blob.arrayBuffer();
}

async function buildPdfBuffer(env, text, options = {}) {
  const [{ PDFDocument, rgb }, { default: fontkit }] = await Promise.all([
    import("pdf-lib"),
    import("@pdf-lib/fontkit")
  ]);
  const blocks = buildRenderBlocks(text, options);
  const pageSpec = getPageSpec(options.pageSize);
  const pagination = buildPaginatedLayout(blocks, pageSpec, options.pageCount || 1);

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const fontBytes = await loadPdfFontBytes(env);
  const normal = await pdf.embedFont(fontBytes, { subset: true });
  const bold = normal;

  for (const pageLines of pagination.pages) {
    const page = pdf.addPage([pageSpec.pdf.width, pageSpec.pdf.height]);
    let y = pageSpec.pdf.height - pageSpec.margin;
    const contentWidth = getCenteredContentWidth(pageSpec);
    const x = Math.max(pageSpec.margin, (pageSpec.pdf.width - contentWidth) / 2);

    for (const line of pageLines) {
      if (line.kind === "spacer") {
        y -= line.height;
        continue;
      }

      let cursorX = x;
      for (const segment of splitEmojiAwareSegments(line.text)) {
        if (!segment.text) {
          continue;
        }
        if (segment.isEmoji) {
          const image = await loadEmojiImage(pdf, segment.text);
          if (image) {
            const size = line.fontSize * 1.12;
            page.drawImage(image, {
              x: cursorX,
              y: y - line.fontSize * 0.08,
              width: size,
              height: size
            });
          } else {
            page.drawText(segment.text, {
              x: cursorX,
              y,
              size: line.fontSize,
              font: line.bold ? bold : normal,
              color: rgb(0.05, 0.05, 0.08)
            });
          }
        } else {
          page.drawText(segment.text, {
            x: cursorX,
            y,
            size: line.fontSize,
            font: line.bold ? bold : normal,
            color: rgb(0.05, 0.05, 0.08)
          });
        }
        cursorX += measurePlainTextWidth(segment.text, line.fontSize, getBlockMetrics(line.type, 1).charWidthFactor);
      }
      y -= line.height;
    }
  }

  while (pdf.getPageCount() < (options.pageCount || 1)) {
    pdf.addPage([pageSpec.pdf.width, pageSpec.pdf.height]);
  }

  return pdf.save();
}

function parseMarkdownBlocks(text) {
  const blocks = [];
  const lines = String(text || "").split(/\r?\n/);
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ type: "paragraph", text: paragraph.join(" ").trim() });
      paragraph = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (!trimmed) {
      flushParagraph();
      blocks.push({ type: "blank" });
      continue;
    }

    const heading = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      blocks.push({ type: `h${heading[1].length}`, text: heading[2].trim() });
      continue;
    }

    const list = trimmed.match(/^[-*+]\s+(.*)$/);
    if (list) {
      flushParagraph();
      blocks.push({ type: "list", text: list[1].trim() });
      continue;
    }

    paragraph.push(trimmed);
  }

  flushParagraph();
  return blocks.filter((block, index, items) => !(block.type === "blank" && items[index - 1]?.type === "blank"));
}

function parsePlainBlocks(text) {
  return String(text || "").split(/\r?\n/).map((line) => {
    if (!line.trim()) {
      return { type: "blank" };
    }
    return { type: "paragraph", text: line };
  });
}

function parseInlineMarkdownLegacy(text) {
  const runs = [];
  let cursor = 0;
  let buffer = "";

  const flushBuffer = () => {
    if (!buffer) {
      return;
    }
    runs.push({ text: buffer, bold: false, italic: false });
    buffer = "";
  };

  while (cursor < text.length) {
    if (text.startsWith("**", cursor)) {
      const end = text.indexOf("**", cursor + 2);
      if (end > cursor + 2) {
        flushBuffer();
        runs.push({ text: text.slice(cursor + 2, end), bold: true, italic: false });
        cursor = end + 2;
        continue;
      }
    }

    if (text[cursor] === "*") {
      const end = text.indexOf("*", cursor + 1);
      if (end > cursor + 1) {
        flushBuffer();
        runs.push({ text: text.slice(cursor + 1, end), bold: false, italic: true });
        cursor = end + 1;
        continue;
      }
    }

    buffer += text[cursor];
    cursor += 1;
  }

  flushBuffer();
  return runs.length ? runs : [{ text, bold: false, italic: false }];
}

function renderRunsToPlainTextLegacy(runs) {
  return runs.map((run) => run.text).join("");
}

function renderRunsToHtmlLegacy(runs) {
  return runs.map((run) => {
    const safe = escapeHtml(run.text);
    if (run.bold) return `<strong>${safe}</strong>`;
    if (run.italic) return `<em>${safe}</em>`;
    return safe;
  }).join("");
}

function buildRenderBlocks(text, options = {}) {
  const blocks = options.keepMarkdown ? parseMarkdownBlocks(text) : parsePlainBlocks(text);
  return blocks.map((block) => {
    if (!block.text) {
      return block;
    }

    return {
      ...block,
      runs: options.keepMarkdown
        ? parseInlineMarkdown(block.text)
        : [{ text: block.text, bold: false, italic: false }]
    };
  });
}

function renderPlainTextFromBlocksLegacy(blocks) {
  return blocks.map((block) => {
    if (block.type === "blank") return "";
    if (block.type === "h1" || block.type === "h2" || block.type === "h3") return block.text;
    if (block.type === "list") return `• ${block.text}`;
    return block.text;
  }).join("\n").trim();
}

function renderHtmlFromBlocksLegacy(blocks, { title }) {
  const body = blocks.map((block) => {
    if (block.type === "blank") return "";
    if (block.type === "h1") return `<h1>${escapeHtml(block.text)}</h1>`;
    if (block.type === "h2") return `<h2>${escapeHtml(block.text)}</h2>`;
    if (block.type === "h3") return `<h3>${escapeHtml(block.text)}</h3>`;
    if (block.type === "list") return `<li>${escapeHtml(block.text)}</li>`;
    return `<p>${escapeHtml(block.text)}</p>`;
  }).join("\n");

  const listWrapped = body.replace(/(?:<li>.*?<\/li>\n?)+/gs, (match) => `<ul>\n${match}\n</ul>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0;background:#f7f8fc;color:#1f2340;font-family:Georgia,"Times New Roman",serif}main{max-width:860px;margin:56px auto;padding:48px 40px;background:#fff;border-radius:28px;box-shadow:0 24px 70px rgba(31,35,64,.08);text-align:center}h1,h2,h3{margin:0 0 .8em;line-height:1.2}p{margin:.85em 0;line-height:1.85}ul{display:inline-block;margin:1em auto;padding-left:1.2em;text-align:left}li{line-height:1.8}</style></head><body><main>${listWrapped}</main></body></html>`;
}

function renderHtmlFromPlainText(text) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Generated HTML</title><style>body{margin:0;background:#f7f8fc;color:#1f2340;font-family:"Segoe UI","Microsoft YaHei UI","PingFang SC","Noto Sans SC",sans-serif,"Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji"}main{max-width:820px;margin:56px auto;padding:48px 40px;background:#fff;border-radius:28px;box-shadow:0 24px 70px rgba(31,35,64,.08)}pre{margin:0;white-space:pre-wrap;word-break:break-word;font:inherit;line-height:1.85;text-align:left}</style></head><body><main><pre>${escapeHtml(text)}</pre></main></body></html>`;
}

function looksLikeHtml(text) {
  return /^\s*<!doctype html/i.test(text) || /^\s*<html[\s>]/i.test(text) || /^\s*<[a-z][^>]*>/i.test(text);
}

function getPageSpec(pageSize) {
  const key = PAGE_SIZES[pageSize] ? pageSize : "a4";
  const entry = PAGE_SIZES[key];
  return {
    key,
    ...entry,
    margin: 72
  };
}

function buildPaginatedLayout(blocks, pageSpec, targetPages) {
  if (!pageSpec.pdf || !targetPages) {
    const fallbackWidth = pageSpec.pdf ? getCenteredContentWidth(pageSpec) : 460;
    return { pages: [buildLinesForScale(blocks, 1, fallbackWidth, true)], scale: 1 };
  }

  const availableWidth = getCenteredContentWidth(pageSpec);
  const availableHeight = pageSpec.pdf.height - pageSpec.margin * 2;
  let low = 0.42;
  let high = 1.18;
  let best = null;

  for (let index = 0; index < 16; index += 1) {
    const scale = (low + high) / 2;
    const pages = paginateLines(buildLinesForScale(blocks, scale, availableWidth), availableHeight);
    if (pages.length > targetPages) {
      high = scale;
    } else {
      best = { pages, scale };
      low = scale;
    }
  }

  if (!best) {
    throw new Error(`Unable to fit the content into exactly ${targetPages} page(s). Reduce content or increase page count.`);
  }

  while (best.pages.length < targetPages) {
    best.pages.push([]);
  }
  return best;
}

function getCenteredContentWidth(pageSpec) {
  if (!pageSpec?.pdf) {
    return 460;
  }

  return Math.min(pageSpec.pdf.width - pageSpec.margin * 2, 380);
}

function buildLinesForScaleLegacy(blocks, scale, maxWidth, preserveBlank = false) {
  const lines = [];
  for (const block of blocks) {
    if (block.type === "blank") {
      if (preserveBlank || lines.length) {
        lines.push({ kind: "spacer", height: Math.max(8, 10 * scale) });
      }
      continue;
    }

    const metrics = getBlockMetrics(block.type, scale);
    const wrapped = wrapPlainText(block.text, maxWidth, metrics.fontSize, metrics.charWidthFactor);
    for (const line of wrapped) {
      lines.push({
        kind: "text",
        text: line,
        fontSize: metrics.fontSize,
        bold: metrics.bold,
        type: block.type,
        height: metrics.lineHeight
      });
    }
    lines.push({ kind: "spacer", height: metrics.after });
  }

  while (lines.length && lines[lines.length - 1].kind === "spacer") {
    lines.pop();
  }
  return lines;
}

function getBlockMetrics(type, scale) {
  const presets = {
    h1: { fontSize: 24, lineHeight: 30, after: 12, bold: true, charWidthFactor: 0.66 },
    h2: { fontSize: 20, lineHeight: 26, after: 10, bold: true, charWidthFactor: 0.64 },
    h3: { fontSize: 16, lineHeight: 22, after: 8, bold: true, charWidthFactor: 0.62 },
    list: { fontSize: 12, lineHeight: 17, after: 5, bold: false, charWidthFactor: 0.58 },
    paragraph: { fontSize: 12, lineHeight: 17, after: 6, bold: false, charWidthFactor: 0.58 }
  };
  const preset = presets[type] || presets.paragraph;
  return {
    fontSize: Math.max(8, preset.fontSize * scale),
    lineHeight: Math.max(10, preset.lineHeight * scale),
    after: Math.max(4, preset.after * scale),
    bold: preset.bold,
    charWidthFactor: preset.charWidthFactor
  };
}

function wrapPlainText(text, maxWidth, fontSize, charWidthFactor) {
  const tokens = tokenizePdfText(text);
  const lines = [];
  let current = "";

  for (const token of tokens) {
    const candidate = `${current}${token}`;
    if (measurePlainTextWidth(candidate, fontSize, charWidthFactor) <= maxWidth || !current) {
      current = candidate;
      continue;
    }

    if (current.trim()) {
      lines.push(current.trimEnd());
      current = token.trimStart();
    } else {
      lines.push(token.trim());
      current = "";
    }
  }

  if (current.trim()) {
    lines.push(current.trimEnd());
  }

  return lines.length ? lines : [text];
}

function measurePlainTextWidth(text, fontSize, charWidthFactor) {
  return splitDisplayUnits(text).reduce((total, character) => {
    if (/^\s+$/.test(character)) return total + fontSize * 0.28;
    if (isEmojiUnit(character)) return total + fontSize * 1.05;
    if (/[\u3040-\u30ff\u3400-\u9fff]/u.test(character)) return total + fontSize * 0.94;
    return total + fontSize * charWidthFactor;
  }, 0);
}

function paginateLines(lines, availableHeight) {
  const pages = [[]];
  let height = 0;

  for (const line of lines) {
    if (height + line.height > availableHeight && pages[pages.length - 1].length) {
      pages.push([]);
      height = 0;
    }
    pages[pages.length - 1].push(line);
    height += line.height;
  }

  return pages.filter((page, index) => page.length || index === 0);
}

function buildDocxParagraphsFromBlocksLegacy(blocks, scale, Paragraph, PageBreak, TextRun) {
  const paragraphs = [];

  for (const block of blocks) {
    if (block.type === "blank") {
      paragraphs.push(new Paragraph({ spacing: { after: Math.round(Math.max(8, 10 * scale) * 12) } }));
      continue;
    }

    const metrics = getBlockMetrics(block.type, scale);
    const runs = (block.runs || [{ text: block.text || "", bold: false, italic: false }]).map((run, index) => new TextRun({
      text: `${index === 0 && block.type === "list" ? "• " : ""}${run.text}`,
      bold: run.bold || metrics.bold,
      italics: run.italic,
      size: Math.round(metrics.fontSize * 2)
    }));

    paragraphs.push(new Paragraph({
      spacing: { after: Math.round(Math.max(0, (metrics.lineHeight - metrics.fontSize) * 12)) },
      children: runs.length ? runs : [new TextRun("")]
    }));
  }

  return paragraphs.length ? paragraphs : [new Paragraph({ children: [new TextRun("")] })];
}

function buildDocxParagraphsFromPagesLegacy(pages, scale, Paragraph, PageBreak, TextRun) {
  const paragraphs = [];

  pages.forEach((page, pageIndex) => {
    if (pageIndex > 0) {
      paragraphs.push(new Paragraph({ children: [new PageBreak()] }));
    }

    for (const line of page) {
      if (line.kind === "spacer") {
        paragraphs.push(new Paragraph({ spacing: { after: Math.round(line.height * 12) } }));
        continue;
      }

      paragraphs.push(new Paragraph({
        spacing: { after: Math.round(Math.max(0, (line.height - line.fontSize) * 12)) },
        children: [
          new TextRun({
            text: line.type === "list" ? `• ${line.text}` : line.text,
            bold: line.bold,
            size: Math.round(line.fontSize * 2)
          })
        ]
      }));
    }
  });

  return paragraphs.length ? paragraphs : [new Paragraph({ children: [new TextRun("")] })];
}

function buildDocxTextRuns(runs, blockType, metrics, TextRun) {
  const output = [];

  runs.forEach((run, runIndex) => {
    splitEmojiAwareSegments(run.text || "").forEach((segment, segmentIndex) => {
      const prefix = runIndex === 0 && segmentIndex === 0 && blockType === "list" ? "\u2022 " : "";
      output.push(new TextRun({
        text: `${prefix}${segment.text}`,
        bold: run.bold || metrics.bold,
        italics: run.italic,
        size: Math.round(metrics.fontSize * 2),
        font: segment.isEmoji
          ? { name: "Segoe UI Emoji", eastAsia: "Segoe UI Emoji", hint: "default" }
          : { name: "Microsoft YaHei UI", eastAsia: "Microsoft YaHei UI", hint: "eastAsia" }
      }));
    });
  });

  return output.length ? output : [new TextRun("")];
}

function buildDocxParagraphsFromBlocks(blocks, scale, Paragraph, PageBreak, TextRun) {
  const paragraphs = [];

  for (const block of blocks) {
    if (block.type === "blank") {
      paragraphs.push(new Paragraph({ spacing: { after: Math.round(Math.max(8, 10 * scale) * 12) } }));
      continue;
    }

    const metrics = getBlockMetrics(block.type, scale);
    paragraphs.push(new Paragraph({
      spacing: { after: Math.round(Math.max(0, (metrics.lineHeight - metrics.fontSize) * 12)) },
      children: buildDocxTextRuns(
        block.runs || [{ text: block.text || "", bold: false, italic: false }],
        block.type,
        metrics,
        TextRun
      )
    }));
  }

  return paragraphs.length ? paragraphs : [new Paragraph({ children: [new TextRun("")] })];
}

function buildDocxParagraphsFromPages(pages, scale, Paragraph, PageBreak, TextRun) {
  const paragraphs = [];

  pages.forEach((page, pageIndex) => {
    if (pageIndex > 0) {
      paragraphs.push(new Paragraph({ children: [new PageBreak()] }));
    }

    for (const line of page) {
      if (line.kind === "spacer") {
        paragraphs.push(new Paragraph({ spacing: { after: Math.round(line.height * 12) } }));
        continue;
      }

      paragraphs.push(new Paragraph({
        spacing: { after: Math.round(Math.max(0, (line.height - line.fontSize) * 12)) },
        children: buildDocxTextRuns(
          [{ text: line.text, bold: line.bold, italic: false }],
          line.type,
          { fontSize: line.fontSize, bold: line.bold },
          TextRun
        )
      }));
    }
  });

  return paragraphs.length ? paragraphs : [new Paragraph({ children: [new TextRun("")] })];
}

function parseInlineMarkdown(text) {
  const runs = [];
  let cursor = 0;
  let buffer = "";

  const flush = () => {
    if (buffer) {
      runs.push({ text: buffer, bold: false, italic: false });
      buffer = "";
    }
  };

  while (cursor < text.length) {
    if (text.startsWith("**", cursor)) {
      const end = text.indexOf("**", cursor + 2);
      if (end > cursor + 2) {
        flush();
        runs.push({ text: text.slice(cursor + 2, end), bold: true, italic: false });
        cursor = end + 2;
        continue;
      }
    }

    if (text[cursor] === "*") {
      const end = text.indexOf("*", cursor + 1);
      if (end > cursor + 1) {
        flush();
        runs.push({ text: text.slice(cursor + 1, end), bold: false, italic: true });
        cursor = end + 1;
        continue;
      }
    }

    buffer += text[cursor];
    cursor += 1;
  }

  flush();
  return runs.length ? runs : [{ text, bold: false, italic: false }];
}

function renderRunsToPlainText(runs) {
  return runs.map((run) => run.text).join("");
}

function renderRunsToHtml(runs) {
  return runs.map((run) => {
    const safe = escapeHtml(run.text);
    if (run.bold) return `<strong>${safe}</strong>`;
    if (run.italic) return `<em>${safe}</em>`;
    return safe;
  }).join("");
}

function renderPlainTextFromBlocks(blocks) {
  return blocks.map((block) => {
    if (block.type === "blank") return "";
    const text = renderRunsToPlainText(block.runs || parseInlineMarkdown(block.text || ""));
    if (block.type === "h1" || block.type === "h2" || block.type === "h3") return text;
    if (block.type === "list") return `• ${text}`;
    return text;
  }).join("\n").trim();
}

function renderHtmlFromBlocks(blocks, { title }) {
  const body = blocks.map((block) => {
    if (block.type === "blank") return "";
    const html = renderRunsToHtml(block.runs || parseInlineMarkdown(block.text || ""));
    if (block.type === "h1") return `<h1>${html}</h1>`;
    if (block.type === "h2") return `<h2>${html}</h2>`;
    if (block.type === "h3") return `<h3>${html}</h3>`;
    if (block.type === "list") return `<li>${html}</li>`;
    return `<p>${html}</p>`;
  }).join("\n");

  const listWrapped = body.replace(/(?:<li>.*?<\/li>\n?)+/gs, (match) => `<ul>\n${match}\n</ul>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0;background:#f7f8fc;color:#1f2340;font-family:"Segoe UI","Microsoft YaHei UI","PingFang SC","Noto Sans SC",sans-serif,"Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji"}main{max-width:820px;margin:56px auto;padding:48px 40px;background:#fff;border-radius:28px;box-shadow:0 24px 70px rgba(31,35,64,.08)}h1,h2,h3{margin:0 0 .8em;line-height:1.2;text-align:left}p{margin:.85em 0;line-height:1.85;text-align:left}ul{margin:1em 0;padding-left:1.2em;text-align:left}li{line-height:1.8;text-align:left}</style></head><body><main>${listWrapped}</main></body></html>`;
}

function buildLinesForScale(blocks, scale, maxWidth, preserveBlank = false) {
  const lines = [];
  for (const block of blocks) {
    if (block.type === "blank") {
      if (preserveBlank || lines.length) {
        lines.push({ kind: "spacer", height: Math.max(8, 10 * scale) });
      }
      continue;
    }

    const metrics = getBlockMetrics(block.type, scale);
    const plainText = renderRunsToPlainText(block.runs || parseInlineMarkdown(block.text || ""));
    const wrapped = wrapPlainText(plainText, maxWidth, metrics.fontSize, metrics.charWidthFactor);
    for (const line of wrapped) {
      lines.push({
        kind: "text",
        text: line,
        fontSize: metrics.fontSize,
        bold: metrics.bold,
        type: block.type,
        height: metrics.lineHeight
      });
    }
    lines.push({ kind: "spacer", height: metrics.after });
  }

  while (lines.length && lines[lines.length - 1].kind === "spacer") {
    lines.pop();
  }
  return lines;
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
  const ttlMs = resolveSessionTtlMs(user, env);
  const payload = encodeBase64Url(
    JSON.stringify({
      uuid: user.uuid,
      user_id: user.user_id,
      name: user.name,
      username: user.username,
      timestamp: user.timestamp,
      token_issued_at: user.token_issued_at,
      token_expires_at: user.token_expires_at,
      session_expiry_days: user.session_expiry_days || null,
      is_admin: !!user.is_admin,
      exp: Date.now() + ttlMs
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

function buildSessionCookie(token, env, user = null) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${Math.floor(resolveSessionTtlMs(user, env) / 1000)}`;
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
  const sessionExpiryDays = Number(
    verifiedUser.session_expiry_days ??
    verifiedUser.cookie_expiry_days ??
    verification?.session_expiry_days ??
    payload?.session_expiry_days ??
    payload?.cookie_expiry_days ??
    0
  );

  return {
    uuid: verifiedUser.uuid || payload?.uuid || "",
    user_id: Number(verifiedUser.user_id || payload?.user_id || 0),
    name: verifiedUser.name || payload?.name || username || "Unknown User",
    username,
    timestamp: timestampSeconds,
    token_issued_at: timestampSeconds ? timestampSeconds * 1000 : Date.now(),
    token_expires_at: expiresSeconds ? expiresSeconds * 1000 : null,
    session_expiry_days: Number.isFinite(sessionExpiryDays) && sessionExpiryDays > 0 ? sessionExpiryDays : null,
    is_admin: Boolean(verifiedUser.is_admin || payload?.is_admin || username === String(env.ADMIN_USERNAME || "admin"))
  };
}

function resolveSessionTtlMs(user, env) {
  const fallbackMs = Number(env.SESSION_TTL_HOURS || 24) * 60 * 60 * 1000;
  const dayBasedMs = Number(user?.session_expiry_days || 0) > 0 ? Number(user.session_expiry_days) * 24 * 60 * 60 * 1000 : null;
  const tokenBasedMs = Number(user?.token_expires_at || 0) > Date.now() ? Number(user.token_expires_at) - Date.now() : null;

  return Math.max(60, Math.floor(Math.min(...[fallbackMs, dayBasedMs, tokenBasedMs].filter((value) => Number.isFinite(value) && value > 0))));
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
  if (!names.has("file_name")) {
    await db.prepare("ALTER TABLE generated_files ADD COLUMN file_name TEXT").run();
    await db.prepare("UPDATE generated_files SET file_name = uuid || '.' || file_type WHERE file_name IS NULL OR file_name = ''").run();
  }
  if (!names.has("request_options")) {
    await db.prepare("ALTER TABLE generated_files ADD COLUMN request_options TEXT").run();
    await db.prepare(
      "UPDATE generated_files SET request_options = json_object('withoutAgent', 0, 'keepMarkdown', 0, 'pageSize', CASE WHEN file_type IN ('pdf', 'docx') THEN 'a4' ELSE 'none' END, 'pageCount', CASE WHEN file_type IN ('pdf', 'docx') THEN 1 ELSE 0 END, 'async', CASE WHEN request_mode = 'async' THEN 1 ELSE 0 END) WHERE request_options IS NULL"
    ).run();
  }
  if (!names.has("summary_text")) {
    await db.prepare("ALTER TABLE generated_files ADD COLUMN summary_text TEXT").run();
    await db.prepare(
      "UPDATE generated_files SET summary_text = substr(replace(replace(prompt_source, char(10), ' '), char(13), ' '), 1, 12) WHERE summary_text IS NULL OR summary_text = ''"
    ).run();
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

function buildContentDisposition(fileType, filename, forceDownload = false) {
  return `${forceDownload ? "attachment" : "inline"}; filename="${filename}"`;
}

function buildFileUrl(root, uuid, fileType) {
  return `${root}/preview/${uuid}.${fileType}`;
}

function buildDownloadUrl(root, uuid, fileType) {
  return `${root}/files/${uuid}.${fileType}?download=1`;
}

function parseStoredOptions(value) {
  if (!value) {
    return { withoutAgent: false, keepMarkdown: false, pageSize: "none", pageCount: 0, async: false };
  }

  try {
    const parsed = JSON.parse(value);
    return {
      withoutAgent: parsed?.withoutAgent === true,
      keepMarkdown: parsed?.keepMarkdown === true,
      pageSize: typeof parsed?.pageSize === "string" ? parsed.pageSize : "none",
      pageCount: Number.isInteger(parsed?.pageCount) ? parsed.pageCount : Number(parsed?.pageCount || 0),
      async: parsed?.async === true
    };
  } catch {
    return { withoutAgent: false, keepMarkdown: false, pageSize: "none", pageCount: 0, async: false };
  }
}

function summarizeOptions(options, requestMode = "sync") {
  const items = [];
  if (options.withoutAgent) items.push("Without Agent");
  if (options.keepMarkdown) items.push("Keep m.d.");
  if (options.pageSize && options.pageSize !== "none") items.push(`Page: ${String(options.pageSize).toUpperCase()}`);
  if (Number(options.pageCount) > 0) items.push(`Pages: ${options.pageCount}`);
  items.push(requestMode === "async" || options.async ? "Async queue" : "Direct run");
  return items;
}

function renderSourceDisclosure(source) {
  return `<details class="source-fold"><summary><span class="arrow">&#9656;</span><span>Source used</span></summary><div class="source-raw">${escapeHtml(source)}</div></details>`;
}

function renderGeneratedPreviewPage(fileName, content, fileType) {
  const html = fileType === "html" ? sanitizeGeneratedText(content || "", "html") : markdownToStandalonePreview(fileName, content || "");
  return html;
}

function markdownToStandalonePreview(title, text) {
  const blocks = String(text || "").trim()
    ? renderHtmlFromBlocks(buildRenderBlocks(text, { keepMarkdown: true }), { title })
    : renderHtmlFromPlainText("Preview unavailable.");
  return blocks;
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
    .hero-actions{display:flex;gap:10px;flex-wrap:wrap}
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
    .source-fold{margin-top:12px;border:1px solid var(--line);border-radius:16px;background:rgba(255,255,255,.76);overflow:hidden}
    .source-fold summary{display:flex;align-items:center;gap:8px;padding:10px 12px;cursor:pointer;list-style:none;color:var(--muted);font-size:13px}
    .source-fold summary::-webkit-details-marker{display:none}
    .source-fold .arrow{display:inline-flex;transition:transform .16s ease}
    .source-fold[open] .arrow{transform:rotate(90deg)}
    .source-raw{padding:0 12px 12px;white-space:pre-wrap;word-break:break-word;color:var(--text);font-size:13px}
    .result-actions{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-top:10px}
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
    .primary,.ghost,.download{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:12px 16px;border-radius:999px;cursor:pointer;transition:transform .16s ease,box-shadow .16s ease;text-decoration:none}
    .primary:hover,.ghost:hover,.download:hover{transform:translateY(-2px)}
    .primary{border:none;background:linear-gradient(135deg,var(--blue),var(--purple));color:#fff;font-weight:700;box-shadow:0 14px 28px rgba(90,77,210,.24)}
    .ghost{border:1px solid var(--line);background:#fff;color:var(--text);text-decoration:none}
    .download{background:#1f2e6a;color:#fff}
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
      <div class="hero-actions">
        <a class="ghost" href="/history">History</a>
        <button class="ghost" id="logout-button" type="button">Sign out everywhere</button>
      </div>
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
          <button class="scroll-jump hidden" id="scroll-jump" type="button" aria-label="Scroll to latest">&#8595;</button>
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
            <label class="choice"><input id="without-agent" type="checkbox"><span>Without Agent</span></label>
            <label class="choice"><input id="keep-markdown" type="checkbox"><span>Keep m.d.</span></label>
            <label class="choice"><input id="force-async" type="checkbox"><span>Async queue</span></label>
          </div>
          <div class="row" style="margin-top:12px">
            <select id="page-size" class="grow">
              <option value="none">Page size: None</option>
              <option value="a4">Page size: A4</option>
              <option value="letter">Page size: Letter</option>
              <option value="legal">Page size: Legal</option>
            </select>
            <input id="page-count" type="number" min="0" step="1" value="0" style="width:160px" placeholder="Pages">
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
          <p class="meta">Only admin users can create, rotate, or delete API keys for other apps.</p>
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
    const withoutAgent = document.getElementById("without-agent");
    const keepMarkdown = document.getElementById("keep-markdown");
    const forceAsync = document.getElementById("force-async");
    const pageSize = document.getElementById("page-size");
    const pageCount = document.getElementById("page-count");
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
        .replace(/\\*([^*\\n][^*]*?)\\*/g, "<em>$1</em>")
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

    function isPagedFormat(fileType) {
      return fileType === "pdf" || fileType === "docx";
    }

    function syncPageOptions() {
      if (isPagedFormat(type.value)) {
        pageSize.disabled = false;
        pageCount.disabled = false;
        if (pageSize.value === "none") {
          pageSize.value = "a4";
        }
        if (Number(pageCount.value) < 1) {
          pageCount.value = "1";
        }
        return;
      }

      pageSize.value = "none";
      pageSize.disabled = true;
      pageCount.value = "0";
      pageCount.disabled = true;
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
      const body = role === "user"
        ? renderSourceDisclosureClient(content)
        : (useMarkdown ? markdownToHtml(content) : "<p>" + esc(content) + "</p>");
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

    function buildResultExtra(data, originalSource) {
      const source = renderSourceDisclosureClient(originalSource);
      const preview = renderContentDisclosureClient(data.content || "Preview unavailable.");
      const previewButton = data.url
        ? '<a class="primary" href="' + encodeURI(data.url) + '" target="_blank" rel="noreferrer">Preview</a>'
        : "";
      const downloadButton = data.downloadUrl
        ? '<a class="download" href="' + encodeURI(data.downloadUrl) + '">Download</a>'
        : "";
      return preview + source +
        '<div class="meta">Summary: ' + esc(data.summary || "") + ' | File: ' + esc(data.fileName || "") + ' | Job UUID: ' + esc(data.uuid) + ' | User UUID: ' + esc(data.userUuid || currentUser.uuid) + ' | Tokens: ' + esc(data.totalTokens || 0) + '</div>' +
        '<div class="result-actions">' + previewButton + downloadButton + '</div>';
    }

    function renderSourceDisclosureClient(value) {
      return '<details class="source-fold"><summary><span class="arrow">&#9656;</span><span>Source used</span></summary><div class="source-raw">' + esc(value) + '</div></details>';
    }

    function renderContentDisclosureClient(value) {
      return '<details class="source-fold"><summary><span class="arrow">&#9656;</span><span>Generated preview</span></summary><div class="source-raw markdown">' + markdownToHtml(String(value || "")) + '</div></details>';
    }

    function renderKeyList(items) {
      if (!items.length) {
        keyList.innerHTML = '<div class="key">No API keys yet.</div>';
        return;
      }

      keyList.innerHTML = items.map((item) => {
        const actions = item.status === "active"
          ? '<div class="result-actions"><button class="ghost" data-rotate="' + esc(item.id) + '">Rotate</button><button class="ghost" data-revoke="' + esc(item.id) + '">Delete</button></div>'
          : "";

        return '<div class="key">' +
          '<div><strong>' + esc(item.label) + '</strong></div>' +
          '<div class="meta">Prefix: <code>' + esc(item.key_prefix) + '</code></div>' +
          '<div class="meta">Status: ' + esc(item.status) + '</div>' +
          '<div class="meta">Created: ' + new Date(item.created_at).toLocaleString() + '</div>' +
          '<div class="meta">Last used: ' + (item.last_used_at ? new Date(item.last_used_at).toLocaleString() : "Never") + '</div>' +
          actions +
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

    async function rotateKey(id) {
      const response = await fetch("/api/admin/keys/" + encodeURIComponent(id) + "/rotate", { method: "POST" });
      if (!response.ok) {
        await failFrom(response);
      }
      const data = await response.json();
      newKeyBox.classList.remove("hidden");
      newKeyBox.textContent = "Rotation complete. Copy this new API key now. It will not be shown again.\\n\\n" + data.rawKey;
      await loadKeys();
    }

    async function pollJob(jobUuid, node, originalSource) {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const response = await fetch("/api/status/" + encodeURIComponent(jobUuid));
        if (!response.ok) {
          continue;
        }

        const data = await response.json();
        if (data.status === "ready") {
            setBubble(node, "Your file is ready.", buildResultExtra(data, originalSource), false);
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
      const pageSettings = {
        pageSize: pageSize.value,
        pageCount: Number(pageCount.value || 0)
      };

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
            body: JSON.stringify({
              source: text,
              type: fileType,
              async: useAsync,
              withoutAgent: withoutAgent.checked,
              keepMarkdown: keepMarkdown.checked,
              pageSize: pageSettings.pageSize,
              pageCount: pageSettings.pageCount
            })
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
              await pollJob(payload.uuid, pending, text);
            },
            complete: async (payload) => {
              setBubble(pending, "Your file is ready.", buildResultExtra({ ...payload, content: payload.content || streamed }, text), false);
            },
            error: async (payload) => {
              throw new Error(payload.error || "Streaming failed.");
            }
          });
        } else {
          const response = await fetch("/api/generate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              source: text,
              type: fileType,
              async: useAsync,
              withoutAgent: withoutAgent.checked,
              keepMarkdown: keepMarkdown.checked,
              pageSize: pageSettings.pageSize,
              pageCount: pageSettings.pageCount
            })
          });
          const data = await response.json().catch(() => ({ ok: false, error: "Request failed." }));

          if (!response.ok || !data.ok) {
            throw new Error(data.error || "Request failed.");
          }

          if (data.queued) {
            setBubble(pending, "Large job queued.\\nJob UUID: " + data.uuid);
            await pollJob(data.uuid, pending, text);
          } else {
            setBubble(pending, "Your file is ready.", buildResultExtra(data, text), false);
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
      const rotateId = target.getAttribute("data-rotate");
      if (rotateId) {
        await rotateKey(rotateId);
        return;
      }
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
    type.addEventListener("change", syncPageOptions);
    scrollJump.addEventListener("click", () => {
      chat.scrollTo({ top: chat.scrollHeight, behavior: "smooth" });
      scrollJump.classList.add("hidden");
    });
    syncPageOptions();
  </script>
</body>
</html>`;
}

function renderHistoryPage(root, session, rows) {
  const cards = rows.length
    ? rows.map((row) => {
      const options = parseStoredOptions(row.request_options);
      const summary = escapeHtml(row.summary_text || clampSummaryText(row.prompt_source || row.file_name || ""));
      const extension = escapeHtml(String(row.file_type || "").toUpperCase());
      const prompt = escapeHtml(row.prompt_source || "");
      const previewUrl = row.status === STATUS.ready ? buildFileUrl(root, row.uuid, row.file_type) : "";
      const downloadUrl = row.status === STATUS.ready ? buildDownloadUrl(root, row.uuid, row.file_type) : "";
      const chips = summarizeOptions(options, row.request_mode).map((item) => `<span class="chip">${escapeHtml(item)}</span>`).join("");

      return `<article class="history-card">
        <div class="prompt-pop">${prompt || "No prompt saved."}</div>
        <div class="status-row">
          <span class="status ${escapeHtml(row.status)}">${escapeHtml(row.status)}</span>
          <button class="ghost prompt-toggle" type="button">Prompt &#9652;</button>
        </div>
        <h2>${summary}</h2>
        <div class="chip-row"><span class="chip ext-chip">${extension}</span>${chips}</div>
        <div class="meta">${new Date(row.created_at).toLocaleString()}${row.user_uuid ? ` | ${escapeHtml(row.user_uuid)}` : ""}</div>
        <div class="meta">Tokens: ${escapeHtml(row.total_tokens || 0)}</div>
        <div class="actions">
          ${row.status === STATUS.ready ? `<a class="primary" href="${escapeHtml(previewUrl)}" target="_blank" rel="noreferrer">Preview</a><a class="ghost" href="${escapeHtml(downloadUrl)}">Download</a>` : `<span class="pending-note">Preview available after generation completes.</span>`}
        </div>
      </article>`;
    }).join("")
    : `<div class="empty">No generation history yet.</div>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Generation History</title>
  <style>
    :root{--blue:#4b78ff;--purple:#6a49d9;--brown:#8b5f44;--line:rgba(82,88,142,.12);--text:#1f2340;--muted:#6d7294;--card:rgba(255,255,255,.92)}
    *{box-sizing:border-box}
    body{margin:0;padding:24px;background:radial-gradient(circle at top left,rgba(75,120,255,.16),transparent 24%),radial-gradient(circle at bottom right,rgba(139,95,68,.12),transparent 28%),linear-gradient(135deg,#fff,#f4efff 50%,#fffaf7);font-family:"Segoe UI","Microsoft YaHei UI","PingFang SC","Noto Sans SC",sans-serif;color:var(--text)}
    .layout{width:min(1260px,100%);margin:0 auto;display:grid;gap:18px}
    .hero,.history-card{position:relative;background:var(--card);border:1px solid var(--line);border-radius:28px;box-shadow:0 24px 70px rgba(53,64,129,.1)}
    .hero{padding:24px;display:flex;justify-content:space-between;gap:16px;align-items:flex-start;flex-wrap:wrap}
    .eyebrow{font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:var(--brown)}
    h1,h2{font-family:Georgia,serif}
    h1{margin:10px 0 8px;font-size:clamp(34px,5vw,48px)}
    h2{margin:8px 0 10px;font-size:24px;line-height:1.2}
    .muted,.meta,.pending-note{color:var(--muted);line-height:1.7}
    .primary,.ghost{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:11px 16px;border-radius:999px;text-decoration:none;cursor:pointer;transition:transform .16s ease,box-shadow .16s ease;border:1px solid var(--line);font:inherit}
    .primary{border:none;background:linear-gradient(135deg,var(--blue),var(--purple));color:#fff;box-shadow:0 14px 28px rgba(90,77,210,.24)}
    .ghost{background:#fff;color:var(--text);text-decoration:none}
    .primary:hover,.ghost:hover{transform:translateY(-2px)}
    .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:18px}
    .history-card{padding:20px;overflow:visible;transition:transform .18s ease,box-shadow .18s ease}
    .history-card:hover{transform:translateY(-3px);box-shadow:0 30px 80px rgba(53,64,129,.14)}
    .status-row,.actions,.chip-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
    .status-row{justify-content:space-between}
    .status{display:inline-flex;padding:6px 10px;border-radius:999px;background:#eef3ff;color:#3551b7;font-size:12px;font-weight:700;text-transform:uppercase}
    .status.ready{background:#eef8ef;color:#2c7a44}
    .status.failed{background:#fff0f0;color:#bb3d4b}
    .status.queued,.status.processing{background:#f4efff;color:#6a49d9}
    .chip{display:inline-flex;padding:6px 10px;border-radius:999px;background:#f7f4ff;border:1px solid var(--line);font-size:12px;color:var(--muted)}
    .ext-chip{background:#eef3ff;color:#3551b7;font-weight:700}
    .prompt-pop{position:absolute;left:20px;right:20px;bottom:calc(100% - 16px);padding:16px 18px;border-radius:20px;background:#fff;border:1px solid var(--line);box-shadow:0 24px 70px rgba(53,64,129,.14);white-space:pre-wrap;line-height:1.75;opacity:0;transform:translateY(14px);pointer-events:none;transition:opacity .18s ease,transform .18s ease}
    .history-card.show-prompt .prompt-pop{opacity:1;transform:translateY(0);pointer-events:auto}
    .empty{padding:36px;border:1px dashed var(--line);border-radius:24px;background:rgba(255,255,255,.72);text-align:center;color:var(--muted)}
    @media (max-width:720px){body{padding:16px}.hero,.history-card{border-radius:22px}}
  </style>
</head>
<body>
  <main class="layout">
    <section class="hero">
      <div>
        <div class="eyebrow">History</div>
        <h1>Generated files for ${escapeHtml(session.name || session.username || session.uuid)}</h1>
        <p class="muted">Each card is loaded from D1 and includes the saved file name, creation time, prompt, selected options, and preview/download actions.</p>
      </div>
      <div class="actions">
        <a class="ghost" href="/">Back Home</a>
        <button class="ghost" id="signout" type="button">Sign out</button>
      </div>
    </section>
    <section class="grid">${cards}</section>
  </main>
  <script>
    document.querySelectorAll(".prompt-toggle").forEach((button) => {
      button.addEventListener("click", () => {
        const card = button.closest(".history-card");
        if (!card) return;
        card.classList.toggle("show-prompt");
      });
    });
    document.getElementById("signout")?.addEventListener("click", async () => {
      try {
        const response = await fetch("/api/signout", { method: "POST" });
        const data = await response.json().catch(() => ({}));
        location.href = data.redirectUrl || "/signout";
      } catch {
        location.href = "/signout";
      }
    });
  </script>
</body>
</html>`;
}

export default {
  fetch: app.fetch,
  queue
};
