'use client';

import type { NewsProfileView } from '@assistant/application/news-profile';
import { useActionState } from 'react';
import { btn, Card, SectionHeading } from '@/lib/ui';
import { changeNewsSettings, changeSavedNewsSearch } from './news-actions';

export function NewsPanel({
  profile,
  search,
  writable,
}: {
  profile?: NewsProfileView & { feedModuleEnabled: boolean };
  search?: SavedNewsSearchView | null;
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
      <SavedNewsSearch search={search} writable={writable} />
    </section>
  );
}

type SavedNewsSearchView = {
  topic: string;
  query: string;
  count: number;
  revision: string;
  enabled: boolean;
  briefingConsent?: { revision: string; enabled: boolean };
};

function SavedNewsSearch({
  search,
  writable,
}: {
  search?: SavedNewsSearchView | null;
  writable: boolean;
}) {
  const [message, action, pending] = useActionState(changeSavedNewsSearch, null);
  const disabled = pending || !writable;
  return (
    <Card className="grid gap-4">
      <h3 className="font-medium">Scheduled public news search</h3>
      {search === undefined ? (
        <p role="status">Saved search settings are unavailable.</p>
      ) : (
        <>
          <p className="text-sm text-muted">
            Approve the exact query to send it once each morning. The assistant can read one public
            article from its results.
          </p>
          <form action={action} className="grid gap-3">
            <input type="hidden" name="revision" value={search?.revision ?? ''} />
            <fieldset key={search?.revision ?? 'new'} disabled={disabled} className="grid gap-3">
              <label className="grid gap-1 text-sm">
                Topic
                <input
                  name="topic"
                  maxLength={100}
                  required
                  defaultValue={search?.topic}
                  className="rounded-lg border border-edge bg-surface p-2"
                />
              </label>
              <label className="grid gap-1 text-sm">
                Exact public query
                <input
                  name="query"
                  minLength={2}
                  maxLength={256}
                  required
                  defaultValue={search?.query}
                  className="rounded-lg border border-edge bg-surface p-2"
                />
              </label>
              <label className="grid gap-1 text-sm">
                Maximum search results
                <input
                  type="number"
                  name="count"
                  min={1}
                  max={5}
                  required
                  defaultValue={search?.count ?? 3}
                  className="rounded-lg border border-edge bg-surface p-2"
                />
              </label>
              <button type="submit" name="command" value="save" className={btn.outline}>
                Save search
              </button>
            </fieldset>
          </form>
          {search && (
            <form action={action} className="grid gap-2">
              <input type="hidden" name="revision" value={search.revision} />
              <p className="break-words text-sm">
                {search.topic} · {search.query} · Up to {search.count} results
              </p>
              <p className="text-sm">
                {search.enabled ? 'Scheduled search is enabled.' : 'Scheduled search is off.'}
              </p>
              <button
                type="submit"
                name="command"
                value={search.enabled ? 'disable' : 'enable'}
                className={btn.outline}
                disabled={disabled}
              >
                {search.enabled ? 'Withdraw search permission' : 'Approve this exact search'}
              </button>
            </form>
          )}
          {search?.enabled && (
            <form action={action} className="grid gap-2">
              <input type="hidden" name="revision" value={search.revision} />
              <input
                type="hidden"
                name="briefingRevision"
                value={search.briefingConsent?.revision ?? ''}
              />
              <p className="text-sm text-muted">
                When this search finds a matching article, the next morning briefing can show one.
                Turn this off to stop using articles from this search in future briefings.
              </p>
              <button
                type="submit"
                name="command"
                value={search.briefingConsent?.enabled ? 'briefing-off' : 'briefing-on'}
                className={btn.outline}
                disabled={disabled}
              >
                {search.briefingConsent?.enabled
                  ? 'Stop using this search in my briefing'
                  : 'Include a matching article in my next morning briefing'}
              </button>
            </form>
          )}
          {!search && <p className="text-sm">Scheduled search is off.</p>}
          <p role="status">{pending ? 'Working…' : message}</p>
        </>
      )}
    </Card>
  );
}
