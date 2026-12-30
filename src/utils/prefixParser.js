// prefixParser.js

import { resolveSubcommandAlias } from '../config/commands/commandAliases.js';

export function parsePrefixCommand(content, prefix) {
  // Phones capitalise the first letter, so "A!help" must work too.
  if (!content || !content.toLowerCase().startsWith(prefix.toLowerCase())) {
    return null;
  }

  const withoutPrefix = content.slice(prefix.length).trim();
  
  // The prefix on its own shows the help menu.
  if (!withoutPrefix) {
    return { commandName: 'help', args: [] };
  }

  const args = parseArguments(withoutPrefix);
  
  if (args.length === 0) {
    return null;
  }

  const commandName = args[0].toLowerCase();
  const commandArgs = args.slice(1);

  return {
    commandName,
    args: commandArgs
  };
}

// Quotes group words only when they open a word and are closed, so "don't" stays as typed.
function parseArguments(input) {
  return [...input.matchAll(/"([^"]*)"(?=\s|$)|'([^']*)'(?=\s|$)|\S+/g)]
    .map((match) => match[1] ?? match[2] ?? match[0]);
}

const TYPE = { SUBCOMMAND: 1, GROUP: 2, STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8, NUMBER: 10 };
const BOOLEANS = { true: true, yes: true, on: true, false: false, no: false, off: false };
const ID = /^(?:<(?:@[!&]?|#)(\d{17,20})>|(\d{17,20}))$/;

// A subcommand's real name wins over an alias, so "!music stop" is not read as "end".
function findSubcommand(options, word) {
  const lower = word?.toLowerCase();
  if (!lower) return null;
  return options.find((opt) => opt.name === lower)
    ?? options.find((opt) => opt.name === resolveSubcommandAlias(lower))
    ?? null;
}

// Works out which subcommand was typed and which options follow it.
function route(cmdData, args) {
  const all = cmdData.options || [];
  const subs = all.filter((opt) => opt.type === TYPE.SUBCOMMAND || opt.type === TYPE.GROUP);
  if (!subs.length) return { group: null, sub: null, defs: all, rest: 0, missing: null };

  const missing = (name, options) => ({ name, type: TYPE.SUBCOMMAND, description: `Available: ${options.map((o) => o.name).join(', ')}` });
  // A command with a single subcommand does not need it typed.
  const only = subs.length === 1 && subs[0].type === TYPE.SUBCOMMAND ? subs[0] : null;
  const first = findSubcommand(subs, args[0]);

  if (first?.type === TYPE.GROUP) {
    const second = findSubcommand(first.options || [], args[1]);
    return second
      ? { group: first.name, sub: second.name, defs: second.options || [], rest: 2, missing: null }
      : { group: first.name, sub: null, defs: [], rest: 1, missing: missing('subcommand', first.options || []) };
  }
  if (first) return { group: null, sub: first.name, defs: first.options || [], rest: 1, missing: null };
  if (only) return { group: null, sub: only.name, defs: only.options || [], rest: 0, missing: null };
  return { group: null, sub: null, defs: [], rest: 0, missing: missing('subcommand', subs) };
}

// Optional extras after a message; the message still takes the rest of the line.
const SHORT_EXTRAS = ['image', 'button_text'];

// The typed value for an option, or undefined if the word cannot be one.
function convert(def, word) {
  if (def.choices?.length) {
    const lower = word.toLowerCase();
    return def.choices.find((c) => String(c.value).toLowerCase() === lower || c.name.toLowerCase() === lower || c.name.toLowerCase() === `${lower}s`)?.value;
  }
  if (def.type === TYPE.BOOLEAN) return BOOLEANS[word.toLowerCase()];
  if (def.type === TYPE.INTEGER || def.type === TYPE.NUMBER) {
    const number = Number(word);
    if (!Number.isFinite(number) || (def.type === TYPE.INTEGER && !Number.isInteger(number))) return undefined;
    return number < (def.min_value ?? -Infinity) || number > (def.max_value ?? Infinity) ? undefined : number;
  }
  if (def.type === TYPE.USER) return ID.test(word) ? word.match(ID)[0] : undefined;
  if (def.type === TYPE.CHANNEL || def.type === TYPE.ROLE) {
    // Required ones may also be given by name; it is looked up before the command runs.
    return ID.test(word) || def.required ? word : undefined;
  }
  return word;
}

// The text exactly as typed from word `from` to word `to`, keeping line breaks.
function typedText(content, words, from, to) {
  if (to - from === 1) return words[from];
  let cursor = 0;
  let start = 0;
  for (let i = 0; i < to; i++) {
    const at = content?.indexOf(words[i], cursor) ?? -1;
    if (at < 0) return words.slice(from, to).join(' ');
    if (i === from) start = /["']/.test(content[at - 1]) ? at - 1 : at;
    cursor = at + words[i].length;
    if (/["']/.test(content[cursor])) cursor++;
  }
  return content.slice(start, cursor);
}

function assignOptions(defs, args, offset, content) {
  const values = {};
  const invalid = [];
  let next = offset;
  let end = args.length;
  const isQuoted = (index) => content?.includes(`"${args[index]}"`) || content?.includes(`'${args[index]}'`);
  // The words from..to as values for `later`, in order, or null if they do not all fit.
  const matchTrailing = (later, from, to) => {
    const found = {};
    let slot = 0;
    for (let i = from; i < to; i++) {
      let value;
      while (value === undefined && slot < later.length) {
        const other = later[slot++];
        let fits = other.type !== TYPE.CHANNEL && other.type !== TYPE.ROLE ? true : ID.test(args[i]);
        if (other.name === 'image') fits = /^<?https?:\/\//.test(args[i]);
        if (other.name === 'button_text') fits = isQuoted(i);
        value = fits ? convert(other, args[i]) : undefined;
        if (value !== undefined) found[other.name] = value;
        else if (other.required) return null;
      }
      if (value === undefined) return null;
    }
    return later.slice(slot).some((other) => other.required) ? null : found;
  };
  const set = (def, value) => {
    const length = String(value).length;
    if (def.type === TYPE.STRING && (length < (def.min_length ?? 0) || length > (def.max_length ?? Infinity))) invalid.push(def);
    else values[def.name] = value;
  };

  defs.forEach((def, index) => {
    if (def.name in values || invalid.includes(def) || next >= end) return;

    if (def.type !== TYPE.STRING || def.choices?.length) {
      const value = convert(def, args[next]);
      if (value !== undefined) {
        set(def, value);
        next++;
      } else if (def.required) {
        invalid.push(def);
        next++;
      }
      return;
    }

    // "!massban @a @b @c reason": take every leading mention as the user list.
    if (def.name === 'users') {
      let stop = next;
      while (stop < end && ID.test(args[stop])) stop++;
      if (stop > next) {
        set(def, args.slice(next, stop).join(' '));
        next = stop;
        return;
      }
    }

    // The last free-text option takes the rest of the message.
    const later = defs.slice(index + 1);
    if (later.some((other) => other.type === TYPE.STRING && !SHORT_EXTRAS.includes(other.name))) {
      set(def, args[next++]);
      return;
    }

    // Options after it are read from the end: "!say hello all #news".
    for (let from = next + 1; later.length && from < end; from++) {
      const found = matchTrailing(later, from, end);
      if (found) {
        Object.assign(values, found);
        end = from;
        break;
      }
    }

    if (isQuoted(next)) set(def, args[next++]);
    else {
      set(def, typedText(content, args, next, end));
      next = end;
    }
  });

  return { values, invalid };
}

export function mapArgumentsToOptions(args, commandData, content = null) {
  const cmdData = commandData.toJSON ? commandData.toJSON() : commandData;
  const { group, sub, defs, rest, missing: missingSubcommand } = route(cmdData || {}, args);
  const { values, invalid } = assignOptions(defs, args, rest, content);

  const missing = missingSubcommand
    ? [missingSubcommand]
    : defs
      .filter((def) => invalid.includes(def) || (def.required && !(def.name in values)))
      .map(({ name, description, type }) => ({ name, description, type }));

  const get = (name) => values[name] ?? null;
  return {
    values,
    defs,
    get,
    getString: get,
    getInteger: get,
    getNumber: get,
    getBoolean: get,
    getUser: get,
    getMember: get,
    getChannel: get,
    getRole: get,
    getSubcommand: () => sub,
    getSubcommandGroup: () => group,
    validateRequired: () => ({
      valid: missing.length === 0,
      missing,
      subcommandName: sub,
      subcommandGroupName: group,
      optionDefs: defs,
    }),
  };
}
