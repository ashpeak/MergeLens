import { defineConfig } from "vitest/config";
import ts from "typescript";

/** Standalone React render tests without changing root tooling or Next builds. */
export default defineConfig({
  plugins: [{
    name: "mergelens-ui-test-tsx-transform",
    enforce: "pre",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").includes("/apps/web/src/") || !id.endsWith(".tsx")) {
        return null;
      }
      return {
        code: ts.transpileModule(code, {
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022
          },
          fileName: id
        }).outputText,
        map: null
      };
    }
  }],
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    environment: "node"
  }
});
