'use client';

import type { NewsProfileView } from '@assistant/application/news-profile';
import { useActionState } from 'react';
import { btn, Card, SectionHeading } from '@/lib/ui';
import { changeNewsSettings } from './news-actions';

export function NewsPanel({
  profile,
  writable,
}: {
  profile?: NewsProfileView & { feedModuleEnabled: boolean };
  writable: boolean;
}) {
  const [result, action, pending] = useActionState(changeNewsSettings, null);
  const readback =
    profile?.feedModuleEnabled && profile.enabled && result?.feed?.revision === profile.revision
      ? result?.feed
      : undefined;
  return (
    <section id="news" className="grid gap-4">
      <SectionHeading title="News" />
      {!profile ? (
        <p role="status" className="text-sm text-muted">
          News settings are unavailable right now.
        </p>
      ) : (
        <Card className="grid gap-4">
          {!profile.feedModuleEnabled && (
            <p className="text-sm text-muted">The feeds module is disabled.</p>
          )}
          <form action={action} className="grid gap-4">
            <input type="hidden" name="revision" value={profile.revision ?? ''} />
            <fieldset
              key={profile.revision ?? 'empty'}
              disabled={pending || !writable}
              className="grid gap-4"
            >
              <label className="grid gap-1 text-sm">
                Topics (one per line)
                <textarea
                  name="topics"
                  maxLength={1000}
                  rows={3}
                  defaultValue={profile.topics.join('\n')}
                  className="w-full rounded-lg border border-edge bg-surface p-2"
                />
              </label>
              <label className="grid gap-1 text-sm">
                Places (one per line)
                <textarea
                  name="places"
                  maxLength={1000}
                  rows={3}
                  defaultValue={profile.places.join('\n')}
                  className="w-full rounded-lg border border-edge bg-surface p-2"
                />
              </label>
              <label className="grid gap-1 text-sm">
                Public RSS feed URL
                <input
                  name="feedUrl"
                  type="url"
                  maxLength={2048}
                  defaultValue={profile.feedUrl ?? ''}
                  className="w-full rounded-lg border border-edge bg-surface p-2"
                />
              </label>
              <button type="submit" className={btn.primary} name="command" value="save">
                Save news settings
              </button>
            </fieldset>
          </form>
          {profile.feedUrl && (
            <form action={action} className="grid gap-2">
              <input type="hidden" name="revision" value={profile.revision ?? ''} />
              <p className="break-all text-sm">{profile.feedUrl}</p>
              <p className="text-sm text-muted" hidden={!profile.feedModuleEnabled}>
                {profile.enabled
                  ? 'Reads are enabled for this feed.'
                  : 'Enable reads to let the assistant read this exact feed without asking each time.'}
              </p>
              {profile.feedModuleEnabled && !profile.canEnable && !profile.enabled && (
                <p className="text-sm text-muted">Feed authorization is unavailable right now.</p>
              )}
              <div className="flex flex-wrap gap-2">
                {profile.enabled ? (
                  <>
                    <button
                      type="submit"
                      className={btn.outline}
                      name="command"
                      value="read"
                      disabled={pending || !profile.feedModuleEnabled}
                    >
                      Read feed
                    </button>
                    <button
                      type="submit"
                      className={btn.outline}
                      name="command"
                      value="disable"
                      disabled={pending || !writable}
                    >
                      Disable reads
                    </button>
                  </>
                ) : (
                  <button
                    type="submit"
                    className={btn.outline}
                    name="command"
                    value="enable"
                    disabled={
                      pending || !writable || !profile.feedModuleEnabled || !profile.canEnable
                    }
                  >
                    Enable reads
                  </button>
                )}
                <button
                  type="submit"
                  className={btn.outline}
                  name="command"
                  value="remove"
                  disabled={pending || !writable}
                >
                  Remove feed
                </button>
              </div>
            </form>
          )}
          <p role="status" className="text-sm text-muted">
            {pending ? 'Working…' : result?.message}
          </p>
          {readback && readback.items.length > 0 && (
            <section className="grid gap-2" aria-label="Feed items">
              <p className="break-all text-sm text-muted">Source {readback.source}</p>
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {readback.items.map((item) => (
                  <li key={`${item.url ?? ''}-${item.title}`}>
                    {item.url ? (
                      <a className="underline" href={item.url} rel="noreferrer">
                        {item.title}
                      </a>
                    ) : (
                      item.title
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </Card>
      )}
    </section>
  );
}
