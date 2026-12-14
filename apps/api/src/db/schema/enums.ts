import { pgEnum } from 'drizzle-orm/pg-core';

/** Which kind of application a project represents. */
export const projectPlatform = pgEnum('project_platform', [
  'website',
  'android',
  'ios',
  'react_native',
]);

/**
 * Lifecycle of a project.
 *  - active:   accepts tracking events
 *  - paused:   keeps its data but rejects new events
 *  - archived: hidden from the dashboard, rejects events, data kept until deleted
 */
export const projectStatus = pgEnum('project_status', ['active', 'paused', 'archived']);

/** Consistent event categories shared by web and mobile SDKs. */
export const eventType = pgEnum('event_type', [
  'page_view',
  'screen_view',
  'click',
  'navigation',
  'app_lifecycle', // app launch, foreground, background
  'custom',
]);
