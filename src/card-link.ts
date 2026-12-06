const MAX_CARD_LINK_LENGTH = 2048;
const scheme = /^[a-z][a-z\d+.-]*:/i;
const httpPrefix = /^https?:\/\/[^/\\?#\s]/i;

export function cardLinkHref(value: string | null): string | null {
  if (value === null || !httpPrefix.test(value)) return null;
  const url = URL.parse(value);
  return url !== null && url.hostname !== "" && !url.username && !url.password &&
    (url.protocol === "https:" || url.protocol === "http:") ? url.href : null;
}

export function validateCardLink(value: string | null): string | null {
  if (value === null) return null;
  if ([...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  })) throw new TypeError("Card link contains a control character");
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (trimmed.length > MAX_CARD_LINK_LENGTH) throw new RangeError("Card link exceeds 2048 characters");
  if (scheme.test(trimmed) && cardLinkHref(trimmed) === null) {
    throw new TypeError("Card links must use a valid HTTP or HTTPS URL");
  }
  return trimmed;
}
