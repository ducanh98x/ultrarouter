# Plan — Combo picker dùng live catalog cho mọi provider

Trạng thái: đã triển khai (2026-12-10)
Phạm vi: `ModelSelectModal` (Combo picker, Judge picker, System One router picker,
Vision/Audio adapter) + test hồi quy + release v0.7.2.

## 1. Hiện tượng

- Thêm provider **CommandCode** (`passthroughModels: true`) và dùng bình thường được
  `cmc/deepseek/deepseek-v4.1-flash`.
- Tạo combo `combo-deepseek-v4.1-flash` thì picker **không tìm thấy**
  `cmc/deepseek/deepseek-v4.1-flash` để thêm vào combo.
- Model này chỉ có trong catalog sống của vendor
  (`GET https://api.commandcode.ai/provider/v1/models?view=client`), không có trong
  registry tĩnh (`open-sse/providers/registry/commandcode.js` chỉ có
  `deepseek/deepseek-v4-pro`, `deepseek/deepseek-v4-flash`).

## 2. Nguyên nhân gốc

- `src/shared/components/ModelSelectModal.js` giữ **bản sao** logic gom model theo
  provider. Nhánh `providerInfo.passthroughModels` chỉ đọc
  `getModelsByProviderId(providerId)` (registry tĩnh).
- `src/shared/utils/selectableModels.js` (`buildModelGroups`) đã merge live catalog
  (`liveModels[providerId]`) nhưng chỉ dùng cho CLI-tool cards / "Add All Active
  Models" — đúng như comment "kept in sync by hand".
- Hệ quả: mọi provider passthrough **có live catalog** đều bị thiếu model live-only
  trong Combo; CommandCode chỉ là trường hợp lộ ra rõ nhất.

## 3. Hướng khắc phục

Xoá bản sao logic grouping trong `ModelSelectModal`, cho picker gọi thẳng
`buildModelGroups()` với đủ `connections`, `allConnections`, `kindFilter`,
`modelAliases`, `providerNodes`, `customModels`, `disabledModels`, `liveModels`
(`cursor`, `cline`, `clinepass`, `zed`, `claude`, `commandcode`) và `providers`.

Điều này biến picker thành **một nguồn dữ liệu duy nhất** với các nơi khác, nên:

- Provider passthrough có live catalog → hiện đủ model live.
- Provider không có live catalog → vẫn dùng danh sách tĩnh như cũ.
- Live fetch lỗi/rỗng → fallback static (không mất model).
- Bộ lọc disabled models, enabledModels, provider bị deactivate, no-auth provider,
  compatible node giữ nguyên hành vi vì tất cả nằm trong `buildModelGroups`.

## 4. Các bước triển khai

- [x] 1. Thay memo `groupedModels` trong `ModelSelectModal` bằng lời gọi
      `buildModelGroups({ ... })`; xoá `PROVIDER_ORDER` và các import chỉ dùng cho
      bản sao logic (`getModelsByProviderId`, `getModelKind`,
      `isOpenAICompatibleProvider`, `isAnthropicCompatibleProvider`,
      `getProviderAlias`, `NO_AUTH_PROVIDER_IDS`, `liveModelCaps`,
      `getDeactivatedProviderIds`, `applyQoderModelNames`).
- [x] 2. Giữ nguyên `LIVE_CATALOG_PROVIDERS`, các hook `useLiveProviderModels` và
      map `liveModels` để picker vẫn fetch catalog theo từng connection.
- [x] 3. Cập nhật `tests/unit/model-select-deactivated-provider.test.js` sang kiến
      trúc mới (uỷ quyền cho `buildModelGroups` + test chức năng provider bị
      deactivate/đang active), thay vì assert chuỗi nội bộ đã bị xoá.
- [x] 4. Thêm `tests/unit/combo-picker-commandcode-live.test.js`:
      - model live-only `deepseek/deepseek-v4.1-flash` xuất hiện với value
        `cmc/deepseek/deepseek-v4.1-flash`;
      - live catalog thay danh sách tĩnh khi có dữ liệu, fallback static khi rỗng;
      - caps của row live đi qua picker;
      - `parseModel("cmc/deepseek/deepseek-v4.1-flash")` route đúng về provider
        `commandcode` và model `deepseek/deepseek-v4.1-flash` (id nhiều dấu `/`);
      - source guard: modal import `buildModelGroups`, không còn nhánh
        `providerInfo.passthroughModels`, có truyền `commandcode: commandcodeModels`.
- [x] 5. Chạy test unit cho toàn bộ khu vực bị ảnh hưởng.
- [x] 6. Test end-to-end thật: dev server + `DATA_DIR` tạm + seed connection
      CommandCode + thao tác trên `/dashboard/combos` bằng browser:
      Create Combo → Add Model → search `deepseek-v4.1-flash` → chọn model →
      Create → kiểm tra `GET /api/combos`.
- [x] 7. Cập nhật `CHANGELOG.md`, bump version `0.7.1 → 0.7.2`
      (`package.json`, `package-lock.json`, `cli/package.json`), commit.

## 5. Acceptance criteria

1. Combo picker hiện `cmc/deepseek/deepseek-v4.1-flash` khi connection CommandCode
   đang active và vendor catalog trả model đó.
2. Chọn model trong picker thêm đúng value `cmc/deepseek/deepseek-v4.1-flash`.
3. `POST /api/combos` lưu combo với đúng model id trên.
4. Không đổi hành vi với provider không có live catalog; live lỗi vẫn fallback tĩnh.
5. Provider bị deactivate vẫn bị ẩn; provider active vẫn hiện.
6. Không còn bản sao logic grouping trong `ModelSelectModal` (chỉ còn
   `selectableModels.buildModelGroups`).

## 6. Test checklist

| Hạng mục | Lệnh / cách kiểm |
|---|---|
| Unit liên quan | `npx vitest run --config tests/vitest.config.js tests/unit/combo-picker-commandcode-live.test.js tests/unit/commandcode-live-models.test.js tests/unit/model-select-deactivated-provider.test.js tests/unit/model-select-noauth-search.test.js tests/unit/kenari-deepseek-vision-zed-modal.test.js tests/unit/cli-tools-add-all-active-models.test.js` |
| Test cũ fail sẵn | Đã stash thay đổi và chạy lại `combo-autoswitch`, `claude-header-forwarding` để xác nhận fail có sẵn ở HEAD |
| E2E UI | `DATA_DIR=<temp> npx next dev --port 20199`, seed connection `commandcode`, mở `/dashboard/combos`, tạo combo, kiểm `GET /api/combos` |

## 7. Ghi chú cho provider live-catalog mới

Thêm provider vào `LIVE_CATALOG_PROVIDERS` là đủ cho phần connection id, nhưng vẫn
cần thêm 1 hook `useLiveProviderModels` + 1 dòng trong map `liveModels` của
`ModelSelectModal`. Phần merge model thì không phải sửa nữa.
