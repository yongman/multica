import { defineConfig } from "vitest/config";
import path from "node:path";

// Mobile vitest is intentionally minimal — Node environment only, scoped to
// pure-function helpers in `lib/` and headless data-layer logic in `data/`
// (query-key + cache-patch functions that take a QueryClient but touch no
// DOM / RN native modules). We don't ship jsdom or RN test renderers here
// because the app runs on Hermes / native shims and any DOM-shaped runner
// would be a lie. Tests that need RN component rendering would need a
// separate jest+react-native-testing-library track; for now we keep this
// lane for helpers, serializers, and cache updaters only. Data-layer tests
// must mock `@/data/api` so the native fetch chain never loads.
//
// Co-located test files (foo.ts + foo.test.ts) match how the rest of the
// monorepo organises vitest suites.
// The run cancel button, inbox and timeline list have headless
// callback/prop tests with native modules mocked; these do not verify
// native rendering.
// App configuration tests also run here to cover native prebuild options
// across environment variants without loading React Native.
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
  test: {
    environment: "node",
    globals: true,
    include: [
      "app.config.test.ts",
      "lib/**/*.test.ts",
      "data/**/*.test.ts",
      "components/issue/run-*.test.ts",
      "components/inbox/inbox-screen.test.ts",
      "components/inbox/inbox-row.test.ts",
      "components/issue/timeline-list.test.ts",
      "components/issue/attribute-row.test.ts",
      "components/issue/issue-row.test.ts",
      "components/issue/comment-card.test.ts",
      "components/issue/pickers/assignee-picker-body.test.ts",
      "components/issue/pickers/mention-picker-body.test.ts",
      "components/issue/new-issue-form.test.ts",
      "components/project/project-info.test.ts",
      "components/chat/chat-message-list.test.ts",
      "components/chat/message-long-press.test.ts",
      "components/composer/message-composer.test.ts",
      "components/auth/task-push-bridge.test.ts",
    ],
    passWithNoTests: true,
  },
});
