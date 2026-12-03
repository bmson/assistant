'use server';

import type { NewsFeedRead, NewsProfileEdit } from '@assistant/application/news-profile';
import { revalidatePath } from 'next/cache';
import { requireOwner } from '@/auth';
import {
  newsSettingsService,
  newsSettingsWritesAllowed,
  savedNewsSearchSettings,
} from '@/lib/server';

export type NewsSettingsResult = {
  message: string;
  feed?: Extract<NewsFeedRead, { kind: 'read' }> & { revision: string };
};

function readText(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === 'string' ? value : '';
}

export async function changeNewsSettings(
  _previous: NewsSettingsResult | null,
  form: FormData,
): Promise<NewsSettingsResult> {
  await requireOwner();
  const command = readText(form, 'command');
  const revision = readText(form, 'revision') || null;
  try {
    if (command === 'read' && revision) {
      const result = await (await newsSettingsService()).read(revision);
      if (result.kind === 'read') {
        return {
          message: result.items.length ? 'Feed read.' : 'This feed has no items.',
          feed: { ...result, revision },
        };
      }
      if (result.kind === 'disabled') return { message: 'The feeds module is disabled.' };
      return {
        message:
          result.kind === 'inactive'
            ? 'This source is no longer enabled. Reopen Settings to check your selection.'
            : 'The feed is unavailable. Your settings are still saved.',
      };
    }

    if (!newsSettingsWritesAllowed()) return { message: 'News settings are read-only right now.' };
    let change: NewsProfileEdit;
    if (command === 'save') {
      const topics = readText(form, 'topics');
      const places = readText(form, 'places');
      const feedUrl = readText(form, 'feedUrl');
      if (topics.length > 1000 || places.length > 1000 || feedUrl.length > 2048) {
        return { message: 'The news settings are too long.' };
      }
      change = {
        kind: 'save',
        topics: topics.split(/\r?\n/),
        places: places.split(/\r?\n/),
        feedUrl,
      };
    } else if (command === 'enable' || command === 'disable' || command === 'remove') {
      if (!revision) return { message: 'Save a source first.' };
      change = { kind: command };
    } else {
      return { message: 'Choose an action in News settings.' };
    }

    const saved = await (await newsSettingsService()).edit(revision, change);
    revalidatePath('/settings');
    return {
      message: saved
        ? 'News settings saved.'
        : 'The change could not be applied. Check the current settings and try again.',
    };
  } catch {
    return {
      message:
        command === 'save'
          ? 'Could not save News settings. Use up to 12 short entries per list and a public HTTPS RSS address without a query or fragment.'
          : 'News settings are unavailable right now.',
    };
  }
}

export async function changeSavedNewsSearch(
  _previous: string | null,
  form: FormData,
): Promise<string> {
  await requireOwner();
  const command = readText(form, 'command');
  const briefingOn = command === 'briefing-on';
  const briefingOff = command === 'briefing-off';
  if (
    command !== 'save' &&
    command !== 'enable' &&
    command !== 'disable' &&
    !briefingOn &&
    !briefingOff
  )
    return 'Choose an action for the saved search.';
  try {
    const service = await savedNewsSearchSettings();
    const revision = readText(form, 'revision');
    const updated =
      briefingOn || briefingOff
        ? await service.setBriefingConsent(
            revision,
            readText(form, 'briefingRevision') || null,
            briefingOn,
          )
        : await service.edit(revision || null, command, {
            topic: readText(form, 'topic'),
            query: readText(form, 'query'),
            count: Number(readText(form, 'count')),
          });
    revalidatePath('/settings');
    return updated
      ? 'Saved search settings updated.'
      : 'The change could not be applied. Reopen News settings.';
  } catch {
    return 'Saved search settings could not be updated.';
  }
}
