// Friend codes: WORD-WORD-NN, e.g. FOG-MOSS-27. Words are short, common and inoffensive.
export const WORDS: readonly string[] = [
  "fog", "moss", "fern", "leaf", "reed", "sage", "pine", "oak", "elm", "ash", "birch", "cedar",
  "maple", "aspen", "lily", "rose", "iris", "daisy", "tulip", "poppy", "ivy", "bud", "seed", "root",
  "twig", "bark", "vine", "herb", "mint", "basil", "thyme", "sun", "moon", "star", "sky", "cloud",
  "rain", "snow", "wind", "gale", "mist", "dew", "frost", "hail", "storm", "calm", "dawn", "dusk",
  "noon", "night", "lake", "pond", "river", "creek", "brook", "sea", "wave", "tide", "reef", "bay",
  "cove", "beach", "shore", "sand", "dune", "cliff", "rock", "stone", "hill", "peak", "ridge", "vale",
  "glen", "dell", "cave", "field", "grove", "wood", "trail", "path", "red", "blue", "green", "gold",
  "amber", "ruby", "jade", "pearl", "coral", "ivory", "ebony", "tan", "gray", "pink", "plum", "lime",
  "teal", "navy", "rust", "fox", "wolf", "bear", "deer", "hare", "mouse", "otter", "seal", "whale",
  "crab", "fish", "trout", "bass", "duck", "swan", "goose", "crow", "wren", "robin", "finch", "owl",
  "hawk", "eagle", "dove", "lark", "moth", "bee", "ant", "frog", "toad", "newt", "snail", "lamb",
  "colt", "calf", "kid", "pony", "mule", "goat", "sheep", "bison", "moose", "lynx", "apple", "pear",
  "peach", "berry", "grape", "lemon", "melon", "olive", "fig", "date", "nut", "bean", "pea", "corn",
  "rice", "oat", "wheat", "bread", "jam", "honey", "milk", "tea", "cake", "pie", "soup", "salt",
  "cup", "bowl", "pot", "pan", "lamp", "bell", "drum", "harp", "flute", "horn", "song", "tune",
  "note", "kite", "boat", "sail", "oar", "raft", "ship", "cart", "wheel", "gate", "door", "wall",
  "roof", "barn", "tent", "hut", "camp", "fire", "ember", "spark", "coal", "book", "page", "ink",
  "pen", "map", "flag", "key", "lock", "ring", "coin", "gem", "box", "bag", "hat", "boot",
  "sock", "scarf", "glove", "coat", "cloak", "shawl", "quick", "quiet", "swift", "brave", "kind", "soft",
  "warm", "cool", "wild", "sweet", "fresh", "happy", "lucky", "jolly", "merry", "sunny", "cozy", "tidy",
  "tiny", "big", "small", "round", "walk", "run", "hop", "skip", "jump", "swim", "glide", "float",
  "drift", "dance", "play", "sing", "smile", "laugh", "dream", "bloom", "petal", "grain", "straw", "hay",
  "clay", "silk", "wool", "lace", "cord", "rope", "knot", "north", "south", "east", "west", "one",
  "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "cat", "dog", "hen",
  "pig", "cow", "ram", "yak", "elk", "emu", "ape", "bat", "cap", "fan", "jar", "mat",
  "net", "rug", "tub", "web", "kit", "pit", "tree", "sprig", "lawn", "moor", "heath", "marsh",
  "swamp", "plank", "brick", "chalk", "paint", "brush",
];

// rand is injectable for tests; must return a value in [0, 1).
export function generateCode(rand: () => number = Math.random): string {
  const pick = () => WORDS[Math.floor(rand() * WORDS.length)]!.toUpperCase();
  const num = 10 + Math.floor(rand() * 90);
  return `${pick()}-${pick()}-${num}`;
}

// Matching key: case, spaces, dashes and underscores don't matter.
export function codeKey(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
