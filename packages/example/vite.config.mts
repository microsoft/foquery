import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

import path from "path";

export default defineConfig(({ mode }) => {
  const port = process.env.FOQUERY_EXAMPLE_PORT;
  const development = mode !== "production";
  const foqueryEntry = development
    ? "../foquery/src/index.development.ts"
    : "../foquery/src/index.ts";
  const foqueryReactEntry = development
    ? "../foquery-react/src/index.development.ts"
    : "../foquery-react/src/index.ts";

  return {
    // Each origin runs a separate Vite instance with its own optimizer and process lock.
    cacheDir: port ? `node_modules/.vite-${port}` : undefined,
    plugins: [react()],
    resolve: {
      alias: {
        "foquery/iframe": path.resolve(
          import.meta.dirname,
          development ? "../foquery/src/iframe.development.ts" : "../foquery/src/iframe.ts",
        ),
        "foquery/devtools": path.resolve(import.meta.dirname, "../foquery/src/devtools.ts"),
        foquery: path.resolve(import.meta.dirname, foqueryEntry),
        "foquery-react/iframe": path.resolve(
          import.meta.dirname,
          development
            ? "../foquery-react/src/iframe.development.tsx"
            : "../foquery-react/src/iframe.tsx",
        ),
        "foquery-react": path.resolve(import.meta.dirname, foqueryReactEntry),
      },
    },
  };
});
