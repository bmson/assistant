'use client';

import type { NewsProfileView } from '@assistant/application/news-profile';
import { useActionState } from 'react';
import { btn, Card, SectionHeading } from '@/lib/ui';
import { changeNewsSettings, type NewsSettingsResult } from './news-actions';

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
                  : 'Reads are off for this whole feed. Enable reads to preview it again.'}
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
                      Preview matching stories
                    </button>
                    <button
                      type="submit"
                      className={btn.outline}
                      name="command"
                      value="disable"
                      disabled={pending || !writable}
                    >
                      Mute whole feed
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
          {profile.feedback.length > 0 && (
            <section aria-label="Saved news preferences" className="grid gap-2">
              <h3 className="text-sm font-medium">Saved news preferences</h3>
              <ul className="grid gap-2">
                {profile.feedback.map((rule) => (
                  <li key={rule.key} className="text-sm">
                    <form action={action} className="flex items-center justify-between gap-2">
                      <input type="hidden" name="revision" value={profile.revision ?? ''} />
                      <input type="hidden" name="key" value={rule.key} />
                      <span>
                        {rule.kind === 'prefer'
                          ? 'Prioritize'
                          : rule.kind === 'topic'
                            ? 'Muted topic'
                            : 'Muted story'}{' '}
                        · {rule.label}
                      </span>
                      <button
                        className={btn.outline}
                        type="submit"
                        name="command"
                        value="undo-feedback"
                        disabled={pending || !writable}
                        aria-label={`Undo news preference for ${rule.label}`}
                      >
                        Undo
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {readback && <NewsPreview feed={readback} />}
          {profile.revision && (
            <details key={profile.revision} className="grid gap-2">
              <summary className="cursor-pointer">More like this</summary>
              <form action={action} className="mt-2 grid gap-2">
                <input type="hidden" name="revision" value={profile.revision} />
                <fieldset disabled={pending || !writable} className="grid gap-2">
                  <label className="grid gap-1 text-sm">
                    Preference type
                    <select
                      name="interest"
                      className="rounded-lg border border-edge bg-surface p-2"
                    >
                      <option value="topic">Topic</option>
                      <option value="place">Place</option>
                    </select>
                  </label>
                  <label className="grid gap-1 text-sm">
                    Enter a topic or place you want to see more often
                    <input
                      name="term"
                      maxLength={80}
                      required
                      className="rounded-lg border border-edge bg-surface p-2"
                    />
                  </label>
                  <button type="submit" name="command" value="add-interest" className={btn.outline}>
                    Save preference
                  </button>
                </fieldset>
              </form>
            </details>
          )}
        </Card>
      )}
    </section>
  );
}

export function NewsPreview({ feed }: { feed: NonNullable<NewsSettingsResult['feed']> }) {
  if (!feed.items.length) return null;
  return (
    <section className="grid gap-2" aria-label="Matching stories">
      <p className="break-all text-sm text-muted">Source {feed.source}</p>
      <ul className="grid list-disc gap-2 pl-5 text-sm">
        {feed.items.map((item) => (
          <li key={item.title}>
            {item.url ? (
              <a className="underline" href={item.url} rel="noreferrer">
                {item.title}
              </a>
            ) : (
              item.title
            )}
            <p className="text-muted">
              Matches your saved {item.reason.kind} “{item.reason.value}”.
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}
