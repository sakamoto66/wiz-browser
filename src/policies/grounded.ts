/**
 * Drops model-made contact and identity values that nothing the run was given contains, so that an invented
 * email address or name is never typed. Other values (queries, comments, reformatted dates) pass.
 */

/** What the run was given, which a contact or identity value must come from. */
interface Given {
  goal: string;
  fields: { label: string; role?: string; placeholder?: string; currentValue?: string }[];
  pageSnippet: string;
  existingValues: { label: string; value: string }[];
}

const EMAIL_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const PHONE_FIELD_RE = /phone|\btel\b|telephone|mobile|電話/i;
const IDENTITY_FIELD_RE =
  /e-?mail|phone|\btel\b|telephone|mobile|\bname\b|user ?name|nick ?name|street|address|\bcity\b|\bzip\b|post(al)? ?code|company|メール|電話|氏名|名前|姓|住所|郵便|会社|ユーザー名|ニックネーム/i;

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const digits = (text: string) => text.normalize("NFKC").replace(/(?<=\d)[\s\-().]+(?=\d)/g, "");

export function groundedValues(values: Record<string, string>, input: Given): Record<string, string> {
  const given = [
    input.goal,
    input.pageSnippet,
    ...input.existingValues.map((v) => v.value),
    ...input.fields.map((f) => f.currentValue ?? ""),
  ].join("\n");
  const [text, numbers] = [normalize(given), digits(given)];
  return Object.fromEntries(
    Object.entries(values).filter(([label, value]) => {
      const field = input.fields.find((f) => f.label === label);
      const hints = `${label} ${field?.role ?? ""} ${field?.placeholder ?? ""}`;
      if (!EMAIL_RE.test(value) && !IDENTITY_FIELD_RE.test(hints)) return true;
      if (PHONE_FIELD_RE.test(hints) && numbers.includes(value.normalize("NFKC").replace(/[^\d+]/g, ""))) return true;
      return text.includes(normalize(value));
    }),
  );
}
