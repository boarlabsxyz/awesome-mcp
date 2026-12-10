// src/google-calendar/accessRulesSpec.ts
// Access-rule fields for the Google Calendar connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const calendarRulesSpec: ConnectorRulesSpec = {
  slug: 'google-calendar',
  label: 'Google Calendar',
  intro: 'Rules bind every Calendar tool and REST endpoint of this connection.',
  fields: [
    {
      kind: 'list',
      key: 'allowedCalendars',
      label: 'Allowed calendars',
      help: 'While set, only these calendars can be listed or used, including in free/busy checks. Use the calendar ID from Google Calendar settings, an email address, a calendar\'s name, or primary for your own calendar. A name that matches no calendar refuses calendar calls until it is fixed.',
      placeholder: 'primary or team@company.com',
      tone: 'allow',
    },
    {
      kind: 'bool',
      key: 'freeBusyOnly',
      label: 'Free/busy only',
      help: 'Show only when time is busy: no titles, descriptions, attendees, locations or links, and no searching events by text. Creating, changing, answering and deleting events is refused too.',
    },
    READ_ONLY_FIELD('events or calendars'),
  ],
};
