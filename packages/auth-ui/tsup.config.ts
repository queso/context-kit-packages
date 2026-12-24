import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    client: "src/client.ts",
    cli: "src/cli.ts",
  },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  external: ["react", "next", "@context-kit/auth"],
  plugins: [
    {
      // esbuild drops the "use client" line of each source file when it bundles.
      // Without it a Server Component that imports this package, such as a
      // scaffolded page.tsx, fails on React.createContext. It goes on the first
      // line, with no line break, so the source map's line numbers stay right.
      name: "use-client",
      renderChunk(code, chunk) {
        if (chunk.type !== "chunk" || /[\\/]cli\.js$/.test(chunk.path)) return;
        return { code: `"use client";${code}`, map: chunk.map };
      },
    },
  ],
});
