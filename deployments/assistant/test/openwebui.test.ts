import { describe, expect, it } from "bun:test";
import type { InfisicalClient, SecretEntry } from "../src/auth/infisical.ts";
import { isTemporaryChat, OpenwebuiDirectory } from "../src/auth/openwebui.ts";

class FakeClient implements InfisicalClient {
  paths: Record<string, SecretEntry[]> = {};
  error: Error | undefined;

  async listSecrets(secretPath = "/"): Promise<SecretEntry[]> {
    if (this.error) throw this.error;
    return this.paths[secretPath] ?? [];
  }
}

function client(): FakeClient {
  const fake = new FakeClient();
  fake.paths = {
    "/": [{ name: "owui-key", value: "shared-owui-key-0123456789" }, { name: "Ray", value: "key-ray-0123456789" }],
    "/owui-mapping": [
      { name: "Ray@Example.com", value: "Ray" },
      { name: "broken@example.com", value: "../evil" },
      { name: "empty", value: "" },
    ],
  };
  return fake;
}

describe("isTemporaryChat", () => {
  it("recognizes temporary and legacy local chat ids", () => {
    expect(isTemporaryChat("temporary:abc:1234")).toBe(true);
    expect(isTemporaryChat("local:xyz")).toBe(true);
    expect(isTemporaryChat("d4f1c1e0-1234-4567-89ab-1234567890ab")).toBe(false);
    expect(isTemporaryChat("")).toBe(false);
    expect(isTemporaryChat(null)).toBe(false);
  });
});

describe("OpenwebuiDirectory", () => {
  it("loads the shared key and case-insensitive email mappings", async () => {
    const directory = new OpenwebuiDirectory(client(), 60_000);
    expect(directory.ready).toBe(false);

    expect(await directory.refresh()).toBe(1);
    expect(directory.ready).toBe(true);
    expect(directory.isSharedKey("shared-owui-key-0123456789")).toBe(true);
    expect(directory.isSharedKey("key-ray-0123456789")).toBe(false);
    expect(directory.isSharedKey("")).toBe(false);
    expect(directory.userForEmail("ray@example.com")).toBe("Ray");
    expect(directory.userForEmail(" RAY@EXAMPLE.COM ")).toBe("Ray");
    expect(directory.userForEmail("broken@example.com")).toBeNull();
    expect(directory.userForEmail("unknown@example.com")).toBeNull();
  });

  it("keeps the last good key and mappings on failed or empty refresh", async () => {
    const fake = client();
    const directory = new OpenwebuiDirectory(fake, 60_000);
    await directory.refresh();

    fake.error = new Error("network down");
    await expect(directory.refresh()).rejects.toThrow("network down");
    expect(directory.isSharedKey("shared-owui-key-0123456789")).toBe(true);
    expect(directory.userForEmail("ray@example.com")).toBe("Ray");

    fake.error = undefined;
    fake.paths["/"] = [{ name: "Ray", value: "key-ray-0123456789" }];
    await expect(directory.refresh()).rejects.toThrow("no owui-key");
    expect(directory.userForEmail("ray@example.com")).toBe("Ray");

    fake.paths["/"] = [{ name: "owui-key", value: "shared-owui-key-0123456789" }];
    fake.paths["/owui-mapping"] = [];
    await expect(directory.refresh()).rejects.toThrow("no usable mappings");
    expect(directory.userForEmail("ray@example.com")).toBe("Ray");
  });

  it("stays not ready when nothing is configured", async () => {
    const directory = new OpenwebuiDirectory(new FakeClient(), 60_000);
    await expect(directory.refresh()).rejects.toThrow();
    expect(directory.ready).toBe(false);
  });
});
