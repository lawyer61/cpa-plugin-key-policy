import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "./client";
import { fetchCredentialDescriptors } from "./mappings";
import { fetchCatalog } from "./models";

vi.mock("./client", () => ({
  apiClient: vi.fn(),
  pluginPath: (path: string) => "/v0/management/plugins/cpa-key-policy" + path,
}));

const OAuthFile = {
  name: "team.json",
  id: "team.json",
  provider: "codex",
  id_token: { plan_type: "team" },
};
const code = (status: number) => ({ response: { status } });

describe("CPA host management migration", () => {
  const get = vi.fn();
  const post = vi.fn();
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(apiClient).mockReturnValue({ get, post } as never);
  });

  it("uses v8 credentials, definitions and upstream groups, but preserves the plugin catalog route", async () => {
    get.mockImplementation(async (path: string) => {
      switch (path) {
        case "/v8/management/plugins": return { data: { plugins: [] } };
        case "/v8/management/credentials": return { data: { files: [OAuthFile] } };
        case "/v8/management/credentials/models": return { data: { models: [{ id: "gpt-team" }] } };
        case "/v8/management/routing/model-definitions/claude": return { data: { models: ["claude-model"] } };
        case "/v8/management/routing/model-definitions/vertex": return { data: { models: ["unconfigured-vertex"] } };
        case "/v8/management/config/api-keys/claude": return { data: [{ keys: [{ "api-key": "fake" }] }] };
        case "/v8/management/config/api-keys/vertex": return { data: [{ keys: [] }] };
        case "/v8/management/config/api-keys/openai-compatibility":
          return { data: [{ name: "relay", keys: [], models: [{ name: "relay-model" }] }] };
        default: throw code(404);
      }
    });
    post.mockResolvedValue({ data: { entries: [{ provider: "codex", group: "team", models: ["gpt-team"] }] } });
    expect(await fetchCatalog()).toEqual([
      { provider: "claude", model: "claude-model" },
      { provider: "codex", group: "team", model: "gpt-team" },
      { provider: "relay", model: "relay-model" },
    ]);
    expect(get.mock.calls.filter(([path]) => path === "/v8/management/plugins")).toHaveLength(1);
    expect(get.mock.calls.every(([path]) => path.startsWith("/v8/management/"))).toBe(true);
    expect(get).toHaveBeenCalledWith("/v8/management/credentials/models", { params: { name: "team.json" } });
    expect(post).toHaveBeenCalledWith("/v0/management/plugins/cpa-key-policy/catalog", {
      credentials: [{ id: "team.json", provider: "codex", attributes: { plan_type: "team" }, models: ["gpt-team"] }],
    });
  });

  it("keeps legacy descriptors and configured-provider model discovery on older CPA", async () => {
    get.mockImplementation(async (path: string) => {
      switch (path) {
        case "/v0/management/auth-files": return { data: { files: [OAuthFile] } };
        case "/v0/management/auth-files/models": return { data: { models: ["gpt-team"] } };
        case "/v0/management/openai-compatibility":
          return { data: { "openai-compatibility": [{ name: "relay", models: ["relay-model"] }] } };
        case "/v0/management/gemini-api-key": return { data: { "gemini-api-key": [{ "api-key": "fake" }] } };
        case "/v0/management/model-definitions/gemini": return { data: { models: ["gemini-model"] } };
        default: throw code(404);
      }
    });
    post.mockRejectedValue(code(404));
    expect(await fetchCredentialDescriptors()).toEqual([
      { id: "team.json", provider: "codex", attributes: { plan_type: "team" } },
    ]);
    expect(await fetchCatalog()).toEqual([
      { provider: "codex", group: "team", model: "gpt-team" },
      { provider: "gemini", model: "gemini-model" },
      { provider: "relay", model: "relay-model" },
    ]);
  });

  it.each([401, 403, 503])("does not fall back on a v8 probe failure (%d)", async (status) => {
    get.mockRejectedValue(code(status));
    await expect(fetchCredentialDescriptors()).rejects.toEqual(code(status));
    expect(get.mock.calls.map(([path]) => path)).toEqual(["/v8/management/plugins"]);
  });
});
