import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    // テストが実ユーザーのデータディレクトリや鍵に触れないよう、各テストで一時ディレクトリを使う
    restoreMocks: true,
  },
});
