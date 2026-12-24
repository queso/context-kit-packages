import { afterEach, describe, expect, test } from "bun:test";
import { resolveCallbackUrl, resolveSocialCallbackUrl, toLocalPath } from "../lib/callback-url";

describe("toLocalPath", () => {
  test.each([
    ["/dashboard", "/dashboard"],
    ["/orders?ids=1,2&tab=a#top", "/orders?ids=1,2&tab=a#top"],
    ["/a/../b", "/b"],
  ])("keeps %s", (value, expected) => {
    expect(toLocalPath(value)).toBe(expected);
  });

  test.each([
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/.//evil.example",
    "javascript:alert(1)",
    "dashboard",
    "",
    null,
    undefined,
  ])("rejects %p", (value) => {
    expect(toLocalPath(value)).toBeNull();
  });
});

describe("resolveCallbackUrl", () => {
  function setURL(url: string) {
    (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM.setURL(url);
  }
  const visit = (query: string) => setURL(`http://localhost:3000/sign-in${query}`);

  const original = window.location.href;
  afterEach(() => setURL(original));

  test("uses the path in ?callbackUrl=", () => {
    visit("?callbackUrl=%2Fdashboard%3Ftab%3Da");
    expect(resolveCallbackUrl("/")).toBe("/dashboard?tab=a");
  });

  test("is an absolute URL on this site for a social sign-in", () => {
    visit("?callbackUrl=%2Ffiles%2Fa%252Fb");
    expect(resolveSocialCallbackUrl("/")).toBe("http://localhost:3000/files/a%2Fb");
    visit("?callbackUrl=https%3A%2F%2Fevil.example");
    expect(resolveSocialCallbackUrl("/home")).toBe("http://localhost:3000/home");
  });

  test("falls back when the parameter is missing or points to another site", () => {
    visit("");
    expect(resolveCallbackUrl("/home")).toBe("/home");
    visit("?callbackUrl=https%3A%2F%2Fevil.example");
    expect(resolveCallbackUrl("/home")).toBe("/home");
  });
});
