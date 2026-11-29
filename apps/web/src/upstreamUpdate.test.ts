import { describe, expect, it } from "vite-plus/test";

import { isNewerRelease } from "./upstreamUpdate";

describe("isNewerRelease", () => {
  it("is true only for a strictly newer stable version", () => {
    expect(isNewerRelease("v0.1.14", "0.1.13")).toBe(true);
    expect(isNewerRelease("v0.2.0", "0.1.13")).toBe(true);
    expect(isNewerRelease("v1.0.0", "0.9.9")).toBe(true);
    expect(isNewerRelease("v0.1.13", "0.1.13")).toBe(false);
    expect(isNewerRelease("v0.1.12", "0.1.13")).toBe(false);
    expect(isNewerRelease("v0.1.9", "0.1.13")).toBe(false);
  });

  it("ignores prereleases and unparseable tags", () => {
    expect(isNewerRelease("v0.1.14-nightly.20261129.5438", "0.1.13")).toBe(false);
    expect(isNewerRelease("latest", "0.1.13")).toBe(false);
    expect(isNewerRelease("v0.1.14", "dev")).toBe(false);
  });
});
