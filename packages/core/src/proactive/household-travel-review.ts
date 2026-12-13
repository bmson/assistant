export type HouseholdTravelReviewReader = (input: {
  agentId: string;
  timeZone: string;
  now: Date;
  slot: 'morning' | 'evening';
}) => Promise<{
  part: {
    type: 'data-card';
    data: {
      kind: 'proactive-alert';
      id: string;
      category: 'event';
      urgencyLabel: string;
      title: string;
      summary: string;
    };
  };
  /** Starts when the approved trip must arrive. */
  startsAt: string;
  grantId: string;
  sources: readonly { calendarId?: string; eventId?: string; start: string }[];
  stillCurrent(): Promise<boolean>;
} | null>;
