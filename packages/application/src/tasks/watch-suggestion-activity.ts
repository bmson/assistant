import { addMicros, type PublicationModelCostEvidence } from '@assistant/persistence';
import { publicationModelCost } from './proactive-publishing-costs.js';

export function watchSuggestionActivityView(
  rows: readonly {
    delivered: boolean;
    dismissed: boolean;
    cost: PublicationModelCostEvidence | null;
  }[],
) {
  const totals = {
    produced: rows.length,
    delivered: 0,
    dismissed: 0,
    knownCost: 0,
    reportedMicros: 0,
    estimatedMicros: 0,
  };
  for (const row of rows) {
    if (!row.delivered) continue;
    totals.delivered++;
    if (row.dismissed) totals.dismissed++;
    if (!row.cost || row.cost.costEvidenceUnavailable) continue;
    try {
      const cost = publicationModelCost(row.cost);
      if (!cost.known) continue;
      const reportedMicros = addMicros(totals.reportedMicros, cost.reportedMicros);
      const estimatedMicros = addMicros(totals.estimatedMicros, cost.estimatedMicros);
      totals.reportedMicros = reportedMicros;
      totals.estimatedMicros = estimatedMicros;
      totals.knownCost++;
    } catch {
      // Conflicting pricing evidence leaves this saved proposal's cost unknown.
    }
  }
  return { ...totals, unknownCost: totals.delivered - totals.knownCost };
}
