/** Reviewed display-only wording. The original catalogue record remains visible in Starting context. */
const DISPLAY_QUESTIONS: Readonly<Record<string, string>> = {
  "LTSB-0002": "Is the risk associated with lipoprotein(a) explained by particle number alone, or also by specific properties of the particle?",
};

export function publicProblemQuestion(id: string, catalogueQuestion: string | null, title: string): string {
  return DISPLAY_QUESTIONS[id] ?? (catalogueQuestion || title);
}
