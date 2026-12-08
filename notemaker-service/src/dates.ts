// Gemini returns due dates the way people said them ("Friday", "next Monday", "kal").
// The tasks table only accepts YYYY-MM-DD / ISO (see parseDueValue in the main repo),
// so we convert here, relative to the day the meeting happened.

import * as chrono from "chrono-node";

const HINGLISH: Record<string, string> = {
  kal: "tomorrow",
  parso: "day after tomorrow",
  aaj: "today",
  "agle hafte": "next week",
};

export function toDueDate(said: string, meetingDate: Date): string | null {
  if (!said?.trim()) return null;
  let text = said.toLowerCase().trim();
  for (const [hi, en] of Object.entries(HINGLISH)) text = text.replace(new RegExp(`\\b${hi}\\b`, "g"), en);
  text = text.replace(/^(by|before|till|until|tak|within)\s+/, "").replace(/\s+tak$/, "");
  // chrono reads "this week" as tomorrow and "end of the week" as next Monday: both mean this Friday
  if (/^((the\s+)?end\s+of\s+(the\s+|this\s+)?week|this\s+week|is\s+hafte)$/.test(text)) text = "friday";
  if (/^(eod|end\s+of\s+(the\s+)?day|today\s+eod)$/.test(text)) text = "today";
  // "15th" alone -> "15th of this month"
  const dayOnly = text.match(/^(\d{1,2})(st|nd|rd|th)$/);
  if (dayOnly) {
    const day = Number(dayOnly[1]);
    const ref = new Date(meetingDate);
    if (day < ref.getDate()) ref.setMonth(ref.getMonth() + 1, 1); // already passed -> next month
    text = `${day} ${ref.toLocaleString("en", { month: "long" })} ${ref.getFullYear()}`;
  }

  const parsed = chrono.parseDate(text, meetingDate, { forwardDate: true });
  if (!parsed) return null;
  // "Monday" said on a Monday means next Monday, not today
  if (/^(mon|tues|wednes|thurs|fri|satur|sun)day$/.test(text) && parsed.toDateString() === meetingDate.toDateString()) {
    parsed.setDate(parsed.getDate() + 7);
  }

  const y = parsed.getFullYear();
  const m = String(parsed.getMonth() + 1).padStart(2, "0");
  const d = String(parsed.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
