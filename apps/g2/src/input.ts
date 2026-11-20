// Input normalizer: one place that turns raw bridge events into app intents. Pure.
//
// Rules, in order:
// 1. Find the input envelope that is really present (listEvent, textEvent or sysEvent). Events without
//    one (audio frames, menu clicks, bare lifecycle payloads) are not input.
// 2. Text and list envelopes must come from the container that is on screen. A sysEvent has no
//    container, so a missing eventType counts as a click only when it names a known touch source.
// 3. Explicit ids win over the click fallback: double click 3, long press 9, release 10, scroll 1 and 2.
//    A click is the protobuf default 0, which the host leaves out, so it is resolved only here.
// 4. A long press within CLICK_PRESS_GUARD_MS after a click is the tail of that click, not a new gesture.
// 5. Every intent carries the revision of the view that was on screen when the event was received, and
//    the time that view was drawn. A sysEvent has no container, so the machine uses the draw time to
//    ignore a confirming press that arrives right after the view changed.

import { OsEventTypeList } from '@evenrealities/even_hub_sdk';
import type { EvenHubEvent } from '@evenrealities/even_hub_sdk';

export type IntentKind =
  | 'click'
  | 'double_click'
  | 'scroll_up'
  | 'scroll_down'
  | 'long_press'
  | 'long_press_release';

export interface Intent {
  kind: IntentKind;
  /** Selected list row for a list click, otherwise null. */
  index: number | null;
  /** Revision of the view that was on screen when the event was received. */
  viewRevision: number;
  /** Time that view was drawn on the glasses, in milliseconds. */
  viewShownAt: number;
  /** Time the event was received, in milliseconds. */
  at: number;
}

/** The container that captures input on the view that is on screen. */
export interface CaptureTarget {
  id: number;
  name: string;
  kind: 'text' | 'list';
  /** Number of rows of a list. */
  itemCount: number;
}

export interface ExpectedView {
  /** Revision of the view that is on screen. */
  revision: number;
  /** Time the revision reached the glasses, in milliseconds. */
  shownAt: number;
  /** Null while the page is being rebuilt or when nothing is shown. */
  capture: CaptureTarget | null;
}

export interface NormalizerState {
  lastClickAt: number | null;
  pressActive: boolean;
  pressSuppressed: boolean;
}

export const CLICK_PRESS_GUARD_MS = 400;

export const initialNormalizerState: NormalizerState = {
  lastClickAt: null,
  pressActive: false,
  pressSuppressed: false,
};

export interface NormalizeResult {
  intent: Intent | null;
  state: NormalizerState;
  /** Why the event was dropped, for diagnostics. Never contains payload data. */
  ignored?: string;
  /** Envelope the intent came from and whether it carried an eventType, for diagnostics. */
  via?: string;
}

type Envelope =
  | { kind: 'list'; eventType: number | undefined; containerId: number | undefined; containerName: string | undefined; index: number | undefined }
  | { kind: 'text'; eventType: number | undefined; containerId: number | undefined; containerName: string | undefined }
  | { kind: 'sys'; eventType: number | undefined; source: number | undefined };

function detectEnvelope(event: EvenHubEvent): Envelope | null {
  if (event.listEvent) {
    const e = event.listEvent;
    return {
      kind: 'list',
      eventType: e.eventType,
      containerId: e.containerID,
      containerName: e.containerName,
      index: e.currentSelectItemIndex,
    };
  }
  if (event.textEvent) {
    const e = event.textEvent;
    return { kind: 'text', eventType: e.eventType, containerId: e.containerID, containerName: e.containerName };
  }
  if (event.sysEvent) {
    const e = event.sysEvent;
    return { kind: 'sys', eventType: e.eventType, source: e.eventSource };
  }
  return null;
}

function kindOf(eventType: number | undefined): IntentKind | null {
  switch (eventType) {
    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      return 'double_click';
    case OsEventTypeList.LONG_PRESS_EVENT:
      return 'long_press';
    case OsEventTypeList.LONG_PRESS_RELEASE_EVENT:
      return 'long_press_release';
    case OsEventTypeList.SCROLL_TOP_EVENT:
      return 'scroll_up';
    case OsEventTypeList.SCROLL_BOTTOM_EVENT:
      return 'scroll_down';
    case OsEventTypeList.CLICK_EVENT:
    case undefined:
      return 'click';
    default:
      return null;
  }
}

/** Touch sources the host reports: right temple, ring, left temple. */
function knownSource(source: number | undefined): boolean {
  return source === 1 || source === 2 || source === 3;
}

export function normalizeInput(
  event: EvenHubEvent,
  expected: ExpectedView,
  state: NormalizerState,
  nowMs: number,
): NormalizeResult {
  const drop = (reason: string): NormalizeResult => ({ intent: null, state, ignored: reason });

  const envelope = detectEnvelope(event);
  if (envelope === null) return drop('no input envelope');
  const capture = expected.capture;
  if (capture === null) return drop('no capturing container on screen');

  let index: number | null = null;
  if (envelope.kind !== 'sys') {
    // The name is always present on the wire and carries the screen it belongs to. The id is checked
    // too when it is there (id 0 is omitted by the host, so the app never uses it).
    if (envelope.containerName !== capture.name) return drop('event from another container');
    if (envelope.containerId !== undefined && envelope.containerId !== capture.id) {
      return drop('event from another container');
    }
    if (envelope.kind === 'list') {
      if (capture.kind !== 'list') return drop('list event on a text screen');
      const row = envelope.index ?? 0;
      if (!Number.isInteger(row) || row < 0 || row >= capture.itemCount) return drop('row out of range');
      index = row;
    } else if (capture.kind !== 'text') {
      return drop('text event on a list screen');
    }
  }

  const kind = kindOf(envelope.eventType);
  if (kind === null) return drop('not a gesture');
  if (envelope.kind === 'sys' && envelope.eventType === undefined && !knownSource(envelope.source)) {
    return drop('system event without a touch source');
  }

  let next = state;
  if (kind === 'click') {
    next = { ...state, lastClickAt: nowMs };
  } else if (kind === 'long_press') {
    if (state.lastClickAt !== null && nowMs - state.lastClickAt < CLICK_PRESS_GUARD_MS) {
      return { intent: null, state: { ...state, pressSuppressed: true, pressActive: false }, ignored: 'long press right after a click' };
    }
    next = { ...state, pressActive: true, pressSuppressed: false };
  } else if (kind === 'long_press_release') {
    if (state.pressSuppressed) {
      return { intent: null, state: { ...state, pressSuppressed: false }, ignored: 'release of a suppressed press' };
    }
    if (!state.pressActive) return drop('release without a press');
    next = { ...state, pressActive: false };
  }

  return {
    intent: { kind, index: kind === 'click' ? index : null, viewRevision: expected.revision, viewShownAt: expected.shownAt, at: nowMs },
    state: next,
    via: `${envelope.kind}${envelope.eventType === undefined ? ' without eventType' : ''}`,
  };
}
