import { z } from 'zod';

export interface SchoolFormDeadline {
  kind: 'school-notice';
  noticeType: 'form-deadline';
  formName: string;
  iso: string;
  precision: 'date';
  what: 'School form deadline';
  dateEvidence: string;
}

const SUBMIT_BY =
  /^(?:Please )?submit the ([\p{L}\p{N}][\p{L}\p{N} &'-]{0,79} form) by (\d{4}-\d{2}-\d{2})\.$/iu;
const DUE_ON =
  /^The ([\p{L}\p{N}][\p{L}\p{N} &'-]{0,79} form) is due (?:on |by )?(\d{4}-\d{2}-\d{2})\.$/iu;
const dateOnly = z.iso.date();

export function extractSchoolFormDeadline(
  senderLines: readonly string[],
): SchoolFormDeadline | null {
  if (!senderLines.some((line) => /\bschool\b/iu.test(line))) return null;

  const deadlines = senderLines.flatMap((line) => {
    const [, formName, iso] = SUBMIT_BY.exec(line) ?? DUE_ON.exec(line) ?? [];
    return formName && iso ? [{ formName, iso, dateEvidence: line }] : [];
  });
  const [deadline] = deadlines;
  if (!deadline || !dateOnly.safeParse(deadline.iso).success) return null;
  const sameForm = deadline.formName.toLowerCase();
  if (
    deadlines.some(
      ({ formName, iso }) => formName.toLowerCase() !== sameForm || iso !== deadline.iso,
    )
  )
    return null;

  return {
    kind: 'school-notice',
    noticeType: 'form-deadline',
    ...deadline,
    precision: 'date',
    what: 'School form deadline',
  };
}
