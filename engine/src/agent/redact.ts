import { readFileSync } from 'node:fs';

export const HIDDEN = '[敏感信息已隐藏]';
const englishWords = new Set(
  readFileSync(new URL('./bip39-english.txt', import.meta.url), 'utf8').match(/^[a-z]+$/gm),
);

const space = String.raw`(?:[\s\u200b]|\\[nrt])`;
const separator = String.raw`(?:${space}+|${space}*[,，、;；]${space}*)`;
const word = String.raw`[\p{L}][\p{L}\p{M}]*`;
const phrase = `(?:${word}(?:${separator}${word}){23}|${word}(?:${separator}${word}){11})`;
const labeledPhrase = new RegExp(
  String.raw`((?:\b(?:seed[ _-]*phrase|recovery[ _-]*(?:phrase|words)|mnemonic(?:[ _-]*(?:phrase|words))?)\b|助记词|恢复短语|(?:시드|복구)\s*(?:구문|문구)|니모닉)["']?\s*(?:[:=：]|\b(?:is|are)\b|是|은|는)\s*["'\u0060“‘]?)${phrase}(?![\p{L}\p{M}])`,
  'giu',
);
const delimitedPhrase = new RegExp(
  String.raw`(^|["'\u0060“‘])([ \t]*)(${phrase})(?=[ \t]*[.!。]?[ \t]*(?:$|["'\u0060”’]))`,
  'gmu',
);
const ordinaryProse = /^(?:i|we|he|she|they|the|a|an|and|of|to|is|are|what|how|please|would|could|should)$/i;
// A mnemonic is a bare list of words. A sentence that names a market asset, or ends in a Korean verb, is prose.
const marketWord = /^(?:WETH|WBTC|WHSK|USDT|HSKSwap|HSK|ETH|BTC|APRO|DEX|DCA|AI|Nunchi)(?![A-Za-z])/;
const koreanEnding = /[가-힣](?:니다|니까|세요|어요|아요|해요|나요|까요|가요|예요|에요|지요|한다|된다|이다|있다|없다|않다|줘요|줄래|할까|될까|을까|인가|는지|죠|줘)$/u;
const englishSeparator = new RegExp(String.raw`^(?:${separator}|"\s*,\s*")$`, 'u');

// Cover English wordlist runs embedded in prose and JSON. No checksum is
// required because a mistyped mnemonic can still disclose the wallet secret.
function redactEnglishPhrases(text: string): string {
  let output = '';
  let copied = 0;
  let start = 0;
  let end = 0;
  let count = 0;

  function finishRun() {
    if (count >= 12) {
      output += text.slice(copied, start) + HIDDEN;
      copied = end;
    }
    count = 0;
  }

  for (const match of text.matchAll(/\\[nrt]|[a-z0-9_]+/gi)) {
    const token = match[0];
    if (token.startsWith('\\')) continue;
    const index = match.index;
    if (!englishWords.has(token.toLowerCase())) {
      finishRun();
      continue;
    }
    if (!englishSeparator.test(text.slice(end, index))) finishRun();
    if (count === 0) start = index;
    end = index + token.length;
    count++;
  }

  finishRun();
  return output + text.slice(copied);
}

export function redactSecrets(text: string, apiKey?: string): { text: string; found: boolean } {
  const original = text;
  if (apiKey) text = text.replaceAll(apiKey, HIDDEN);
  text = text
    .replace(/(?<![0-9a-f])(?:0x)?[0-9a-f]{64}(?![0-9a-f])/gi, HIDDEN)
    .replace(/sk-[a-z0-9_-]{16,}/gi, HIDDEN)
    .replace(/((?:openai_)?api[ _-]?key["']?\s*[:=：]\s*["'`]?)[a-z0-9_./+~-]{12,}={0,2}/gi, `$1${HIDDEN}`);
  text = redactEnglishPhrases(text)
    .replace(labeledPhrase, `$1${HIDDEN}`)
    .replace(delimitedPhrase, (match, boundary: string, indent: string, candidate: string) => {
      const words = candidate.split(new RegExp(separator, 'u'));
      const prose = words.some(token => ordinaryProse.test(token) || marketWord.test(token)) || koreanEnding.test(words.at(-1)!);
      return prose ? match : boundary + indent + HIDDEN;
    });
  return { text, found: text !== original };
}
