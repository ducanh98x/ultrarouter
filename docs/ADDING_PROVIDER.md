# Tích hợp provider mới vào UltraRouter

> Mục tiêu: thêm một provider mới mà **tận dụng tối đa** registry, transport/executor, connection,
> proxy pool, round robin, account fallback, model catalog và UI/UX có sẵn của UltraRouter.
> Không tự viết lại những cơ chế UltraRouter đã có.
>
> Đọc trước:
> - `docs/ARCHITECTURE.md` — luồng request, fallback, data model.
> - `open-sse/AGENTS.md` — quy ước của engine `open-sse/`.

---

## 0. Nguyên tắc

1. **Provider = registry + credential flow + (executor nếu upstream không chuẩn OpenAI) + UI hooks.**
2. **Proxy, round robin, account fallback, cooldown, model lock, combo, token refresh** đã có sẵn.
   Chỉ cần trả đúng dữ liệu/HTTP status để chúng hoạt động.
3. **Không thêm cron** nếu cơ chế hiện có đã làm việc đó (ví dụ: container tự rotate cookie).
4. **Không làm model fallback trong provider.** Model fallback thuộc combo của UltraRouter.
5. **Không trả secret ra client.** `apiKey`, `accessToken`, `refreshToken`, cookie… phải bị strip.
6. Chỉ thêm API/UI riêng khi provider có **vòng đời riêng** (Docker container, local process,
   tài nguyên cần create/delete ngoài DB).

---

## 1. Chọn loại provider

| Loại | `category` | `authType` | Executor | Credential flow |
|---|---|---|---|---|
| API key, OpenAI-compatible | `apikey` | `apikey` | Không (DefaultExecutor) | `POST /api/providers` |
| API key, upstream đặc biệt | `apikey` | `apikey` | Có | `POST /api/providers` |
| OAuth | `oauth` | `oauth` | Thường có | `/api/oauth/[provider]/*` |
| Cookie / web session | `webCookie` | `cookie` | Có | `POST /api/providers` hoặc `WebLoginButton` |
| Container/process riêng mỗi account | `oauth` hoặc `apikey` | `cookie`/`apikey` | Có | API lifecycle riêng + connection DB |
| Media-only (ảnh, TTS, STT…) | `apikey`/`freeTier` | `apikey` | Có thể | `POST /api/providers` + media page |

Ghi nhớ:

- `category` quyết định provider xuất hiện ở section nào trong dashboard
  (`oauth` → OAuth Providers, `apikey` → API Key, `webCookie` → web-cookie/API key, …).
- `authType` quyết định connection được lưu là `apikey`, `oauth` hay `cookie`.
- `serviceKinds` phải chứa `"llm"` nếu muốn provider xuất hiện trong danh sách LLM.

---

## 2. Checklist nhanh

- [ ] Tạo `open-sse/providers/registry/<id>.js`
- [ ] Đăng ký trong `open-sse/providers/registry/index.js`
- [ ] Khai báo `transport` đúng (base URL đầy đủ, format, auth, retry)
- [ ] Viết executor nếu upstream không theo chuẩn OpenAI
- [ ] Khai báo `models` seed
- [ ] Media: `serviceKinds` + `*Config` + adapter (nếu có ảnh/video/tts/stt) + catalog kind
- [ ] Xác định credential flow (`/api/providers`, OAuth, web login, lifecycle riêng)
- [ ] Không viết proxy riêng — dùng `proxyPoolId`
- [ ] Không viết round robin/fallback riêng — trả đúng status
- [ ] Nối UI: section, page, edit, test, models, round robin
- [ ] Strip secret khỏi response
- [ ] Test unit + baseline + build + manual
- [ ] Cập nhật docs/i18n

---

## 3. Registry — nơi khai báo provider

Tạo file:

```
open-sse/providers/registry/<id>.js
```

Ví dụ tối giản cho provider OpenAI-compatible:

```js
export default {
  id: "my-provider",
  priority: 200,
  alias: "mp",
  aliases: ["my-provider"],
  uiAlias: "mp",
  category: "apikey",
  authType: "apikey",
  serviceKinds: ["llm"],
  display: {
    name: "My Provider",
    icon: "bolt",
    color: "#3B82F6",
    textIcon: "MP",
    website: "https://example.com",
    notice: { apiKeyUrl: "https://example.com/keys" },
  },
  transport: {
    // Generic provider: baseUrl là URL chat completions ĐẦY ĐỦ.
    baseUrl: "https://api.example.com/v1/chat/completions",
    format: "openai",
    auth: { header: "Authorization", scheme: "bearer" },
    // retry tuỳ chọn; mặc định đã có 429/502/503/504
  },
  models: [
    { id: "my-model", name: "My Model" },
  ],
};
```

Các field quan trọng:

| Field | Ý nghĩa |
|---|---|
| `id` | ID duy nhất, dùng trong `provider/model` và DB. |
| `alias` / `aliases` / `uiAlias` | Alias ngắn; `PROVIDER_MODELS` keyed theo `alias || id`. |
| `category` | `oauth`, `apikey`, `webCookie`, `free`, `freeTier`. |
| `authType` | `apikey`, `oauth`, `cookie`. |
| `serviceKinds` | `["llm"]` cho chat; thêm `"image"`, `"tts"`, … nếu có. |
| `display` | Tên, icon, màu, website, notice. |
| `transport.baseUrl` | Với generic provider: URL chat completions đầy đủ. |
| `transport.format` | `openai` là dễ nhất; `claude`, `gemini`, … nếu upstream khác. |
| `transport.auth` | Header/scheme nếu không phải Bearer mặc định. |
| `transport.retry` | Ghi đè retry theo status nếu cần. |
| `transport.modelsFetcher` | Nếu muốn UI gợi ý model từ URL công khai. |
| `models` | Catalog seed; live list có thể thay thế sau. |
| `oauth` | Chỉ provider OAuth. |
| `hasOAuth`, `authModes`, `noAuth` | Cờ UI/auth. |
| `passthroughModels` | Cho phép model ngoài catalog. |
| `thinkingConfig`, `features` | Tuỳ chọn. |

Đăng ký:

```js
// open-sse/providers/registry/index.js
import p159 from "./my-provider.js";

export default [
  // ...
  p159,
];
```

Lưu ý: `registry/index.js` là **static import list**; thêm import + phần tử mảng.
`PROVIDER_MODELS` được derive tự động từ registry — **không sửa tay**
`open-sse/config/providerModels.js`.

Kiểm tra nhanh:

```bash
node -e "import('./open-sse/providers/registry/index.js').then(m=>console.log(m.default.find(x=>x.id==='my-provider')))"
```

---

## 4. Executor — chỉ khi upstream không chuẩn

Generic OpenAI-compatible **không cần executor**: `DefaultExecutor` xử lý.

Viết executor khi:

- URL/body/header không theo OpenAI.
- Cần refresh token/identity đặc biệt.
- Cần xử lý stream/protobuf/NDJSON đặc biệt.
- Cần gọi local process/container theo từng connection.
- Cần map lỗi upstream sang status chuẩn.

Khung tối thiểu:

```js
import { BaseExecutor } from "./base.js";

export class MyExecutor extends BaseExecutor {
  constructor() {
    super("my-provider", {
      id: "my-provider",
      baseUrl: "https://api.example.com/v1/chat/completions",
    });
  }

  buildUrl(model, stream, urlIndex, credentials) {
    // Ví dụ: baseUrl riêng từng connection
    const base = credentials?.providerSpecificData?.baseUrl || this.config.baseUrl;
    return base;
  }

  buildHeaders(credentials, stream = true) {
    return {
      "Content-Type": "application/json",
      Accept: stream ? "text/event-stream" : "application/json",
      // Không forward secret không cần thiết.
    };
  }
}
```

Đăng ký:

```js
// open-sse/executors/index.js
import { MyExecutor } from "./my-executor.js";

const executors = {
  // ...
  "my-provider": new MyExecutor(),
};
```

Các hook của `BaseExecutor`:

| Hook | Dùng khi |
|---|---|
| `getBaseUrls()` | Nhiều base URL fallback. |
| `buildUrl()` | URL đặc biệt / baseUrl theo connection. |
| `buildHeaders()` | Auth/header đặc biệt. |
| `transformRequest()` | Body khác chuẩn. |
| `execute()` | Cần kiểm soát toàn bộ request/stream. |
| `refreshCredentials()` | OAuth refresh. |
| `parseError()` | Map lỗi upstream. |
| `computeRetryDelay()` | Retry-After động. |

`BaseExecutor.execute()` đã lo: timeout kết nối, retry theo status, proxy, fallback URL,
stream response. **Đừng viết lại các phần này.**

### Lỗi và status

Executor phải trả về `Response` với HTTP status đúng:

| Status | Ý nghĩa | UltraRouter xử lý |
|---|---|---|
| 429 | rate limit/quota | backoff + fallback account |
| 401/402/403/404 | credential/model | cooldown + fallback account |
| 5xx/503 | upstream/container lỗi | cooldown ngắn + fallback |
| 400 | request/model không có trên account | `requestScoped`, **không fallback** |

Nếu container/process local chết, trả **503** thay vì throw để fallback account chạy.

---

## 5. Connection & credential

Bảng `providerConnections` (SQLite) lưu:

```
provider, authType, name, apiKey/accessToken/refreshToken, providerSpecificData, isActive, testStatus, ...
```

Cách tạo:

- **API key / cookie**: `POST /api/providers` (generic). Với `category: "webCookie"`,
  connection tự lưu `authType: "cookie"` và `apiKey` là cookie.
- **OAuth**: route `/api/oauth/[provider]/*` (device/PKCE/callback).
- **Lifecycle riêng** (Docker/process): tạo connection + tài nguyên trong cùng API của provider.

`providerSpecificData` dùng cho dữ liệu riêng:

```js
{
  baseUrl: "http://127.0.0.1:41001/openai/v1",
  proxyPoolId: "pp_xxx",        // proxy pool — xem mục 6
  refreshInterval: 1440,
  containerName: "ur-gwa-...",
  // ...
}
```

Quy tắc:

- Không trả `apiKey`, `accessToken`, `refreshToken`, `idToken`, cookie trong response.
  `src/lib/providerConnectionResponse.js` đã strip các field phổ biến; nếu thêm secret mới,
  thêm vào danh sách strip.
- Nếu provider sở hữu tài nguyên ngoài DB (Docker container, file, process), chặn
  `PUT/DELETE /api/providers/[id]` generic và route sang module lifecycle của provider
  (xem `gemini-web-api`).
- `isActive` là cờ routing; nếu tài nguyên ngoài cần stop/start, xử lý trong lifecycle.

---

## 6. Proxy pool — dùng lại, không tự viết

UltraRouter đã có chuỗi:

```
providerSpecificData.proxyPoolId
  → resolveConnectionProxyConfig()  (src/lib/network/connectionProxy.js)
  → chatCore proxyOptions
  → proxyAwareFetch()
```

Chỉ cần lưu `proxyPoolId` vào connection. UI đã có dropdown proxy trong
`ConnectionRow` / `EditConnectionModal` / `ConnectionsCard`.

Lưu ý:

- Pool `type: "http"` là proxy TCP thật (http/https; nếu cần SOCKS5, kiểm tra hỗ trợ của
  `undici`/`ProxyAgent` trước khi dùng).
- Pool `vercel`/`cloudflare`/`deno`/`netlify` là **relay URL rewrite**, không phải TCP proxy.
  Nếu upstream/container cần proxy TCP, chỉ cho chọn `type: "http"`.
- `strictProxy` đã được `proxyAwareFetch` tôn trọng.
- **Call local** (127.0.0.1, container nội bộ) không được đi qua proxy:
  - Executor có thể set `proxyOptions.bypassProxy = true` (đã hỗ trợ trong `proxyFetch.js`), hoặc
  - Dùng `undici.fetch` trực tiếp, tránh global `fetch` đã bị patch.
- Test: `docker inspect` thấy `HTTPS_PROXY`/`HTTP_PROXY`; log proxy thấy request; call local
  không xuất hiện trong proxy log.

---

## 7. Round robin & account fallback — dùng lại

### Chọn account

`src/sse/services/auth.js` `getProviderCredentials()` đọc:

```js
settings.providerStrategies[providerId] = {
  fallbackStrategy: "round-robin" | "fill-first",
  stickyRoundRobinLimit: 3,
}
```

- Mặc định `fill-first`: theo `priority`.
- `round-robin`: xoay theo `lastUsedAt`, giữ `stickyRoundRobinLimit` request rồi mới đổi.
- UI toggle đã có ở trang provider (`Round Robin` + `Sticky`).

### Fallback

`src/sse/handlers/chat.js` đã có vòng lặp:

```
getProviderCredentials → executor.execute → lỗi
  → markAccountUnavailable → shouldFallback → account kế tiếp
```

Không viết lại. Chỉ cần trả đúng status (mục 4).

- 429 → backoff + fallback.
- 401/402/403/404 → cooldown 2 phút + fallback.
- 5xx/503 → cooldown ngắn + fallback.
- 400 → `requestScoped`, không fallback (combo mới xử lý).
- Hết account → trả lỗi cuối.

**Không làm model fallback trong provider.** Dùng combo nếu cần đổi model.

---

## 8. Models

### Seed

Khai báo trong registry `models: [...]`. Đây là catalog ban đầu, không phải fallback.

### Live list

Thêm resolver vào `src/app/api/providers/[id]/models/route.js`:

```js
"my-provider": {
  customResolver: async (connection) => {
    const models = await fetchMyModels(connection);
    return { models, warning: null };
  },
},
```

- Có thể list theo từng connection hoặc union nhiều connection.
- Thêm provider vào `LIVE_MODEL_CATALOG_PROVIDERS` trong
  `src/app/(dashboard)/dashboard/providers/[id]/page.js` để UI fetch live.
- `withModelCapabilities()` sẽ bù `contextLength`/`isVL`/`isReasoning` nếu thiếu.
- Live list thay seed khi fetch thành công; nếu lỗi, UI giữ seed.
- Không tự đổi model khi account không có model; trả lỗi để fallback account/combo.

### Alias

`getModelsByProviderId()` map `provider id → alias` qua `PROVIDER_ID_TO_ALIAS`.
Model string dùng `alias/model` hoặc `id/model` đều được.

---

## 8b. Media provider (ảnh / video)

Chỉ khác chat ở adapter + core của modality; auth, proxy, round robin, fallback,
model lock vẫn dùng lại.

**Checklist:**

1. **Registry — media fields**
   - `serviceKinds` chứa kind thật sự có: `["llm", "image", "video"]`.
   - `imageConfig` / `videoConfig`: `{ baseUrl }` trỏ tới endpoint đầy đủ (hoặc base để adapter nối path).
   - Nếu media dùng chung model id với chat (như `gemini-web-api`): thêm
     `mediaModelKinds: ["image", "video"]`; `/v1/models/image|video` sẽ phát cùng danh sách,
     không cần model id riêng.
   - `PROVIDER_MEDIA` build tự động từ registry — không sửa tay.

2. **Adapter**
   - Image: `open-sse/handlers/imageProviders/<id>.js`, đăng ký ở `imageProviders/index.js`.
     Hook: `buildUrl`, `buildHeaders`, `buildBody`, `validate`, `normalize`
     (`createOpenAIAdapter(id)` cho upstream OpenAI-compatible).
   - Video: `open-sse/handlers/videoProviders/<id>.js`, đăng ký ở `videoProviders/index.js`.
     Hook: `buildRequest`, `transformResponse`, `validate`; async job thêm `encodeJobId`/`decodeJobId`.
     Không có adapter = shape xAI mặc định.
   - Container local: đặt `local: true` để core gọi `undici.fetch` và bỏ proxy;
     `noAuth: true` nếu không gửi auth header.
   - Output phải portable: ảnh `b64_json` nếu URL upstream cần cookie; video trả bytes qua content endpoint.
   - `validate()` trả 400 cho input không dùng được (remote URL khi chỉ nhận data URL, quá số lượng/kích thước);
     không im lặng bỏ field.

3. **Core — local fetch / validate / async job**
   - Dùng `imageGenerationCore.js` / `videoCore.js`; không tự viết HTTP client, timeout,
     refresh hay `sanitizeSecrets`.
   - Job async: id public opaque và mang account (`gwa_<base64url({c,j})>`), poll/content decode id;
     không chấp nhận id thô của upstream.
   - Không retry POST tạo job (có thể đã tạo job tính quota); chỉ retry sau refresh 401/403 như core.
   - Map status: 429 job bận/quota, 409 content chưa sẵn sàng, 502/503 container chết (để fallback),
     400 request sai (không fallback).
   - Capability theo build (như `/health` → `capabilities.inputImages`): cache câu trả lời definitive
     ngắn hạn, không cache lỗi probe; container cũ trả 400 "rebuild image" thay vì bỏ input.

4. **Catalog**
   - `/v1/models/{image|video|tts|stt}` lấy kind qua `KIND_SLUG_MAP` + `serviceKinds`/`mediaModelKinds`.
   - Kiểm tra `<alias>/<model>` xuất hiện đúng kind và không lẫn vào LLM khi không khai báo `"llm"`.

5. **Test**
   - Unit adapter: URL/header/body, validate, map lỗi, encode/decode job id.
   - Unit core/route: request thành công, fallback khi container chết, container cũ → 400, poll không cần header.
   - Vendor/container: Go test cho field mới + `go build ./...` nếu sửa vendor.
   - Manual: 1 text-only + 1 có ảnh tham chiếu thật (so hash/nội dung); video kiểm tra `ffprobe` đọc được MP4.

6. **Contract với client (skills)**
   - Video async phải giữ đúng shape tài liệu: create trả `request_id`; poll trả `status: pending|done|failed`
     và chỉ khi `done` mới có `video.url`; lỗi có `error{code,message}`. Không trả URL tương đối ở trạng thái chưa xong.
   - Image trả `b64_json` **và** `url` dạng `data:<mime>;base64,...`; nhận `image`/`images[]` dạng string hoặc `{url}`.
   - `/v1/models/info` phải khai báo `capabilities` (ít nhất `vision`) + limits/thinking levels, nếu không agent
     sẽ coi model là text-only và từ chối `read_image`.
   - Nếu upstream chỉ nhận vài giá trị (ví dụ video `16:9`/`9:16`), adapter phải chuẩn hoá trước khi gửi
     (ratio tường minh thắng `size`, 4:5 → 9:16, 1:1 → 16:9) và trả 400 rõ cho giá trị không parse được.

7. **Container image mặc định**
   - Nếu provider chạy container local và cần patch vendor, default image phải là bản publish từ repo
     (ví dụ `ghcr.io/<owner>/<name>:latest`) và UI/API pull bình thường.
   - Build từ source là tuỳ chọn/offline: npm CLI không bundle `vendor/`, nên cần git checkout hoặc
     `ULTRAROUTER_VENDOR_DIR`. Tag local (`ultrarouter/<name>:latest`) chỉ dùng khi người dùng bấm Build;
     lưu tag prefill vào instance thì card mới hiện Rebuild; pull tag local phải trả 400 rõ ràng.
   - Resolver vendor phải thử env override, git checkout và app root tuỳ chọn; settings cũ còn tag upstream
     hoặc local default cũ phải migrate khi đọc.

---

## 9. UI/UX — dùng lại template

### Danh sách provider

`src/app/(dashboard)/dashboard/providers/page.js` render theo `category`.
Nếu provider có `authType` khác category (ví dụ category `oauth` nhưng connection `cookie`),
cập nhật `dualAuthTypes()` để stats/toggle đếm đúng.

### Trang provider

`src/app/(dashboard)/dashboard/providers/[id]/page.js` đã có:

- Connections card / `ConnectionRow`: toggle, test, edit, delete, priority, proxy, cooldown.
- `EditConnectionModal` / `AddApiKeyModal` / `WebLoginButton`.
- Round Robin + Sticky.
- Models section (static/live).
- Custom headers, thinking, bulk import… nếu provider phù hợp.

Chỉ thay connections card khi provider có lifecycle riêng. Ví dụ `gemini-web-api`
dùng `GeminiWebApiCard` cho Docker; các phần còn lại (models, round robin, custom config)
vẫn dùng template.

### Icon & i18n

- Thêm alias icon nếu dùng logo có sẵn: `src/shared/utils/providerIcon.js`.
- Label mới thêm vào `public/i18n/literals/vi.json` (key = chuỗi tiếng Anh).

---

## 10. API & settings

- Generic connection: `/api/providers`, `/api/providers/[id]`.
- OAuth: `/api/oauth/[provider]/*`.
- Custom lifecycle: đặt dưới `/api/<provider>/...`. Mọi route `/api/*` đã được bảo vệ
  deny-by-default bởi `src/dashboardGuard.js`; nếu route điều khiển host (shell/Docker/file),
  thêm vào `LOCAL_ONLY_PATHS` để giới hạn localhost.
- Settings: thêm default vào `src/lib/db/repos/settingsRepo.js` nếu cần.
  `updateSettings` merge top-level; nested object nên có fallback trong code.
- Không thêm cron. Nếu cần task định kỳ, dùng pattern trong `initializeApp` /
  `backgroundTokenRefresh`: idempotent, `unref()`, fail-open.

---

## 11. Bảo mật

- Không log/return cookie, API key, token.
- Thêm secret mới vào strip list của `providerConnectionResponse.js`.
- Route điều khiển host (Docker, shell, file) phải được bảo vệ; cân nhắc local-only.
- Cookie/secret file test phải nằm trong `.gitignore`, `.dockerignore`, `.npmignore`.
- Docker socket = quyền root; cảnh báo trong UI.

---

## 12. Testing

### Unit

Thêm test vào `tests/unit/`:

- Parse/validate credential.
- Build URL/header.
- Map status lỗi.
- Proxy bypass cho call local.
- Model list/resolver.
- Lifecycle (create/edit/delete) với mock Docker/DB.

Chạy:

```bash
cd tests
npm install --legacy-peer-deps   # workaround lỗi peer resolver của npm với vitest
npx vitest run unit/<provider>
```

### Baseline registry

Sau khi sửa registry/alias:

```bash
node tests/__baseline__/verify-providers.mjs
node tests/__baseline__/verify-alias.mjs
node tests/__baseline__/verify-oauth-urls.mjs
node tests/__baseline__/verify-no-regression.mjs
```

Full suite không nhất thiết all-green trên checkout sạch; dùng baseline để phân biệt
regression với known-fails.

### Build

```bash
npm run build
```

### Manual matrix

| # | Case | Kỳ vọng |
|---|---|---|
| 1 | Provider xuất hiện đúng section | OAuth/API Key/Web Cookie |
| 2 | Add connection | Lưu đúng `authType`, secret bị strip |
| 3 | Test connection | `testStatus` đúng, lỗi hiển thị |
| 4 | Chat non-stream + stream | Nội dung đúng format |
| 5 | Proxy pool | Request đi qua proxy; call local không qua proxy |
| 6 | Round Robin | Xoay account theo sticky |
| 7 | Fallback | 429/401/5xx → account kế; 400 → không fallback |
| 8 | Models | Seed hiển thị; live list thay khi có |
| 9 | Toggle/disable | `isActive` đúng; tài nguyên ngoài stop/start nếu có |
| 10 | Delete | Connection + tài nguyên ngoài sạch |
| 11 | Restart UltraRouter | Không trùng tài nguyên, state reconcile |
| 12 | Windows + Linux/WSL | Cùng hành vi |

Với provider thật, test thêm bằng credential thật; với container/process, test cả
`/health` và một chat request ngắn.

---

## 13. Lỗi thường gặp

| Lỗi | Nguyên nhân / cách tránh |
|---|---|
| Provider không hiện | Thiếu `serviceKinds: ["llm"]`, `hidden`, hoặc category sai. |
| Stats/toggle sai | `category` khác `authType` nhưng chưa cập nhật `dualAuthTypes`. |
| Model không resolve | Sai `alias`; `PROVIDER_MODELS` keyed theo alias. |
| 400 không fallback | Đúng thiết kế (`requestScoped`); dùng combo nếu cần đổi model. |
| Proxy không áp | Chưa lưu `proxyPoolId`, pool inactive, hoặc là relay pool. |
| Call local đi qua proxy | Thiếu `bypassProxy`/direct fetch. |
| Secret lộ | Chưa strip trong `providerConnectionResponse.js`. |
| UI trùng lặp | Tự viết lại card/row thay vì dùng `ConnectionRow`/`ConnectionsCard`. |
| Container “healthy” nhưng chat 400 | `/health` lên trước khi session init; chờ `/models` non-empty. |
| Đổi cookie không có tác dụng | Recreate container hoặc dùng cơ chế update của provider. |
| Image update làm hỏng | Không auto update; pull/update có kiểm soát, test lại. |
| Cron trùng | Đã có scheduler; không thêm cron mới. |

---

## 14. Tham chiếu: `gemini-web-api`

Đây là ví dụ provider **container riêng mỗi account**, tận dụng toàn bộ cơ chế có sẵn:

| Thành phần | File |
|---|---|
| Registry | `open-sse/providers/registry/gemini-web-api.js` |
| Executor | `open-sse/executors/gemini-web-api.js` |
| Media adapters | `open-sse/handlers/imageProviders/gemini-web-api.js`, `open-sse/handlers/videoProviders/gemini-web-api.js` |
| Capability `/health` | `src/lib/geminiWebApi/health.js` |
| Proxy bypass | `open-sse/utils/proxyFetch.js` (`bypassProxy`) |
| Docker lifecycle | `src/lib/geminiWebApi/` |
| API lifecycle | `src/app/api/gemini-web-api/` |
| UI | `src/app/(dashboard)/dashboard/providers/[id]/GeminiWebApiCard.js` |
| Models live | `src/app/api/providers/[id]/models/route.js` |
| Round robin | dùng `providerStrategies` có sẵn |
| Fallback | dùng `chat.js` + `markAccountUnavailable` có sẵn |

Nó **không** tự viết proxy, round robin, fallback, cooldown hay cron rotate.

Media dùng chung model id chat qua `mediaModelKinds`; ảnh/video nhận `images` là data URL
và kiểm tra `capabilities.inputImages` trước khi forward (container cũ → 400 rebuild image).

---

## 15. Checklist cuối

### Bắt buộc
- [ ] Registry entry đúng field, đúng `category`/`authType`/`serviceKinds`
- [ ] Đăng ký `registry/index.js`
- [ ] Transport/base URL/format/auth đúng
- [ ] Executor (nếu cần) + đăng ký `executors/index.js`
- [ ] Models seed
- [ ] Credential flow hoạt động
- [ ] Secret bị strip khỏi response
- [ ] Proxy dùng `proxyPoolId`, không tự viết
- [ ] Call local bypass proxy
- [ ] Round robin dùng `providerStrategies`
- [ ] Fallback trả đúng status
- [ ] UI dùng template, không duplicate
- [ ] i18n/icon
- [ ] Unit test + baseline + build
- [ ] Manual matrix Windows/Linux
- [ ] Docs cập nhật

### Chỉ khi provider có tài nguyên ngoài DB
- [ ] API lifecycle create/edit/delete
- [ ] Chặn generic PUT/DELETE hoặc route sang lifecycle
- [ ] Reconcile/cleanup orphan
- [ ] Cảnh báo quyền (Docker socket/root)
- [ ] Test container/process chết → fallback account
