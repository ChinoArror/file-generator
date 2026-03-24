# How Other WebApps Call This Service

Base URL:

```txt
https://gen.aryuki.com
```

This document explains how another WebApp can call this Worker to generate files, poll async jobs, preview finished files, and download the final output.

## 1. How To Get An API Key

1. Open `https://gen.aryuki.com/login`
2. Sign in with Aryuki Auth Center
3. An admin user opens the dashboard
4. In the `API Keys` panel, create a new key
5. Save the raw key immediately

Important:

- Only admin users can create or revoke API keys
- The raw key is shown once only
- Store it in your server-side secret manager or environment variables

## 2. Auth Headers

Use one of these request headers:

```http
x-api-key: fg_xxxxx
```

or

```http
Authorization: Bearer fg_xxxxx
```

If your external app uses an API key, also send the final user UUID so Auth Center quota can be checked and consumed correctly:

```json
{
  "user_uuid": "AUTH_CENTER_USER_UUID"
}
```

## 3. Endpoints

- `POST /api/generate`
- `POST /api/generate/stream`
- `GET /api/status/:uuid`
- `GET /preview/:uuid.ext`
- `GET /files/:uuid.ext?download=1`

## 4. Request Body

Use this JSON body for both `/api/generate` and `/api/generate/stream`:

```json
{
  "source": "Your original source text or instructions",
  "type": "pdf",
  "user_uuid": "AUTH_CENTER_USER_UUID",
  "async": false,
  "withoutAgent": false,
  "keepMarkdown": false,
  "pageSize": "a4",
  "pageCount": 2
}
```

## 5. Parameters

### Required

- `source`
  - Type: `string`
  - The original text, notes, markdown, or instructions

- `type`
  - Type: `string`
  - Supported values: `txt`, `md`, `html`, `docx`, `pdf`

### Required When Using API Keys

- `user_uuid`
  - Type: `string`
  - The Auth Center UUID of the end user
  - Needed for quota pre-check and token consumption

### Optional

- `async`
  - Type: `boolean`
  - Default: `false`
  - `true` forces queue mode

- `withoutAgent`
  - Type: `boolean`
  - Default: `false`
  - Equivalent to checking `Without Agent`
  - When `true`, the Worker does not send your text to Gemini
  - The source content is used directly for file generation
  - This is the mode to use when the text must remain unchanged

- `keepMarkdown`
  - Type: `boolean`
  - Default: `false`
  - Equivalent to checking `Keep m.d.`
  - When `true`, markdown structure is respected during file generation
  - Headings like `#` and `##`, inline emphasis like `**bold**` and `*italic*`, and list syntax are interpreted
  - Markdown symbols are removed from the final generated file

- `pageSize`
  - Type: `string`
  - Supported values: `none`, `a4`, `letter`, `legal`
  - For `pdf` and `docx`, use one of `a4`, `letter`, `legal`
  - For `txt`, `md`, `html`, this must be `none`

- `pageCount`
  - Type: `integer`
  - For `pdf` and `docx`, must be `>= 1`
  - For `txt`, `md`, `html`, must be `0`
  - The Worker treats this as a required layout constraint for paged formats

## 6. Mapping To Dashboard Checkboxes

These request fields match the dashboard options exactly:

- `withoutAgent: true`
  - Same as checking `Without Agent`

- `keepMarkdown: true`
  - Same as checking `Keep m.d.`

- `async: true`
  - Same as checking `Async queue`

- `pageSize` + `pageCount`
  - Same as choosing page size and page number in the dashboard

Notes:

- `Stream response` is not a body field
- If you want stream behavior, call `/api/generate/stream`
- If you want normal JSON behavior, call `/api/generate`

## 7. Synchronous Generation

Request:

```http
POST /api/generate
Content-Type: application/json
x-api-key: YOUR_API_KEY
```

Body example:

```json
{
  "source": "# Weekly Summary\n\n**Highlights**\n\n- Shipping is on track\n- Risks need review",
  "type": "docx",
  "user_uuid": "AUTH_CENTER_USER_UUID",
  "async": false,
  "withoutAgent": false,
  "keepMarkdown": true,
  "pageSize": "a4",
  "pageCount": 2
}
```

Ready response:

```json
{
  "ok": true,
  "uuid": "job_uuid",
  "userUuid": "AUTH_CENTER_USER_UUID",
  "type": "docx",
  "fileName": "job_uuid.docx",
  "status": "ready",
  "queued": false,
  "url": "https://gen.aryuki.com/preview/job_uuid.docx",
  "downloadUrl": "https://gen.aryuki.com/files/job_uuid.docx?download=1",
  "options": {
    "withoutAgent": false,
    "keepMarkdown": true,
    "pageSize": "a4",
    "pageCount": 2,
    "async": false
  },
  "content": "preview text",
  "totalTokens": 1234
}
```

## 8. Queued Generation

Queued response:

```json
{
  "ok": true,
  "uuid": "job_uuid",
  "type": "pdf",
  "fileName": "job_uuid.pdf",
  "status": "queued",
  "queued": true,
  "options": {
    "withoutAgent": false,
    "keepMarkdown": false,
    "pageSize": "a4",
    "pageCount": 3,
    "async": true
  },
  "statusUrl": "https://gen.aryuki.com/api/status/job_uuid"
}
```

Use the `statusUrl` or `GET /api/status/:uuid` to poll until the job becomes `ready`.

## 9. Streaming Generation

Request:

```http
POST /api/generate/stream
Content-Type: application/json
x-api-key: YOUR_API_KEY
```

This endpoint returns `text/event-stream`.

Possible SSE events:

- `meta`
- `chunk`
- `status`
- `queued`
- `complete`
- `error`

Example `complete` payload:

```json
{
  "ok": true,
  "uuid": "job_uuid",
  "userUuid": "AUTH_CENTER_USER_UUID",
  "type": "html",
  "fileName": "job_uuid.html",
  "status": "ready",
  "url": "https://gen.aryuki.com/preview/job_uuid.html",
  "downloadUrl": "https://gen.aryuki.com/files/job_uuid.html?download=1",
  "options": {
    "withoutAgent": false,
    "keepMarkdown": false,
    "pageSize": "none",
    "pageCount": 0,
    "async": false
  },
  "content": "preview text",
  "totalTokens": 987
}
```

## 10. Polling Status

Request:

```http
GET /api/status/:uuid
x-api-key: YOUR_API_KEY
```

Response example:

```json
{
  "ok": true,
  "uuid": "job_uuid",
  "userUuid": "AUTH_CENTER_USER_UUID",
  "type": "pdf",
  "fileName": "job_uuid.pdf",
  "status": "ready",
  "mode": "async",
  "options": {
    "withoutAgent": false,
    "keepMarkdown": false,
    "pageSize": "a4",
    "pageCount": 3,
    "async": true
  },
  "content": "preview text",
  "error": null,
  "totalTokens": 2001,
  "createdAt": 1740000000000,
  "updatedAt": 1740000005000,
  "url": "https://gen.aryuki.com/preview/job_uuid.pdf",
  "downloadUrl": "https://gen.aryuki.com/files/job_uuid.pdf?download=1"
}
```

Status values:

- `queued`
- `processing`
- `ready`
- `failed`

## 11. Preview And Download

Preview URL:

```txt
https://gen.aryuki.com/preview/<uuid>.<type>
```

Download URL:

```txt
https://gen.aryuki.com/files/<uuid>.<type>?download=1
```

Important:

- `preview` is the recommended URL for UI buttons
- `download` forces browser download
- This is especially important for `docx`, because preview should not trigger direct download

## 12. JavaScript Example

```js
const apiKey = process.env.FILE_GENERATOR_API_KEY;

async function generateDoc() {
  const response = await fetch("https://gen.aryuki.com/api/generate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({
      source: "# Release Notes\n\n**Highlights**\n\n- Shipping complete\n- Follow-up needed",
      type: "pdf",
      user_uuid: process.env.AUTH_CENTER_UUID,
      async: false,
      withoutAgent: false,
      keepMarkdown: true,
      pageSize: "a4",
      pageCount: 2,
    }),
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.error || "Generate failed");
  }

  if (result.queued) {
    return waitForReady(result.uuid);
  }

  return result;
}

async function waitForReady(uuid) {
  while (true) {
    const response = await fetch(`https://gen.aryuki.com/api/status/${uuid}`, {
      headers: {
        "x-api-key": apiKey,
      },
    });

    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(result.error || "Status failed");
    }

    if (result.status === "ready") {
      return result;
    }

    if (result.status === "failed") {
      throw new Error(result.error || "Generation failed");
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
```

## 13. cURL Example

```bash
curl -X POST "https://gen.aryuki.com/api/generate" \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d "{\"source\":\"Plain source text only\",\"type\":\"txt\",\"user_uuid\":\"AUTH_CENTER_USER_UUID\",\"async\":false,\"withoutAgent\":true,\"keepMarkdown\":false,\"pageSize\":\"none\",\"pageCount\":0}"
```

## 14. Integration Recommendations

- Use `/api/generate/stream` for chat-style interfaces
- Use `/api/generate` for standard backend workflows
- Use `async: true` for long prompts or heavy `pdf/docx` generation
- Save the returned `uuid` immediately so your app can resume polling after refresh
- Use `url` for preview buttons
- Use `downloadUrl` for download buttons
- Pass `user_uuid` whenever you call this service with API keys
- Use `withoutAgent: true` when the source text must remain unchanged
- Use `keepMarkdown: true` when the incoming text already contains meaningful markdown structure
