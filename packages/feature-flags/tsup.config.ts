import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  // The Nakama half is TypeScript that a Nakama server compiles with its own modules.
  onSuccess: "bun run build:nakama",
});
