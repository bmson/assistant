import { createHash } from 'node:crypto';
import { z } from 'zod';
import { emailBookingKey } from './email-booking.js';
import { completeSenderLines } from './email-provenance-text.js';
import type { Records } from './records.js';

const ref = '[A-Za-z0-9-]{1,64}';
const SERVICE = new RegExp(
  `^Vehicle service: ([A-Za-z0-9][A-Za-z0-9 -]{0,39}); Vehicle: (${ref}); Cycle: (${ref}); Revision: ([1-9]\\d{0,8}); Status: (due|booked|missed|rebooked|completed)\\.$`,
);
const APPOINTMENT = new RegExp(
  `^Service appointment: (${ref}) at (\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z)\\.$`,
);
const appointmentTime = z.iso.datetime({ precision: 0 });
const LINK_PREFIX = 'Dealer booking link: ';

export const vehicleServiceFields = {
  kind: z.literal('vehicle-service'),
  cycleIdentity: z.string().regex(/^[a-f0-9]{64}$/),
  vehicle: z.string().min(1).max(40),
  revision: z.number().int().min(1).max(999_999_999),
  status: z.enum(['due', 'booked', 'missed', 'rebooked', 'completed']),
  appointment: z
    .object({
      bookingKey: z.string().regex(/^[a-f0-9]{64}$/),
      at: appointmentTime,
    })
    .strict()
    .optional(),
  bookingUrl: z.string().max(320).nullable(),
  ambiguousLink: z.boolean(),
};

export function vehicleServiceSignalId(agentId: string, sourceId: string) {
  return createHash('sha256')
    .update(JSON.stringify([agentId, 'vehicle-service', sourceId]))
    .digest('hex');
}

function verifiedLink(value: string, sender: string): string | null {
  // Initial scope is a public booking page on the authenticated sender's exact host.
  // No query, fragment, URL credentials, encoded path or cross-host redirect is used.
  if (!/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9/_-]+$/.test(value) || value.length > 320) return null;
  const url = URL.parse(value);
  if (!url) return null;
  return url.hostname === sender.split('@').at(-1)?.toLowerCase() && url.href === value
    ? value
    : null;
}

export function vehicleServiceFromMail(
  row: Partial<Records['emailIngest']>,
  text: string,
  sourceId: string,
) {
  if (
    !row.agentId ||
    !row.fromEmail ||
    row.ingestMode !== 'direct' ||
    !row.authenticated ||
    !['known', 'owner'].includes(row.contentTrust ?? '') ||
    !row.emailContentProvenance ||
    !(row.providerReceivedAt instanceof Date) ||
    !Number.isFinite(+row.providerReceivedAt) ||
    !sourceId
  )
    return null;
  const lines = completeSenderLines(text, row.emailContentProvenance);
  const updates = lines.map((line) => SERVICE.exec(line)).filter((value) => value !== null);
  const [match] = updates;
  if (updates.length !== 1 || !match) return null;
  const [, vehicle, vehicleRef, cycle, revision, status] = match;
  let appointment: { bookingKey: string; at: string } | undefined;
  if (status === 'booked' || status === 'missed' || status === 'rebooked') {
    const appointments = lines
      .map((line) => APPOINTMENT.exec(line))
      .filter((value) => value !== null);
    const [match] = appointments;
    const booking = match?.[1];
    const at = appointmentTime.safeParse(match?.[2]);
    if (appointments.length !== 1 || !booking || booking.length < 2 || !at.success) return null;
    const hasPassed = Date.parse(at.data) < +row.providerReceivedAt;
    if (hasPassed !== (status === 'missed')) return null;
    appointment = { bookingKey: emailBookingKey(row.agentId, booking), at: at.data };
  }
  const links = [...new Set(lines.filter((line) => line.startsWith(LINK_PREFIX)))];
  const [link] = links;
  const bookingUrl =
    links.length === 1 && link ? verifiedLink(link.slice(LINK_PREFIX.length), row.fromEmail) : null;
  const fields = z.object(vehicleServiceFields).parse({
    kind: 'vehicle-service',
    cycleIdentity: createHash('sha256')
      .update(JSON.stringify([row.agentId, row.fromEmail.toLowerCase(), vehicleRef, cycle]))
      .digest('hex'),
    vehicle,
    revision: Number(revision),
    status,
    ...(appointment && { appointment }),
    bookingUrl,
    ambiguousLink: links.length > 0 && bookingUrl === null,
  });
  const at = row.providerReceivedAt.toISOString();
  return {
    ...fields,
    version: 1 as const,
    id: vehicleServiceSignalId(row.agentId, sourceId),
    agentId: row.agentId,
    subjectPersonIds: [row.agentId],
    sourceRefs: [{ kind: 'email' as const, id: sourceId }] as [{ kind: 'email'; id: string }],
    at,
    validFrom: at,
    validTo: null,
    supersededBy: null,
  };
}
