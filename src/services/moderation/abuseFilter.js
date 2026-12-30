// Detects abusive language in chat (English, Hindi and Hinglish).
// Words are matched whole, so "class" or "Scunthorpe" never trigger.

const ABUSIVE_WORDS = [
  // English
  'fuck', 'fucks', 'fucked', 'fucker', 'fuckers', 'fucking', 'fuk', 'fck', 'stfu',
  'motherfucker', 'motherfucking', 'shit', 'shitty', 'bullshit', 'bitch', 'bitches',
  'bastard', 'asshole', 'assholes', 'dickhead', 'cunt', 'whore', 'slut', 'retard',
  'nigger', 'nigga', 'faggot', 'kys',
  // Hinglish
  'madarchod', 'maderchod', 'behenchod', 'bhenchod', 'bahenchod', 'bsdk', 'bhosdike',
  'bhosdi', 'bhosadike', 'chutiya', 'chutiye', 'chutia', 'chodu', 'gandu', 'gaandu',
  'lodu', 'lauda', 'lawda', 'loda', 'randi', 'harami', 'haramkhor', 'kamina', 'kamine',
  // Hindi
  'मादरचोद', 'बहनचोद', 'भेनचोद', 'भोसड़ी', 'भोसड़ीके', 'चूतिया', 'गांडू', 'रंडी', 'हरामी', 'कमीने',
];

const LOOKALIKES = { '@': 'a', '$': 's', 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's' };

// Lets letters be stretched ("fuuuck") while keeping doubled letters doubled.
const stretchable = (word) => word.replace(/(.)\1*/gu, (run, char) => `${char}{${run.length},}`);

const ABUSE_PATTERN = new RegExp(
  `(?<![\\p{L}\\p{M}\\p{N}])(?:${ABUSIVE_WORDS.map((word) => stretchable(word.normalize('NFKC'))).join('|')})(?![\\p{L}\\p{M}\\p{N}])`,
  'u',
);

export function containsAbuse(content) {
  const text = String(content || '')
    // Links, mentions and custom emoji are not something the user said.
    .replace(/https?:\/\/\S+|<a?:\w+:\d+>|<[@#][!&]?\d+>/g, ' ')
    .normalize('NFKC')
    .toLowerCase();
  // Second pass reads look-alike characters as letters ("b1tch", "$hit").
  const unmasked = text.replace(/[@$01345]/g, (char) => LOOKALIKES[char]);
  return ABUSE_PATTERN.test(text) || ABUSE_PATTERN.test(unmasked);
}
