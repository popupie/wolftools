function previews(utf8, cp932) {
  const left = Array.from(utf8);
  const right = Array.from(cp932);
  let difference = 0;
  while (difference < left.length && left[difference] === right[difference]) {
    difference += 1;
  }
  if (difference === left.length && left.length === right.length)
    difference = Math.max(
      0,
      left.findIndex((character) => character.codePointAt(0) > 127),
    );
  const start = Math.max(0, difference - 40);
  return {
    utf8: left.slice(start, difference + 160).join(""),
    cp932: right.slice(start, difference + 160).join(""),
  };
}

export function resolveSourceEncoding(
  { path, candidates, target },
  chooseEncoding,
) {
  return resolveEncodingChoice(
    {
      type: "source",
      path,
      candidates: previews(candidates.utf8, candidates.cp932),
      target,
    },
    chooseEncoding,
  );
}

export function resolveOutputEncoding({ path, text, reason }, chooseEncoding) {
  const characters = Array.from(text);
  const start = Math.max(
    0,
    characters.findIndex((character) => character.codePointAt(0) > 127) - 40,
  );
  return resolveEncodingChoice(
    {
      type: "output",
      path,
      text: characters.slice(start, start + 200).join(""),
      reason,
    },
    chooseEncoding,
  );
}

export function formatEncodingChoice(choice) {
  return (
    `Ambiguous ${choice.type === "output" ? "text output" : "text"} encoding in ${JSON.stringify(choice.path)}.\n` +
    (choice.type === "output" && choice.reason ? `${choice.reason}\n` : "") +
    (choice.type === "source"
      ? `UTF-8 version: ${JSON.stringify(choice.candidates.utf8)}\n` +
        `CP932 version: ${JSON.stringify(choice.candidates.cp932)}\n` +
        (choice.target
          ? `Save the selected text as ${choice.target === "utf8" ? "UTF-8" : "CP932"}.\n`
          : "")
      : `Text preview: ${JSON.stringify(choice.text)}\n`)
  );
}

function validateEncodingChoice(selected) {
  if (!["utf8", "cp932", "preserve"].includes(selected)) {
    throw new Error("Encoding choice must be utf8, cp932, or preserve.");
  }
  return selected;
}

export function createBatchEncodingChooser(ask) {
  const remainingChoices = new Map();
  return async (choice) => {
    if (remainingChoices.has(choice.type))
      return remainingChoices.get(choice.type);
    const { encoding, applyToRemaining } = await ask(choice);
    validateEncodingChoice(encoding);
    if (applyToRemaining) remainingChoices.set(choice.type, encoding);
    return encoding;
  };
}

async function resolveEncodingChoice(choice, chooseEncoding) {
  if (!chooseEncoding) {
    console.warn(
      formatEncodingChoice(choice) +
        (choice.type === "output"
          ? "Choices: save as UTF-8, save as CP932, or do nothing. Kept the file for this noninteractive run."
          : "Skipped. Choose an encoding through the CLI to continue."),
    );
    return "preserve";
  }
  return validateEncodingChoice(await chooseEncoding(choice));
}
