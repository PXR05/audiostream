import { t } from "elysia";

export const API_MAJOR_VERSION = "v1" as const;
export const CONTRACT_VERSION = "1.0.0" as const;
export const SUPPORTED_API_VERSIONS = ["v1"] as const;

export const API_VERSION_HEADER = "x-api-version" as const;
export const CONTRACT_VERSION_HEADER = "x-audiostream-contract-version" as const;

export const healthResponse = t.Object({
  status: t.Literal("ok"),
  timestamp: t.String(),
  apiVersion: t.String(),
  contractVersion: t.String(),
  supportedVersions: t.Array(t.String()),
});
