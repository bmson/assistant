import { act } from 'react';

export async function openBriefing(container: HTMLElement) {
  const button = container.querySelector<HTMLButtonElement>(
    '[data-briefing-preview] button[aria-haspopup="dialog"]',
  );
  const dialog = container.querySelector('dialog');
  if (!button || !dialog || dialog.open) throw new Error('Expected a closed briefing dialog');
  // jsdom has the open attribute but lacks native dialog methods.
  dialog.showModal ??= () => {
    dialog.open = true;
  };
  dialog.close ??= () => {
    dialog.open = false;
  };
  await act(async () => button.click());
  if (!dialog.open) throw new Error('The briefing title did not open its dialog');
}
