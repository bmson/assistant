/** Owner preferences and the source authorization for one exact feed. */
export interface NewsProfile {
  agentId: string;
  topics: string[];
  places: string[];
  feedUrl: string | null;
  revision: string;
  sourceAuthority: string | null;
}

export interface NewsProfileRepository {
  read(agentId: string): Promise<NewsProfile | null>;
  /** Compare-and-save so a stale Settings form cannot restore a removed grant. */
  save(profile: NewsProfile, expectedRevision: string | null): Promise<boolean>;
}
