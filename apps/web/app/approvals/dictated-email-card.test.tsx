import type { EmailApprovalReview } from '@assistant/application/approvals';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { toPendingApprovalView } from '@/lib/views';
import { ApprovalCard } from './approval-card';

vi.mock('@/app/approvals/actions', () => ({
  approveAndRemember: vi.fn(),
  approveApproval: vi.fn(),
  approveEmailBody: vi.fn(),
  denyApproval: vi.fn(),
  editAndApprove: vi.fn(),
}));
vi.mock('@/app/approvals/owner-call-number-grant', () => ({
  OwnerCallNumberGrant: () => null,
}));

describe('dictated email approval', () => {
  const now = new Date('2026-11-26T00:00:00Z');
  const draft = 'This is a test.\n\n\nKeep **this**.';
  const rewrite = 'This is a test.\n\nPlease keep this.';
  const review: EmailApprovalReview = {
    to: ['recipient@example.com'],
    subject: 'Synthetic F4',
    body: draft,
    attachmentNames: ['note.txt'],
    revision: 'a'.repeat(64),
    requiresChoice: true,
    diff: { before: draft, after: rewrite, removed: '\nKeep **this**', added: 'Please keep this' },
  };

  function render(emailReview: EmailApprovalReview) {
    return renderToStaticMarkup(
      <ApprovalCard
        approval={toPendingApprovalView(
          {
            id: 'synthetic-f4-approval',
            taskId: 'synthetic-task',
            shortCode: 'A1',
            summary: 'Send email',
            payload: { register: 'internal-register' },
            resolutionPayload: null,
            status: 'pending',
            requestedAt: now,
            expiresAt: new Date(now.getTime() + 60_000),
            resolvedAt: null,
            resolvedVia: null,
          },
          { type: 'chat_turn', trust: 'owner' },
          { toolName: 'gmail.send', decision: null },
          now,
          'UTC',
          false,
          null,
          false,
          emailReview,
        )}
      />,
    );
  }

  it('renders exact characters, changed wording and review decisions without internal fields', () => {
    const html = render(review);
    for (const expected of [
      draft,
      rewrite,
      'note.txt',
      'Removed',
      'Added',
      'Send original',
      'Send rewrite',
      'Deny',
    ])
      expect(html).toContain(expected);
    for (const internal of ['internal-register', 'payload', 'Edit request', 'Always approve']) {
      expect(html).not.toContain(internal);
    }
  });

  it('shows the saved body and ordinary approval controls for a legacy draft', () => {
    const html = render({ ...review, revision: null, requiresChoice: false, diff: null });
    expect(html).toContain(draft);
    expect(html).toContain('Approve');
    expect(html).not.toContain('Proposed rewrite');
    expect(html).not.toContain('Edit request');
  });
});
