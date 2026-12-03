import {
  canonicalizeKnowledgeAssertionDirection,
  type KnowledgeAssertionMeaning,
} from '@assistant/persistence';
import { canonicalPredicate, predicateSpec } from '@assistant/persistence/predicate-vocabulary';
import type { PersonRelation } from './people.js';
import type { PersonGraphEdgeInput } from './people-graph-projection.js';
import { validOwnerFamilyMeaning } from './relationship-presentation.js';

export interface FamilyRelationshipReviewKey {
  scope: string;
  meaning: string;
  subtype: string | null;
}

/** The dossier is the fixed first endpoint. The peer must be a saved contact. */
export function familyRelationshipReviewKey(
  edge: Pick<
    PersonGraphEdgeInput,
    'predicate' | 'outbound' | 'validFrom' | 'validUntil' | 'assertionTiming'
  >,
  otherContactId: string | null,
): FamilyRelationshipReviewKey | undefined {
  const { assertionTiming, validFrom, validUntil } = edge;
  const predicate = predicateSpec(canonicalPredicate(edge.predicate).id);
  if (
    !otherContactId ||
    predicate?.group !== 'family' ||
    assertionTiming == null ||
    !validOwnerFamilyMeaning({ timing: assertionTiming, validity: { validFrom, validUntil } }) ||
    (predicate.id.startsWith('former_') && assertionTiming !== 'past')
  )
    return undefined;

  const normalized = canonicalizeKnowledgeAssertionDirection<KnowledgeAssertionMeaning>(
    {
      subjectEntityId: edge.outbound ? 'self' : 'peer',
      objectEntityId: edge.outbound ? 'peer' : 'self',
      predicate: predicate.id,
      assertion: { tense: assertionTiming, polarity: 'positive', modality: 'asserted' },
      validFrom,
      validUntil,
    },
    predicate,
  );
  const subtype = normalized.qualifiers?.relationshipSubtype;
  return {
    scope: JSON.stringify([otherContactId, assertionTiming, validFrom, validUntil]),
    meaning: JSON.stringify([normalized.predicate, normalized.subjectEntityId]),
    subtype: typeof subtype === 'string' ? subtype : null,
  };
}

export interface PersonRelationshipReview {
  groups: PersonRelation[][];
  differentRoles: boolean;
}

function groupRows(rows: PersonRelation[], keyFor: (row: PersonRelation) => string) {
  const groups = new Map<string, PersonRelation[]>();
  for (const row of rows) {
    const key = keyFor(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

/** Group for display only. All exact rows, review states and source links remain addressable. */
export function groupPersonRelationships(relations: PersonRelation[]): PersonRelationshipReview[] {
  return groupRows(relations, (row) => row.familyReview?.scope ?? row.id).map((section) => {
    const groups = groupRows(section, (row) => row.familyReview?.meaning ?? row.id).flatMap(
      (claims) => {
        const subtypes = new Set(
          claims.flatMap(({ familyReview }) =>
            familyReview?.subtype ? [familyReview.subtype] : [],
          ),
        );
        // A generic claim can accompany a single compatible specific role.
        // Keep it separate when competing subtypes would make that choice ambiguous.
        return subtypes.size < 2
          ? [claims]
          : groupRows(claims, (row) => row.familyReview?.subtype ?? '');
      },
    );
    return { groups, differentRoles: groups.length > 1 };
  });
}
