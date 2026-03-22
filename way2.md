# How Other WebApps Use This App

This Worker is deployed at `https://gen.aryuki.com`.

## 1. Login To The Dashboard

Open `https://gen.aryuki.com/login` and sign in through `https://accounts.aryuki.com`.

Callback URL:

```txt
https://gen.aryuki.com/sso-callback
```

App ID:

```txt
file-generator
```

After login, only an admin user can open the API key manager and create keys for external apps.

Important:

- The raw API key is shown only once.
- Store it in the external app's secret manager or environment variables.

## 2. Authentication For Other WebApps

External WebApps should call this service with one of these headers:

```http
x-api-key: fg_xxxxx
```

or

```http
Authorization: Bearer fg_xxxxx
```

## 3. Main API Endpoints

Base URL:

```txt
https://gen.aryuki.com
```

Endpoints:

- `POST /api/generate`
- `POST /api/generate/stream`
- `GET /api/status/:uuid`
- `GET /files/:uuid.ext`

## 4. Synchronous Or Auto-Queued Generation

Request:

```http
POST /api/generate
Content-Type: application/json
x-api-key: YOUR_API_KEY
```

Body:

```json
{
  "source": "Turn these meeting notes into a clean markdown summary.",
  "type": "md",
  "async": false,
  "user_uuid": "AUTH_CENTER_USER_UUID"
}
```

Notes:

- `type` supports `txt`, `md`, `html`, `docx`, `pdf`
- `async: true` forces queue mode
- large inputs may be queued automatically
- when using `x-api-key`, you must also send `user_uuid` so this app can check and record Auth Center quota usage

Success response for immediate generation:

```json
{
  "ok": true,
  "uuid": "xxxx",
  "type": "md",
  "status": "ready",
  "queued": false,
  "url": "https://gen.aryuki.com/files/xxxx.md",
  "content": "..."
}
```

Success response for queued generation:

```json
{
  "ok": true,
  "uuid": "xxxx",
  "type": "pdf",
  "status": "queued",
  "queued": true,
  "statusUrl": "https://gen.aryuki.com/api/status/xxxx"
}
```

## 5. Streaming Generation

Request:

```http
POST /api/generate/stream
Content-Type: application/json
x-api-key: YOUR_API_KEY
```

Body:

```json
{
  "source": "Write a polished HTML landing page from this product brief.",
  "type": "html",
  "async": false,
  "user_uuid": "AUTH_CENTER_USER_UUID"
}
```

This endpoint returns `text/event-stream`.

Possible SSE events:

- `meta`
- `chunk`
- `status`
- `queued`
- `complete`
- `error`

## 6. Polling Job Status

Request:

```http
GET /api/status/:uuid
x-api-key: YOUR_API_KEY
```

Example response:

```json
{
  "ok": true,
  "uuid": "xxxx",
  "type": "pdf",
  "status": "ready",
  "mode": "async",
  "content": "preview text",
  "error": null,
  "createdAt": 1740000000000,
  "updatedAt": 1740000005000,
  "url": "https://gen.aryuki.com/files/xxxx.pdf"
}
```

Status values:

- `queued`
- `processing`
- `ready`
- `failed`

## 7. Downloading The Final File

When `status` becomes `ready`, open:

```txt
https://gen.aryuki.com/files/<uuid>.<type>
```

Examples:

```txt
https://gen.aryuki.com/files/abc123.md
https://gen.aryuki.com/files/abc123.pdf
```

## 8. JavaScript Example

```js
const apiKey = process.env.FILE_GENERATOR_API_KEY;

async function generateFile() {
  const response = await fetch("https://gen.aryuki.com/api/generate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
    },
    body: JSON.stringify({
      source: "Convert this rough article outline into a polished markdown post.",
      type: "md",
      async: false,
    }),
  });

  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.error || "Generate failed");
  }

  if (result.queued) {
    return await waitForReady(result.uuid, apiKey);
  }

  return result;
}

async function waitForReady(uuid, apiKey) {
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

## 9. cURL Example

```bash
curl -X POST "https://gen.aryuki.com/api/generate" \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_API_KEY" \
  -d "{\"source\":\"Create a markdown summary from these notes.\",\"type\":\"md\",\"async\":false}"
```

## 10. Frontend Integration Tips

- Never expose dashboard password in other WebApps.
- Prefer API keys for server-to-server calls.
- Admin users are the only users allowed to create or revoke API keys.
- Pass the end user's Auth Center `uuid` when calling this app through an API key so quota checks and token consumption are recorded correctly.
- If a browser app must call this API directly, restrict `CORS_ORIGIN` to the specific frontend domain.
- Save returned `uuid` so the app can resume polling after page refresh.
- Use `/api/generate/stream` for chat-style UX.
- Use `/api/generate` with queue mode for larger content or binary file generation.
