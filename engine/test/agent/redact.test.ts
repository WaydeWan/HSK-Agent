import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactSecrets } from '../../src/agent/redact.ts';

const example12 = `${Array(11).fill('abandon').join(' ')} about`;
const example24 = `${Array(23).fill('abandon').join(' ')} art`;
const sampleHex = '0123456789abcdef'.repeat(4);
const hidden = '[敏感信息已隐藏]';

test('redacts English mnemonic-like runs with surrounding text and flexible separators', () => {
  assert.deepEqual(redactSecrets(`不要传播${example12}，请删除。`), {
    text: `不要传播${hidden}，请删除。`, found: true,
  });
  assert.deepEqual(redactSecrets(`Sample: ${example24.replaceAll(' ', '\n')}. End.`), {
    text: `Sample: ${hidden}. End.`, found: true,
  });
  assert.deepEqual(redactSecrets(JSON.stringify({ value: example12.replaceAll(' ', '\t') })), {
    text: JSON.stringify({ value: hidden }), found: true,
  });
  assert.deepEqual(redactSecrets(JSON.stringify(example12.split(' '))), {
    text: JSON.stringify([hidden]), found: true,
  });
});

test('redacts mnemonic-like standalone and labeled phrases beyond the English wordlist', () => {
  const localized = '的 一 是 在 不 了 有 和 人 这 中 大';
  assert.deepEqual(redactSecrets(localized), { text: hidden, found: true });
  const mock = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu';
  assert.deepEqual(redactSecrets(`seed phrase is ${mock}. Delete it.`), {
    text: `seed phrase is ${hidden}. Delete it.`, found: true,
  });
  assert.deepEqual(redactSecrets(`Value: “${mock}”`), { text: `Value: “${hidden}”`, found: true });
});

test('redacts bare and prefixed private keys, configured keys, and token-shaped API keys', () => {
  const configured = 'offline-specific-value';
  const token = `sk-proj-${'x'.repeat(24)}`;
  const input = `私钥：0x${sampleHex.toUpperCase()}，备份：${sampleHex}。 Key ${configured} or ${token}`;
  assert.deepEqual(redactSecrets(input, configured), {
    text: `私钥：${hidden}，备份：${hidden}。 Key ${hidden} or ${hidden}`, found: true,
  });
});

test('keeps Korean sentences of twelve or twenty-four words and still hides a Korean mnemonic', () => {
  const samples = [
    '지금 이더리움을 사면 거래소보다 비싸게 사는 건지 이유와 함께 자세히 설명해 주세요',
    '풀 가격이 거래소보다 아직 낮지만 진입 기준에는 못 미쳐 엔진은 계속 기다립니다.',
    '섀도 모드에서 엔진은 WETH 포지션을 보유한 채 매도를 기다리고 있으며 풀 가격이 아직 충분히 비싸지 않아 팔지 못하고 WHSK와 WBTC는 진입 기준에 못 미칩니다.',
  ];
  for (const text of samples) {
    assert.ok([12, 24].includes(text.split(' ').length));
    assert.deepEqual(redactSecrets(text), { text, found: false });
  }
  const korean = '가격 가난 가능 가득 가르침 가뭄 가방 가상 가슴 가운데 가을 가이드';
  assert.deepEqual(redactSecrets(korean), { text: hidden, found: true });
  assert.deepEqual(redactSecrets(`시드 구문은 ${korean}. 지워 줘.`), { text: `시드 구문은 ${hidden}. 지워 줘.`, found: true });
  assert.deepEqual(redactSecrets(`니모닉: ${korean}`), { text: `니모닉: ${hidden}`, found: true });
});

test('preserves public token addresses and ordinary Chinese and English requests', () => {
  const samples = [
    `查一下 0x${sampleHex.slice(0, 40)} 的地址。`,
    '我现在的持仓是多少？',
    'Show pending orders and tell me how much I have invested today.',
    'Please check my market orders',
  ];
  for (const text of samples) assert.deepEqual(redactSecrets(text), { text, found: false });
});
