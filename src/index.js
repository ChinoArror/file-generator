import { Hono } from "hono";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

const app = new Hono();

const SUPPORTED_TYPES = new Set(["txt", "md", "html", "docx", "pdf"]);
const MIME_TYPES = {
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf"
};

app.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: buildCorsHeaders(c.env)
    });
  }

  await next();

  const corsHeaders = buildCorsHeaders(c.env);
  Object.entries(corsHeaders).forEach(([key, value]) => {
    c.res.headers.set(key, value);
  });
});

app.get("/", (c) => {
  const baseUrl = c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin;
  return c.html(renderHomePage(baseUrl));
});

app.post("/api/generate", async (c) => {
  try {
    let body;
    try {
      body = await c.req.json();
    } catch {
      return jsonError("Request body must be valid JSON.", 400);
    }

    const source = typeof body?.source === "string" ? body.source.trim() : "";
    const fileType = normalizeFileType(body?.type);

    if (!source) {
      return jsonError("`source` is required.", 400);
    }

    if (!fileType) {
      return jsonError("Unsupported `type`. Use txt, md, html, docx, or pdf.", 400);
    }

    if (!c.env.GEMINI_API_KEY) {
      return jsonError("Missing GEMINI_API_KEY secret.", 500);
    }

    const generatedText = await generateWithGemini(c.env, source, fileType);
    const file = await buildFileArtifact(fileType, generatedText);
    const uuid = crypto.randomUUID();
    const createdAt = Date.now();
    const r2Key = buildR2Key(uuid, fileType, createdAt);
    const filename = `${uuid}.${fileType}`;
    const baseUrl = c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin;

    try {
      await c.env.FILES_BUCKET.put(r2Key, file.body, {
        httpMetadata: {
          contentType: file.contentType,
          contentDisposition: buildContentDisposition(fileType, filename)
        },
        customMetadata: {
          uuid,
          fileType
        }
      });

      await c.env.DB.prepare(
        `
          INSERT INTO generated_files (uuid, prompt_source, file_type, r2_key, created_at)
          VALUES (?, ?, ?, ?, ?)
        `
      )
        .bind(uuid, source, fileType, r2Key, createdAt)
        .run();
    } catch (storageError) {
      await c.env.FILES_BUCKET.delete(r2Key).catch(() => {});
      throw storageError;
    }

    return c.json({
      ok: true,
      uuid,
      type: fileType,
      url: `${baseUrl}/files/${filename}`,
      content: generatedText,
      createdAt
    });
  } catch (error) {
    console.error("Generate request failed:", error);
    return jsonError(error instanceof Error ? error.message : "Failed to generate file.", 500);
  }
});

app.get("/api/status/:uuid", async (c) => {
  try {
    const uuid = c.req.param("uuid");
    const row = await c.env.DB.prepare(
      `
        SELECT uuid, file_type, created_at
        FROM generated_files
        WHERE uuid = ?
      `
    )
      .bind(uuid)
      .first();

    if (!row) {
      return jsonError("File record not found.", 404);
    }

    const baseUrl = c.env.PUBLIC_BASE_URL || new URL(c.req.url).origin;

    return c.json({
      ok: true,
      status: "ready",
      uuid: row.uuid,
      type: row.file_type,
      url: `${baseUrl}/files/${row.uuid}.${row.file_type}`,
      createdAt: row.created_at
    });
  } catch (error) {
    console.error("Status request failed:", error);
    return jsonError("Failed to query file status.", 500);
  }
});

app.get("/files/:name", async (c) => {
  try {
    const rawName = c.req.param("name");
    const { uuid } = parseFileName(rawName);

    const row = await c.env.DB.prepare(
      `
        SELECT uuid, file_type, r2_key
        FROM generated_files
        WHERE uuid = ?
      `
    )
      .bind(uuid)
      .first();

    if (!row) {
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

    return new Response(object.body, {
      status: 200,
      headers
    });
  } catch (error) {
    console.error("File fetch failed:", error);
    return c.text("Failed to load file.", 500);
  }
});

app.notFound((c) => c.text("Not found.", 404));

app.onError((error, c) => {
  console.error("Unhandled application error:", error);
  return c.json(
    {
      ok: false,
      error: "Internal Server Error"
    },
    500
  );
});

function normalizeFileType(type) {
  if (typeof type !== "string") {
    return null;
  }

  const normalized = type.toLowerCase().replace(/^\./, "").trim();
  return SUPPORTED_TYPES.has(normalized) ? normalized : null;
}

function buildCorsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.CORS_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400"
  };
}

function jsonError(message, status) {
  return new Response(
    JSON.stringify({
      ok: false,
      error: message
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8"
      }
    }
  );
}

function parseFileName(name) {
  const trimmed = String(name || "").trim();
  const dotIndex = trimmed.indexOf(".");

  if (dotIndex === -1) {
    return { uuid: trimmed, ext: null };
  }

  return {
    uuid: trimmed.slice(0, dotIndex),
    ext: trimmed.slice(dotIndex + 1).toLowerCase()
  };
}

function buildR2Key(uuid, fileType, createdAt) {
  const date = new Date(createdAt);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `generated/${year}/${month}/${uuid}.${fileType}`;
}

function buildContentDisposition(fileType, filename) {
  const mode = fileType === "docx" ? "attachment" : "inline";
  return `${mode}; filename="${filename}"`;
}

async function generateWithGemini(env, source, fileType) {
  const model = env.GEMINI_MODEL || "gemini-2.5-flash";
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const prompt = [
    "You are a professional document generation assistant.",
    `Target file type: ${fileType}.`,
    buildFormatInstruction(fileType),
    "Rewrite, organize, expand where helpful, and produce polished output.",
    "Return only the document content. Do not include markdown code fences or explanations.",
    "",
    "Source material:",
    source
  ].join("\n");

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": env.GEMINI_API_KEY
    },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }]
        }
      ],
      generationConfig: {
        temperature: 0.7,
        topP: 0.9
      }
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Gemini API error (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const output = extractGeminiText(data);

  if (!output) {
    throw new Error("Gemini returned an empty response.");
  }

  return sanitizeGeneratedText(output, fileType);
}

function buildFormatInstruction(fileType) {
  switch (fileType) {
    case "txt":
      return "Produce plain UTF-8 text with readable headings and spacing.";
    case "md":
      return "Produce clean Markdown with headings, lists, and short paragraphs.";
    case "html":
      return "Produce a complete standalone HTML document inside a single response.";
    case "docx":
      return "Produce structured prose with headings and bullet lists that can be converted into a basic DOCX.";
    case "pdf":
      return "Produce structured prose with concise sections so it can be rendered into a simple PDF.";
    default:
      return "Produce polished document text.";
  }
}

function extractGeminiText(data) {
  const parts = data?.candidates?.flatMap((candidate) => candidate?.content?.parts || []) || [];
  return parts
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .join("")
    .trim();
}

function sanitizeGeneratedText(text, fileType) {
  const cleaned = text.replace(/^```[\w-]*\s*/i, "").replace(/\s*```$/, "").trim();

  if (fileType === "html") {
    return ensureHtmlDocument(cleaned);
  }

  return cleaned;
}

async function buildFileArtifact(fileType, text) {
  switch (fileType) {
    case "txt":
    case "md":
    case "html":
      return {
        body: new TextEncoder().encode(text),
        contentType: MIME_TYPES[fileType]
      };
    case "docx":
      return {
        body: await buildDocxBuffer(text),
        contentType: MIME_TYPES.docx
      };
    case "pdf":
      return {
        body: await buildPdfBuffer(text),
        contentType: MIME_TYPES.pdf
      };
    default:
      throw new Error(`Unsupported file type: ${fileType}`);
  }
}

async function buildDocxBuffer(text) {
  // This is intentionally a basic DOCX renderer that stays compatible with Workers.
  // For advanced layout, images, or templates, move binary assembly to a dedicated service.
  const children = text
    .split(/\r?\n/)
    .flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed) {
        return [new Paragraph({ children: [new TextRun("")] })];
      }

      if (trimmed.startsWith("### ")) {
        return [new Paragraph({ heading: HeadingLevel.HEADING_3, children: [new TextRun(trimmed.slice(4))] })];
      }

      if (trimmed.startsWith("## ")) {
        return [new Paragraph({ heading: HeadingLevel.HEADING_2, children: [new TextRun(trimmed.slice(3))] })];
      }

      if (trimmed.startsWith("# ")) {
        return [new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun(trimmed.slice(2))] })];
      }

      if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
        return [
          new Paragraph({
            bullet: { level: 0 },
            children: [new TextRun(trimmed.slice(2))]
          })
        ];
      }

      return [new Paragraph({ children: [new TextRun(trimmed)] })];
    });

  const document = new Document({
    sections: [
      {
        properties: {},
        children
      }
    ]
  });

  const blob = await Packer.toBlob(document);
  return await blob.arrayBuffer();
}

async function buildPdfBuffer(text) {
  // This PDF export is kept intentionally simple so it works inside Workers without native binaries.
  // If you need rich typography or HTML-to-PDF fidelity, render in a browser service and upload the result.
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 595;
  const pageHeight = 842;
  const margin = 50;
  const maxWidth = pageWidth - margin * 2;
  const baseFontSize = 12;
  const lineHeight = 18;

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  const ensureRoom = (requiredHeight) => {
    if (y - requiredHeight < margin) {
      page = pdfDoc.addPage([pageWidth, pageHeight]);
      y = pageHeight - margin;
    }
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      y -= lineHeight * 0.6;
      continue;
    }

    let activeFont = font;
    let fontSize = baseFontSize;
    let content = line.trim();

    if (content.startsWith("# ")) {
      activeFont = boldFont;
      fontSize = 20;
      content = content.slice(2);
    } else if (content.startsWith("## ")) {
      activeFont = boldFont;
      fontSize = 16;
      content = content.slice(3);
    } else if (content.startsWith("### ")) {
      activeFont = boldFont;
      fontSize = 14;
      content = content.slice(4);
    } else if (content.startsWith("- ") || content.startsWith("* ")) {
      content = `• ${content.slice(2)}`;
    }

    const wrappedLines = wrapPdfText(content, activeFont, fontSize, maxWidth);
    ensureRoom(wrappedLines.length * (fontSize + 4));

    for (const wrappedLine of wrappedLines) {
      page.drawText(wrappedLine, {
        x: margin,
        y,
        size: fontSize,
        font: activeFont,
        color: rgb(0.12, 0.12, 0.16)
      });
      y -= fontSize + 4;
    }

    y -= 4;
  }

  return await pdfDoc.save();
}

function wrapPdfText(text, font, fontSize, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    const width = font.widthOfTextAtSize(candidate, fontSize);

    if (width <= maxWidth) {
      current = candidate;
      continue;
    }

    if (current) {
      lines.push(current);
    }

    current = word;
  }

  if (current) {
    lines.push(current);
  }

  return lines.length ? lines : [text];
}

function ensureHtmlDocument(html) {
  if (/^\s*<!doctype html/i.test(html) || /^\s*<html[\s>]/i.test(html)) {
    return html;
  }

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Generated File</title>
  </head>
  <body>
    ${html}
  </body>
</html>`;
}

function renderHomePage(baseUrl) {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>AI File Generator</title>
    <style>
      :root {
        --bg: #f5efe4;
        --panel: rgba(255, 252, 247, 0.88);
        --panel-strong: #fffaf2;
        --line: rgba(86, 63, 37, 0.12);
        --text: #2a2016;
        --muted: #75614e;
        --accent: #c56638;
        --accent-strong: #8b3f1f;
        --user: #f4d9b8;
        --assistant: #fff6ea;
        --shadow: 0 24px 80px rgba(69, 42, 16, 0.14);
      }

      * {
        box-sizing: border-box;
      }

      body {
        margin: 0;
        min-height: 100vh;
        font-family: "Avenir Next", "PingFang SC", "Microsoft YaHei", sans-serif;
        color: var(--text);
        background:
          radial-gradient(circle at top left, rgba(234, 184, 118, 0.48), transparent 28%),
          radial-gradient(circle at bottom right, rgba(197, 102, 56, 0.24), transparent 25%),
          linear-gradient(135deg, #f7f2e7 0%, #efe3d2 100%);
        display: grid;
        place-items: center;
        padding: 24px;
      }

      .shell {
        width: min(980px, 100%);
        min-height: min(860px, calc(100vh - 48px));
        display: grid;
        grid-template-rows: auto 1fr auto;
        background: var(--panel);
        backdrop-filter: blur(18px);
        border: 1px solid var(--line);
        border-radius: 28px;
        box-shadow: var(--shadow);
        overflow: hidden;
      }

      .hero {
        padding: 28px 28px 16px;
        border-bottom: 1px solid var(--line);
      }

      .eyebrow {
        font-size: 12px;
        letter-spacing: 0.18em;
        text-transform: uppercase;
        color: var(--accent-strong);
        margin-bottom: 10px;
      }

      h1 {
        margin: 0;
        font-family: Georgia, "Times New Roman", serif;
        font-size: clamp(28px, 5vw, 44px);
        line-height: 1.04;
      }

      .hero p {
        margin: 12px 0 0;
        color: var(--muted);
        max-width: 720px;
        line-height: 1.6;
      }

      .chat {
        padding: 22px;
        overflow: auto;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }

      .bubble {
        max-width: min(760px, 92%);
        padding: 16px 18px;
        border-radius: 22px;
        line-height: 1.65;
        border: 1px solid var(--line);
        white-space: pre-wrap;
        animation: rise 0.25s ease;
      }

      .bubble.user {
        margin-left: auto;
        background: var(--user);
        border-bottom-right-radius: 8px;
      }

      .bubble.assistant {
        background: var(--assistant);
        border-bottom-left-radius: 8px;
      }

      .bubble strong {
        display: block;
        margin-bottom: 6px;
        font-size: 13px;
        color: var(--accent-strong);
      }

      .composer {
        padding: 18px;
        border-top: 1px solid var(--line);
        background: linear-gradient(180deg, rgba(255, 250, 242, 0.72), rgba(255, 248, 239, 0.96));
      }

      form {
        display: grid;
        gap: 14px;
      }

      textarea {
        width: 100%;
        min-height: 148px;
        resize: vertical;
        border: 1px solid rgba(86, 63, 37, 0.14);
        background: var(--panel-strong);
        border-radius: 20px;
        padding: 16px 18px;
        color: var(--text);
        font: inherit;
        outline: none;
      }

      textarea:focus,
      select:focus,
      button:focus {
        box-shadow: 0 0 0 3px rgba(197, 102, 56, 0.18);
      }

      .controls {
        display: flex;
        gap: 12px;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
      }

      .controls-left {
        display: flex;
        gap: 12px;
        align-items: center;
        flex-wrap: wrap;
      }

      select,
      button {
        border-radius: 999px;
        border: 1px solid rgba(86, 63, 37, 0.14);
        padding: 12px 16px;
        font: inherit;
      }

      select {
        min-width: 150px;
        background: var(--panel-strong);
        color: var(--text);
      }

      button {
        cursor: pointer;
        background: linear-gradient(135deg, var(--accent) 0%, var(--accent-strong) 100%);
        color: white;
        border: none;
        min-width: 148px;
        font-weight: 700;
      }

      button[disabled] {
        opacity: 0.65;
        cursor: wait;
      }

      .hint {
        color: var(--muted);
        font-size: 13px;
      }

      .download {
        display: inline-flex;
        margin-top: 12px;
        text-decoration: none;
        color: white;
        background: #20160f;
        border-radius: 999px;
        padding: 10px 14px;
      }

      .meta {
        margin-top: 10px;
        font-size: 13px;
        color: var(--muted);
      }

      @keyframes rise {
        from {
          opacity: 0;
          transform: translateY(10px);
        }
        to {
          opacity: 1;
          transform: translateY(0);
        }
      }

      @media (max-width: 720px) {
        body {
          padding: 12px;
        }

        .shell {
          min-height: calc(100vh - 24px);
          border-radius: 22px;
        }

        .hero,
        .chat,
        .composer {
          padding-left: 16px;
          padding-right: 16px;
        }

        .bubble {
          max-width: 100%;
        }

        .controls {
          align-items: stretch;
        }

        .controls-left,
        select,
        button {
          width: 100%;
        }
      }
    </style>
  </head>
  <body>
    <main class="shell">
      <section class="hero">
        <div class="eyebrow">gen.aryuki.com</div>
        <h1>把你的需求，变成一份可下载的文件。</h1>
        <p>输入源信息或要求，选择目标格式，Worker 会调用 Gemini 生成内容，然后写入 Cloudflare R2，并返回可直接访问的文件链接。</p>
      </section>

      <section class="chat" id="chat">
        <div class="bubble assistant">
          <strong>AI 文件助手</strong>
          你可以直接输入一段草稿、会议纪要、产品需求、博客提纲，或者一句“帮我整理成 Markdown 文档”。生成完成后，这里会出现内容预览和下载链接。
        </div>
      </section>

      <section class="composer">
        <form id="generator-form">
          <textarea id="source" name="source" placeholder="例如：把下面这段需求整理成一份结构清晰的 Markdown 文档，并补足必要的小节。"></textarea>
          <div class="controls">
            <div class="controls-left">
              <select id="type" name="type">
                <option value="md">Markdown (.md)</option>
                <option value="txt">Text (.txt)</option>
                <option value="html">HTML (.html)</option>
                <option value="docx">Word (.docx)</option>
                <option value="pdf">PDF (.pdf)</option>
              </select>
              <div class="hint">API 入口：${baseUrl}/api/generate</div>
            </div>
            <button id="submit-button" type="submit">生成文件</button>
          </div>
        </form>
      </section>
    </main>

    <script>
      const form = document.getElementById("generator-form");
      const sourceInput = document.getElementById("source");
      const typeInput = document.getElementById("type");
      const chat = document.getElementById("chat");
      const submitButton = document.getElementById("submit-button");

      function addBubble(role, title, content) {
        const node = document.createElement("div");
        node.className = "bubble " + role;
        node.innerHTML = "<strong>" + escapeHtml(title) + "</strong>" + escapeHtml(content);
        chat.appendChild(node);
        chat.scrollTop = chat.scrollHeight;
        return node;
      }

      function escapeHtml(value) {
        return String(value)
          .replaceAll("&", "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;")
          .replaceAll('"', "&quot;");
      }

      form.addEventListener("submit", async (event) => {
        event.preventDefault();

        const source = sourceInput.value.trim();
        const type = typeInput.value;
        if (!source) {
          addBubble("assistant", "提示", "请先输入源信息或生成要求。");
          return;
        }

        addBubble("user", "你的请求", source + "\\n\\n目标格式：" + type);

        const pending = document.createElement("div");
        pending.className = "bubble assistant";
        pending.innerHTML = "<strong>AI 文件助手</strong>正在生成中，请稍候...";
        chat.appendChild(pending);
        chat.scrollTop = chat.scrollHeight;

        submitButton.disabled = true;
        submitButton.textContent = "生成中...";

        try {
          const response = await fetch("/api/generate", {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({ source, type })
          });

          const result = await response.json();
          if (!response.ok || !result.ok) {
            throw new Error(result.error || "生成失败");
          }

          const preview = (result.content || "").slice(0, 1200);
          pending.innerHTML =
            "<strong>AI 文件助手</strong>" +
            escapeHtml(preview || "文件已生成。") +
            '<div class="meta">UUID: ' + escapeHtml(result.uuid) + " | 类型: " + escapeHtml(result.type) + "</div>" +
            '<a class="download" href="' + encodeURI(result.url) + '" target="_blank" rel="noreferrer">打开或下载文件</a>';
        } catch (error) {
          pending.innerHTML =
            "<strong>AI 文件助手</strong>" +
            escapeHtml(error instanceof Error ? error.message : "请求失败，请稍后重试。");
        } finally {
          submitButton.disabled = false;
          submitButton.textContent = "生成文件";
          chat.scrollTop = chat.scrollHeight;
        }
      });
    </script>
  </body>
</html>`;
}

export default app;
