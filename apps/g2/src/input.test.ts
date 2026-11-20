import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OsEventTypeList, evenHubEventFromJson } from '@evenrealities/even_hub_sdk';
import type { EvenHubEvent } from '@evenrealities/even_hub_sdk';
import { CLICK_PRESS_GUARD_MS, initialNormalizerState, normalizeInput } from './input.ts';
import type { ExpectedView, NormalizerState } from './input.ts';

// Events are built the way the host delivers them, through the SDK parser.
function host(type: string, jsonData: Record<string, unknown>): EvenHubEvent {
  return evenHubEventFromJson({ type, jsonData });
}

const TEXT_SCREEN: ExpectedView = {
  revision: 7,
  shownAt: 9_000,
  capture: { id: 2, name: 'body5', kind: 'text', itemCount: 0 },
};
const LIST_SCREEN: ExpectedView = {
  revision: 9,
  shownAt: 9_000,
  capture: { id: 2, name: 'list6', kind: 'list', itemCount: 3 },
};

const text = (eventType?: OsEventTypeList, name = 'body5', id = 2) =>
  host('textEvent', { containerID: id, containerName: name, ...(eventType === undefined ? {} : { eventType }) });
const sys = (eventType?: OsEventTypeList, eventSource: number | undefined = 1) =>
  host('sysEvent', { ...(eventSource === undefined ? {} : { eventSource }), ...(eventType === undefined ? {} : { eventType }) });

function run(event: EvenHubEvent, expected: ExpectedView, state: NormalizerState = initialNormalizerState, at = 10_000) {
  return normalizeInput(event, expected, state, at);
}

test('P0-11 a click without eventType in a sysEvent is a click on the current view', () => {
  const result = run(sys(undefined, 1), TEXT_SCREEN);
  assert.equal(result.intent?.kind, 'click');
  assert.equal(result.intent?.viewRevision, 7);
});

test('the intent says which envelope it came from and whether eventType was present', () => {
  assert.equal(run(sys(undefined, 1), TEXT_SCREEN).via, 'sys without eventType');
  assert.equal(run(sys(OsEventTypeList.DOUBLE_CLICK_EVENT, 1), TEXT_SCREEN).via, 'sys');
  assert.equal(run(text(), TEXT_SCREEN).via, 'text without eventType');
});

test('a textEvent click without eventType from the capturing container is a click', () => {
  assert.equal(run(text(), TEXT_SCREEN).intent?.kind, 'click');
});

test('a listEvent click carries the selected row, and a missing index means the first row', () => {
  const second = run(host('listEvent', { containerID: 2, containerName: 'list6', currentSelectItemIndex: 2 }), LIST_SCREEN);
  assert.deepEqual([second.intent?.kind, second.intent?.index], ['click', 2]);
  const first = run(host('listEvent', { containerID: 2, containerName: 'list6' }), LIST_SCREEN);
  assert.deepEqual([first.intent?.kind, first.intent?.index], ['click', 0]);
});

test('a row outside the list is dropped', () => {
  const result = run(host('listEvent', { containerID: 2, containerName: 'list6', currentSelectItemIndex: 3 }), LIST_SCREEN);
  assert.equal(result.intent, null);
  assert.equal(result.ignored, 'row out of range');
});

test('explicit ids are matched before the click fallback', () => {
  assert.equal(run(sys(OsEventTypeList.DOUBLE_CLICK_EVENT), TEXT_SCREEN).intent?.kind, 'double_click');
  assert.equal(run(text(OsEventTypeList.DOUBLE_CLICK_EVENT), TEXT_SCREEN).intent?.kind, 'double_click');
  assert.equal(run(text(OsEventTypeList.SCROLL_TOP_EVENT), TEXT_SCREEN).intent?.kind, 'scroll_up');
  assert.equal(run(text(OsEventTypeList.SCROLL_BOTTOM_EVENT), TEXT_SCREEN).intent?.kind, 'scroll_down');
  assert.equal(run(sys(OsEventTypeList.LONG_PRESS_EVENT), TEXT_SCREEN).intent?.kind, 'long_press');
  assert.equal(run(host('sysEvent', { eventType: OsEventTypeList.DOUBLE_CLICK_EVENT }), TEXT_SCREEN).intent?.kind, 'double_click');
});

test('an explicit click id is a click', () => {
  assert.equal(run(text(OsEventTypeList.CLICK_EVENT), TEXT_SCREEN).intent?.kind, 'click');
});

test('events without an input envelope are not clicks', () => {
  assert.equal(run({}, TEXT_SCREEN).intent, null);
  assert.equal(run(host('menuItemClickEvent', { itemID: 1 }), TEXT_SCREEN).intent, null);
  assert.equal(run(host('audioEvent', { audioPcm: [0, 1, 2, 3] }), TEXT_SCREEN).intent, null);
});

test('lifecycle and sensor events are not gestures', () => {
  for (const type of [
    OsEventTypeList.FOREGROUND_ENTER_EVENT,
    OsEventTypeList.FOREGROUND_EXIT_EVENT,
    OsEventTypeList.ABNORMAL_EXIT_EVENT,
    OsEventTypeList.SYSTEM_EXIT_EVENT,
    OsEventTypeList.IMU_DATA_REPORT,
  ]) {
    assert.equal(run(sys(type), TEXT_SCREEN).intent, null, `type ${type}`);
  }
});

test('a system event with no eventType counts as a click only with a known touch source', () => {
  assert.equal(run(host('sysEvent', {}), TEXT_SCREEN).intent, null);
  assert.equal(run(sys(undefined, 2), TEXT_SCREEN).intent?.kind, 'click', 'ring');
  assert.equal(run(sys(undefined, 3), TEXT_SCREEN).intent?.kind, 'click', 'left temple');
  assert.equal(run(sys(undefined, 9), TEXT_SCREEN).intent, null);
});

test('an event from a container that is not on screen is dropped', () => {
  const oldPage = run(text(undefined, 'body4'), TEXT_SCREEN);
  assert.equal(oldPage.intent, null);
  assert.equal(oldPage.ignored, 'event from another container');
  assert.equal(run(text(undefined, 'body5', 3), TEXT_SCREEN).intent, null);
  assert.equal(run(host('textEvent', { containerID: 2 }), TEXT_SCREEN).intent, null, 'a nameless event cannot be verified');
});

test('a list event on a text screen and a text event on a list screen are dropped', () => {
  assert.equal(run(host('listEvent', { containerID: 2, containerName: 'body5' }), TEXT_SCREEN).intent, null);
  assert.equal(run(host('textEvent', { containerID: 2, containerName: 'list6' }), LIST_SCREEN).intent, null);
});

test('nothing is accepted while the page is being rebuilt', () => {
  const rebuilding: ExpectedView = { revision: 7, shownAt: 9_000, capture: null };
  assert.equal(run(sys(undefined, 1), rebuilding).intent, null);
  assert.equal(run(text(), rebuilding).intent, null);
});

test('a long press right after a click is its tail and is dropped, with its release', () => {
  let state = initialNormalizerState;
  const click = run(sys(undefined, 1), TEXT_SCREEN, state, 5_000);
  state = click.state;
  const press = run(sys(OsEventTypeList.LONG_PRESS_EVENT), TEXT_SCREEN, state, 5_000 + CLICK_PRESS_GUARD_MS - 1);
  assert.equal(press.intent, null);
  assert.equal(press.ignored, 'long press right after a click');
  state = press.state;
  const release = run(sys(OsEventTypeList.LONG_PRESS_RELEASE_EVENT), TEXT_SCREEN, state, 5_800);
  assert.equal(release.intent, null);
  state = release.state;

  // A deliberate press later is not blocked.
  const later = run(sys(OsEventTypeList.LONG_PRESS_EVENT), TEXT_SCREEN, state, 7_000);
  assert.equal(later.intent?.kind, 'long_press');
  const laterRelease = run(sys(OsEventTypeList.LONG_PRESS_RELEASE_EVENT), TEXT_SCREEN, later.state, 7_900);
  assert.equal(laterRelease.intent?.kind, 'long_press_release');
});

test('a long press at the end of the guard window is accepted', () => {
  const click = run(sys(undefined, 1), TEXT_SCREEN, initialNormalizerState, 5_000);
  const press = run(sys(OsEventTypeList.LONG_PRESS_EVENT), TEXT_SCREEN, click.state, 5_000 + CLICK_PRESS_GUARD_MS);
  assert.equal(press.intent?.kind, 'long_press');
});

test('a long press without a click before it is accepted, and a stray release is ignored', () => {
  const press = run(sys(OsEventTypeList.LONG_PRESS_EVENT), TEXT_SCREEN);
  assert.equal(press.intent?.kind, 'long_press');
  const stray = run(sys(OsEventTypeList.LONG_PRESS_RELEASE_EVENT), TEXT_SCREEN);
  assert.equal(stray.intent, null);
  assert.equal(stray.ignored, 'release without a press');
});

test('every intent carries the revision of the view on screen and the time of the event', () => {
  const result = run(text(OsEventTypeList.SCROLL_BOTTOM_EVENT), TEXT_SCREEN, initialNormalizerState, 123);
  assert.equal(result.intent?.viewRevision, 7);
  assert.equal(result.intent?.at, 123);
  assert.equal(run(host('sysEvent', { eventSource: 1 }), LIST_SCREEN).intent?.viewRevision, 9);
});

test('a double click on a list screen arrives as a system event and is a double click', () => {
  const result = run(sys(OsEventTypeList.DOUBLE_CLICK_EVENT), LIST_SCREEN);
  assert.deepEqual([result.intent?.kind, result.intent?.index], ['double_click', null]);
});
