import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createApp } from "../../src/app";
import { CONTRACT_SCHEMAS } from "../../src/contract/schemas";
import { API_MAJOR_VERSION, CONTRACT_VERSION } from "../../src/contract/version";

const SPEC_PATH = path.resolve(
  import.meta.dir,
  "../../contracts/v1/openapi.json",
);

function normalizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(normalizeSchemaNode);
  }
  if (node && typeof node === "object") {
    const record = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(record)) {
      if (key === "$schema" || key === "$id") continue;
      if (key === "additionalProperties" && value === false) continue;
      out[key] = normalizeSchemaNode(value);
    }

    if (out.type === "Date") {
      out.type = "string";
      out.format = "date-time";
    }
    if (out.type === "File") {
      out.type = "string";
      out.format = "binary";
    }
    if (
      out.patternProperties &&
      typeof out.patternProperties === "object" &&
      !Array.isArray(out.patternProperties)
    ) {
      const firstPatternSchema = Object.values(
        out.patternProperties as Record<string, unknown>,
      )[0];
      if (out.additionalProperties === undefined && firstPatternSchema) {
        out.additionalProperties = firstPatternSchema;
      }
      delete out.patternProperties;
    }
    if (
      out.content &&
      typeof out.content === "object" &&
      !Array.isArray(out.content) &&
      Object.values(out.content as Record<string, unknown>).some(
        (v) => !v || typeof v !== "object",
      )
    ) {
      delete out.content;
      if (!out.description) {
        out.description = "No Content";
      }
    }
    if ("const" in out) {
      const value = out.const;
      delete out.const;
      if (out.type === undefined) {
        if (typeof value === "string") out.type = "string";
        else if (typeof value === "number") out.type = "number";
        else if (typeof value === "boolean") out.type = "boolean";
      }
      out.enum = [value];
    }

    if (Array.isArray(out.anyOf)) {
      const isNullEntry = (entry: unknown) =>
        Boolean(
          entry &&
            typeof entry === "object" &&
            (entry as Record<string, unknown>).type === "null" &&
            Object.keys(entry).length === 1,
        );

      const hasNull = out.anyOf.some(isNullEntry);
      const nonNull = out.anyOf.filter((entry) => !isNullEntry(entry));

      const isDateAnyOf =
        nonNull.length > 1 &&
        nonNull.some(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            (entry as Record<string, unknown>).type === "string" &&
            (entry as Record<string, unknown>).format === "date-time",
        ) &&
        nonNull.every(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            (((entry as Record<string, unknown>).type === "string" &&
              ((entry as Record<string, unknown>).format === "date-time" ||
                (entry as Record<string, unknown>).format === "date")) ||
              (entry as Record<string, unknown>).type === "number"),
        );

      if (isDateAnyOf) {
        const collapsed: Record<string, unknown> = {
          type: "string",
          format: "date-time",
        };
        if (hasNull) {
          collapsed.nullable = true;
        }
        return collapsed;
      }

      if (nonNull.length === 1 && nonNull[0] && typeof nonNull[0] === "object") {
        const merged = { ...(nonNull[0] as Record<string, unknown>) };
        if (hasNull) {
          merged.nullable = true;
        }
        return merged;
      }

      if (
        nonNull.length > 1 &&
        nonNull.every(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            (entry as Record<string, unknown>).type === "string" &&
            Array.isArray((entry as Record<string, unknown>).enum) &&
            (entry as Record<string, unknown>).enum!.length === 1,
        )
      ) {
        const values = nonNull.map(
          (entry) => ((entry as Record<string, unknown>).enum as unknown[])[0],
        );
        const collapsed: Record<string, unknown> = {
          type: "string",
          enum: values,
        };
        if (hasNull) {
          collapsed.nullable = true;
        }
        return collapsed;
      }

      if (hasNull) {
        out.anyOf = nonNull;
        out.nullable = true;
      }
    }

    return out;
  }
  return node;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

export async function generateOpenApiSpec(): Promise<string> {
  const app = createApp();
  const res = await app.handle(new Request("http://localhost/openapi/json"));
  if (!res.ok) {
    throw new Error(`Failed to fetch /openapi/json: HTTP ${res.status}`);
  }

  const rawSpec = (await res.json()) as Record<string, unknown>;
  const existingComponents =
    (rawSpec.components as Record<string, unknown> | undefined) ?? {};
  const existingSchemas =
    (existingComponents.schemas as Record<string, unknown> | undefined) ?? {};

  const namedSchemas: Record<string, unknown> = { ...existingSchemas };
  for (const [name, schema] of Object.entries(CONTRACT_SCHEMAS)) {
    const plain = JSON.parse(JSON.stringify(schema));
    namedSchemas[name] = normalizeSchemaNode(plain);
  }

  const rawPaths =
    (rawSpec.paths as Record<string, unknown> | undefined) ?? {};
  const filteredPaths: Record<string, unknown> = {};
  const httpMethods = new Set([
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "head",
    "options",
  ]);
  for (const [routePath, pathItem] of Object.entries(rawPaths)) {
    if (
      routePath === "/health" ||
      routePath === `/${API_MAJOR_VERSION}` ||
      routePath.startsWith(`/${API_MAJOR_VERSION}/`)
    ) {
      if (pathItem && typeof pathItem === "object") {
        const normalizedPathItem = { ...(pathItem as Record<string, unknown>) };
        for (const method of Object.keys(normalizedPathItem)) {
          if (!httpMethods.has(method)) continue;
          const op = normalizedPathItem[method];
          if (op && typeof op === "object") {
            const opRecord = { ...(op as Record<string, unknown>) };
            if (
              !opRecord.responses ||
              typeof opRecord.responses !== "object" ||
              Object.keys(opRecord.responses as Record<string, unknown>).length === 0
            ) {
              opRecord.responses = { "200": { description: "OK" } };
            }
            normalizedPathItem[method] = opRecord;
          }
        }
        filteredPaths[routePath] = normalizedPathItem;
      } else {
        filteredPaths[routePath] = pathItem;
      }
    }
  }

  const info = {
    ...(rawSpec.info as Record<string, unknown> | undefined),
    title: "AudioStream API",
    version: CONTRACT_VERSION,
    "x-api-version": API_MAJOR_VERSION,
    "x-contract-version": CONTRACT_VERSION,
  };

  const normalized = normalizeSchemaNode({
    ...rawSpec,
    openapi: "3.0.3",
    info,
    paths: filteredPaths,
    components: {
      ...existingComponents,
      schemas: namedSchemas,
    },
  });

  return `${JSON.stringify(sortKeys(normalized), null, 2)}\n`;
}

async function main() {
  const isCheck = process.argv.includes("--check");
  const specText = await generateOpenApiSpec();

  if (isCheck) {
    let existing = "";
    try {
      existing = await readFile(SPEC_PATH, "utf8");
    } catch {
      console.error(`Contract spec not found at ${SPEC_PATH}. Run 'bun run contract:export'.`);
      process.exit(1);
    }

    if (existing !== specText) {
      console.error(
        `Contract drift detected in ${SPEC_PATH}. Run 'bun run contract:export' to update it.`,
      );
      process.exit(1);
    }

    console.log(`Contract spec is up to date (${SPEC_PATH}).`);
    return;
  }

  await mkdir(path.dirname(SPEC_PATH), { recursive: true });
  await writeFile(SPEC_PATH, specText, "utf8");
  console.log(`Exported OpenAPI contract to ${SPEC_PATH}`);
}

if (import.meta.main) {
  await main();
}
