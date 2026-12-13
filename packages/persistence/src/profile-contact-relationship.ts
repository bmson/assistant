const householdRoles = new Set([
  'child',
  'daughter',
  'son',
  'parent',
  'mother',
  'father',
  'sibling',
  'sister',
  'brother',
  'spouse',
  'wife',
  'husband',
  'partner',
  'grandparent',
  'grandmother',
  'grandfather',
  'grandchild',
  'granddaughter',
  'grandson',
  'aunt',
  'uncle',
  'niece',
  'nephew',
  'cousin',
  'stepchild',
  'stepdaughter',
  'stepson',
  'stepparent',
  'stepmother',
  'stepfather',
  'mother-in-law',
  'father-in-law',
  'sister-in-law',
  'brother-in-law',
  'son-in-law',
  'daughter-in-law',
  'fiancé',
  'fiancée',
]);
const synonyms = new Map([
  ['mum', 'mother'],
  ['mom', 'mother'],
  ['dad', 'father'],
  ['kid', 'child'],
  ['grandma', 'grandmother'],
  ['grandpa', 'grandfather'],
  ['fiance', 'fiancé'],
  ['fiancee', 'fiancée'],
]);

/** Recognize whole labels, keeping their specificity and leaving custom text to the owner. */
export function canonicalHouseholdRole(value: string): string | undefined {
  const label = value
    .normalize('NFC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^(?:my |(?:the )?owner['’]s )/, '')
    .replace(/ in law$/, '-in-law');
  return synonyms.get(label) ?? (householdRoles.has(label) ? label : undefined);
}

/** Use this on an explicit edit. An unrecognized label retains the owner's wording. */
export function savedContactRelationshipLabel(value: string): string {
  return canonicalHouseholdRole(value) ?? value.trim();
}
