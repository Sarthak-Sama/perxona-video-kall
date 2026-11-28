export const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'];
const VOWELS = [
  'あぁかがさざただなはばぱまやゃらわゎゕ',
  'いぃきぎしじちぢにひびぴみりゐ',
  'うぅくぐすずつづぬふぶぷむゆゅるゔ',
  'えぇけげせぜてでねへべぺめれゑゖ',
  'おぉこごそぞとどのほぼぽもよょろを',
];
const KANA_VISEMES = new Map(VOWELS.flatMap((kana, index) =>
  Array.from(kana, (character) => [character, VISEMES[index]])));

function hiragana(character) {
  return character.replace(/[ァ-ヶ]/gu, (kana) => String.fromCodePoint(kana.codePointAt(0) - 0x60));
}

export function buildVisemeTimeline(align) {
  const characters = align?.characters;
  const starts = align?.character_start_times_seconds;
  const ends = align?.character_end_times_seconds;
  if (![characters, starts, ends].every(Array.isArray)) return [];

  let previousVowel;
  const timeline = [];
  for (let index = 0; index < characters.length; index++) {
    const character = typeof characters[index] === 'string'
      ? hiragana(characters[index].normalize('NFKC'))
      : '';
    let mouth = KANA_VISEMES.get(character);
    if (character === 'ー') mouth = previousVowel;
    if (character === 'っ' || character === 'ん') mouth = 'closed';
    previousVowel = mouth === 'closed' ? undefined : mouth;

    const start = starts[index];
    const end = ends[index];
    if (mouth && Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
      timeline.push({ start, end, mouth });
    }
  }
  return timeline.sort((left, right) => left.start - right.start);
}

export function mouthAt(timeline, seconds) {
  let low = 0;
  let high = timeline.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (timeline[middle].start <= seconds) low = middle + 1;
    else high = middle;
  }
  const span = timeline[low - 1];
  return span && seconds < span.end ? span.mouth : undefined;
}
