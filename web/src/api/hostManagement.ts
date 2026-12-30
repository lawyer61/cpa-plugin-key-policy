import type { AxiosInstance } from "axios";

const V8 = "/v8/management";
const V0 = "/v0/management";

// Cache per authenticated client, not across login or origin changes.
// Use a known read-only route: a missing provider config also returns 404
// on v8, but is not a reason to fall back to the legacy API.
const versions = new WeakMap<AxiosInstance, Promise<boolean>>();

function supportsV8(client: AxiosInstance): Promise<boolean> {
  const cached = versions.get(client);
  if (cached) return cached;
  const probe = client.get<{ plugins: unknown[] }>(V8 + "/plugins").then(
    ({ data }) => {
      if (!Array.isArray(data?.plugins)) throw new Error("Invalid CPA management response");
      return true;
    },
    (error: unknown) => {
      if (httpStatus(error) === 404) return false;
      throw error;
    },
  );
  versions.set(client, probe);
  return probe;
}

export function httpStatus(error: unknown): number | undefined {
  return (error as { response?: { status?: number } } | null)?.response?.status;
}

export async function hostManagementGet<T = unknown>(
  client: AxiosInstance, v8Path: string, v0Path: string, params?: Record<string, string>,
) {
  const v8 = await supportsV8(client);
  return client.get<T>(v8 ? V8 + v8Path : V0 + v0Path, params ? { params } : undefined);
}
