import { defineConfig } from "vite";
import { resolve } from "path";
import { copyFileSync } from "fs";

export default defineConfig({
  root: "src",
  base: "./",
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    modulePreload: false,
    rolldownOptions: {
      input: {
        devtools: resolve(import.meta.dirname, "src/devtools.html"),
        panel: resolve(import.meta.dirname, "src/panel.html"),
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name].[ext]",
      },
    },
  },
  plugins: [
    {
      name: "copy-manifest",
      closeBundle() {
        copyFileSync(
          resolve(import.meta.dirname, "src/manifest.json"),
          resolve(import.meta.dirname, "dist/manifest.json"),
        );
      },
    },
  ],
});
