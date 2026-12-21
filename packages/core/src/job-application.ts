// Keep common title abbreviations inside a sentence for the application
// approval and memory checks. Never rewrite the actual message or saved fact.
export function normalizeJobTitles(text: string): string {
  return text.replace(/\b(sr|jr)\.?(?=[ \t]+\p{L})/giu, (_, level: string) =>
    level.toLowerCase() === 'sr' ? 'Senior' : 'Junior',
  );
}
