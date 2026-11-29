// Applies a ViewSpec to the glasses through the bridge.
//
// - The startup page is created once. Later screens use rebuildPageContainer only when the container
//   structure changes (a different layout, or different list rows). Text that changes inside the same
//   structure goes through textContainerUpgrade.
// - Every rebuilt page gets fresh container names (a serial is appended), so an event that still
//   carries a name from the previous page can never match the page that is on screen.
// - The renderer knows which view revision is really on the glasses. Input is only accepted for that
//   revision, and not at all while a rebuild is in flight.

import {
  CreateStartUpPageContainer,
  ListContainerProperty,
  ListItemContainerProperty,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
} from '@evenrealities/even_hub_sdk';
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk';
import type { CaptureTarget, ExpectedView } from './input.ts';
import { clipBytes, MAX_TEXT_BYTES, utf8Length } from './text.ts';
import type { ListSpec, TextBoxSpec, ViewSpec } from './view.ts';

export type RenderBridge = Pick<
  EvenAppBridge,
  'createStartUpPageContainer' | 'rebuildPageContainer' | 'textContainerUpgrade'
>;

interface Shown {
  structure: string;
  serial: number;
  contents: Map<string, string>;
  capture: CaptureTarget;
}

function structureKey(view: ViewSpec): string {
  return JSON.stringify({
    texts: view.texts.map(({ id, name, x, y, w, h, capture }) => [id, name, x, y, w, h, capture]),
    list: view.list,
    capture: view.capture,
  });
}

function safeContent(content: string, log: (message: string) => void): string {
  if (utf8Length(content) <= MAX_TEXT_BYTES) return content;
  log('text over the container limit was cut');
  return clipBytes(content, MAX_TEXT_BYTES);
}

function nameOf(logical: string, serial: number): string {
  return `${logical}${serial}`;
}

function textProperty(box: TextBoxSpec, serial: number, log: (message: string) => void): TextContainerProperty {
  return new TextContainerProperty({
    xPosition: box.x,
    yPosition: box.y,
    width: box.w,
    height: box.h,
    borderWidth: 0,
    borderColor: 5,
    paddingLength: 4,
    containerID: box.id,
    containerName: nameOf(box.name, serial),
    content: safeContent(box.content, log),
    isEventCapture: box.capture ? 1 : 0,
  });
}

function listProperty(list: ListSpec, serial: number): ListContainerProperty {
  return new ListContainerProperty({
    xPosition: list.x,
    yPosition: list.y,
    width: list.w,
    height: list.h,
    borderWidth: 0,
    borderColor: 5,
    paddingLength: 2,
    containerID: list.id,
    containerName: nameOf(list.name, serial),
    isEventCapture: 1,
    itemContainer: new ListItemContainerProperty({
      itemCount: list.items.length,
      itemWidth: 0,
      isItemSelectBorderEn: 1,
      itemName: list.items,
    }),
  });
}

function pageObjects(view: ViewSpec, serial: number, log: (message: string) => void) {
  return {
    containerTotalNum: view.texts.length + (view.list === null ? 0 : 1),
    textObject: view.texts.map((box) => textProperty(box, serial, log)),
    ...(view.list === null ? {} : { listObject: [listProperty(view.list, serial)] }),
  };
}

function captureOf(view: ViewSpec, serial: number): CaptureTarget {
  if (view.capture.kind === 'list' && view.list !== null) {
    return { id: view.list.id, name: nameOf(view.list.name, serial), kind: 'list', itemCount: view.list.items.length };
  }
  const body = view.texts.find((box) => box.capture);
  return { id: body?.id ?? 0, name: nameOf(body?.name ?? 'body', serial), kind: 'text', itemCount: 0 };
}

export interface Renderer {
  /** Shows a view. Calls are coalesced: while one is in flight only the latest waiting view is drawn. */
  show(view: ViewSpec, revision: number): Promise<void>;
  /** The revision and capturing container of what is on the glasses now. */
  expected(): ExpectedView;
  /** True when the last attempt did not reach the glasses. */
  failed(): boolean;
  /** True when a bridge draw did not settle in time and this renderer must not draw again. */
  stalled(): boolean;
  /** Draws the last requested view again after a failure. */
  retry(): Promise<void>;
}

export const DEFAULT_RENDER_BRIDGE_TIMEOUT_MS = 15_000;

export function createRenderer(
  bridge: RenderBridge,
  log: (message: string) => void,
  now: () => number = () => Date.now(),
  bridgeTimeoutMs = DEFAULT_RENDER_BRIDGE_TIMEOUT_MS,
  onStall?: () => void,
): Renderer {
  let serial = 0;
  let created = false;
  let shown: Shown | null = null;
  let onScreen: ExpectedView = { revision: -1, shownAt: 0, capture: null };
  let running = false;
  let queued: { view: ViewSpec; revision: number } | null = null;
  let last: { view: ViewSpec; revision: number } | null = null;
  let hasFailed = false;
  let hasStalled = false;

  function bridgeCall<T>(method: string, call: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        hasStalled = true;
        hasFailed = true;
        queued = null;
        onScreen = { ...onScreen, capture: null };
        log(`render bridge timed out: ${method}`);
        try {
          onStall?.();
        } catch (error) {
          log(`render stall callback failed: ${error instanceof Error ? error.name : 'error'}`);
        }
        reject(new Error(`render bridge timed out: ${method}`));
      }, bridgeTimeoutMs);
      call.then(
        (value) => {
          clearTimeout(timer);
          if (settled) {
            log(`late render bridge completion ignored: ${method}`);
            return;
          }
          settled = true;
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          if (settled) {
            log(`late render bridge failure ignored: ${method}`);
            return;
          }
          settled = true;
          reject(error);
        },
      );
    });
  }

  /** The draw time moves only when the revision or the capturing container is new. */
  function arrived(revision: number, capture: CaptureTarget): ExpectedView {
    const same = onScreen.revision === revision && onScreen.capture === capture;
    return { revision, shownAt: same ? onScreen.shownAt : now(), capture };
  }

  async function draw(view: ViewSpec, revision: number): Promise<void> {
    const structure = structureKey(view);

    if (!created) {
      serial += 1;
      const result = await bridgeCall(
        'createStartUpPageContainer',
        bridge.createStartUpPageContainer(new CreateStartUpPageContainer(pageObjects(view, serial, log))),
      );
      log(`createStartUpPageContainer result=${result}`);
      if (result !== StartUpPageCreateResult.success) {
        // After a WebView restart the host may still hold the page of the previous run. Replacing it
        // gives the same result as a first create.
        const replaced = await bridgeCall(
          'rebuildPageContainer',
          bridge.rebuildPageContainer(new RebuildPageContainer(pageObjects(view, serial, log))),
        );
        if (!replaced) {
          log('rebuildPageContainer returned false');
          hasFailed = true;
          return;
        }
      }
      created = true;
    } else if (shown === null || shown.structure !== structure) {
      serial += 1;
      // No input is accepted while the old page is being replaced.
      const before = onScreen;
      onScreen = { revision: before.revision, shownAt: before.shownAt, capture: null };
      const ok = await bridgeCall(
        'rebuildPageContainer',
        bridge.rebuildPageContainer(new RebuildPageContainer(pageObjects(view, serial, log))),
      );
      if (!ok) {
        log('rebuildPageContainer returned false');
        onScreen = before;
        hasFailed = true;
        return;
      }
    } else {
      for (const box of view.texts) {
        const name = nameOf(box.name, shown.serial);
        if (shown.contents.get(name) === box.content) continue;
        const content = safeContent(box.content, log);
        const ok = await bridgeCall(
          'textContainerUpgrade',
          bridge.textContainerUpgrade(new TextContainerUpgrade({ containerID: box.id, containerName: name, content })),
        );
        if (!ok) {
          log('textContainerUpgrade returned false');
          hasFailed = true;
          return;
        }
        shown.contents.set(name, box.content);
      }
      onScreen = arrived(revision, shown.capture);
      hasFailed = false;
      return;
    }

    shown = {
      structure,
      serial,
      contents: new Map(view.texts.map((box) => [nameOf(box.name, serial), box.content])),
      capture: captureOf(view, serial),
    };
    onScreen = arrived(revision, shown.capture);
    hasFailed = false;
  }

  async function show(view: ViewSpec, revision: number): Promise<void> {
    if (hasStalled) return;
    queued = { view, revision };
    last = queued;
    if (running) return;
    running = true;
    try {
      while (queued !== null && !hasStalled) {
        const job = queued;
        queued = null;
        try {
          await draw(job.view, job.revision);
        } catch (error) {
          hasFailed = true;
          log(`render failed: ${error instanceof Error ? error.name : 'error'}`);
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    show,
    expected: () => onScreen,
    failed: () => hasFailed,
    stalled: () => hasStalled,
    retry: async () => {
      if (hasFailed && !hasStalled && last !== null && !running) await show(last.view, last.revision);
    },
  };
}
