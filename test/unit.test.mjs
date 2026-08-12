import test from "node:test";
import assert from "node:assert/strict";
import {
  escapeHtml,
  safeRedirectUrl,
  assertAllowedUrl,
  toPersianDigits,
  normalizeDigits,
  formatCode,
  pageNumberOf,
  constantTimeEqual
} from "../src/worker.js";

test("escapeHtml neutralizes XSS metacharacters", () => {
  assert.equal(
    escapeHtml('<script>alert("x")</script>&'),
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;"
  );
});

test("safeRedirectUrl allows only the source host", () => {
  assert.equal(
    safeRedirectUrl("/page/2", "https://baboliha.ir/"),
    "https://baboliha.ir/page/2"
  );
  assert.throws(() => safeRedirectUrl("https://evil.com/x", "https://baboliha.ir/"));
});

test("assertAllowedUrl blocks SSRF to other hosts", () => {
  assert.doesNotThrow(() => assertAllowedUrl("https://baboliha.ir/anything"));
  assert.doesNotThrow(() => assertAllowedUrl("https://www.baboliha.ir/x"));
  assert.throws(() => assertAllowedUrl("http://169.254.169.254/latest/meta-data"));
  assert.throws(() => assertAllowedUrl("http://localhost/"));
  assert.throws(() => assertAllowedUrl("http://127.0.0.1/"));
  assert.throws(() => assertAllowedUrl("https://baboliha.ir.evil.com/"));
});

test("digit normalization round-trips Persian/Arabic to ASCII", () => {
  assert.equal(normalizeDigits("۱۲۳۴۵"), "12345");
  assert.equal(normalizeDigits("٠١٢٣"), "0123");
  assert.equal(toPersianDigits("123"), "۱۲۳");
});

test("formatCode validates and bounds outage codes", () => {
  assert.equal(formatCode("۱۲"), "012");
  assert.equal(formatCode("7"), "007");
  assert.equal(formatCode("12345"), ""); // too long -> rejected
  assert.equal(formatCode("abc"), ""); // non-numeric -> rejected
});

test("pageNumberOf parses pagination safely", () => {
  assert.equal(pageNumberOf("https://baboliha.ir/?page=4"), 4);
  assert.equal(pageNumberOf("/page/9/"), 9);
  assert.equal(pageNumberOf("/no-page-here"), 0);
});

test("constantTimeEqual compares correctly", () => {
  assert.equal(constantTimeEqual("secret", "secret"), true);
  assert.equal(constantTimeEqual("secret", "secreT"), false);
  assert.equal(constantTimeEqual("a", "ab"), false);
});
