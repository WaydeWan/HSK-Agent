import assert from "node:assert/strict";
import test from "node:test";
import { looksLikeWalletSecret } from "../../web/chat.js";
import { getLanguage, setLanguage } from "../../web/i18n.js";
import { buildSvgPath, chainName, formatBps, formatNumber } from "../../web/lib.js";

test("market number and basis-point formatting preserve zero and show unavailable values", () => {
  assert.equal(formatNumber(12345.67891), "12,345.6789");
  assert.equal(formatNumber(12.345, 2), "12.35");
  assert.equal(formatNumber(0), "0");
  assert.equal(formatNumber(null), "—");
  assert.equal(formatNumber(Infinity), "—");
  assert.equal(formatBps(12.34), "+12.3 bps");
  assert.equal(formatBps(-12.34), "−12.3 bps");
  assert.equal(formatBps(0), "0 bps");
  assert.equal(formatBps(NaN), "—");
});

test("chart path draws gaps without connecting missing readings", () => {
  const start = Date.parse("2026-11-26T00:00:00.000Z");
  const x = (time: number) => (time - start) / 1000;
  const y = (gap: number) => 20 - gap;
  assert.equal(buildSvgPath([], x, y), "");
  assert.equal(buildSvgPath([
    { t: new Date(start).toISOString(), gapBps: 10 },
    { t: new Date(start + 10_000).toISOString(), gapBps: 0 },
    { t: new Date(start + 20_000).toISOString(), gapBps: null },
    { t: new Date(start + 30_000).toISOString(), gapBps: -10 },
    { t: "invalid", gapBps: 40 },
    { t: new Date(start + 40_000).toISOString(), gapBps: 20 },
  ], x, y), "M 0 10 L 10 20 M 30 30 M 40 0");
});

test("chain IDs map to both HSK networks and localize unknown networks", (context) => {
  const original = getLanguage();
  context.after(() => setLanguage(original));
  for (const [language, unknownNetwork] of [["en", "Unknown network"], ["zh-CN", "未知网络"]]) {
    setLanguage(language);
    assert.equal(chainName("0xb1"), "HSKChain");
    assert.equal(chainName(177), "HSKChain");
    assert.equal(chainName("0x85"), "HSKChain Testnet");
    assert.equal(chainName("133"), "HSKChain Testnet");
    assert.equal(chainName("0x1"), unknownNetwork);
    assert.equal(chainName(undefined), unknownNetwork);
  }
});

test("the chat box lets ordinary Korean questions through and still blocks a mnemonic", () => {
  const allowed = [
    "지금 이더리움을 사면 거래소보다 비싸게 사는 건지 이유와 함께 자세히 설명해 주세요",
    "WETH 를 오늘 안에 조금씩 나눠서 사고 싶은데 어떤 조건이면 좋을지 추천",
    "풀 가격이 거래소보다 아직 낮지만 진입 기준에는 못 미쳐 엔진은 계속 기다립니다.",
  ];
  for (const text of allowed) assert.equal(looksLikeWalletSecret(text), false, text);
  const korean = "가격 가난 가능 가득 가르침 가뭄 가방 가상 가슴 가운데 가을 가이드";
  for (const text of [korean, `니모닉: ${korean}`, "的 一 是 在 不 了 有 和 人 这 中 大"]) {
    assert.equal(looksLikeWalletSecret(text), true, text);
  }
});
